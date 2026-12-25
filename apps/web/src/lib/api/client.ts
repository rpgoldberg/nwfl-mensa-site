// The site's reads from nwfl-mensa-api (W3), over the gRPC wire protocol only:
// HTTP/2, application/grpc, never Connect or gRPC-Web (the API refuses both).
// In the cluster the address is the API's Service in plain h2c; the Linkerd
// proxy beside each pod adds the mTLS on the hop.
//
// Every call goes out as the public: no Authorization header, no cookie,
// nothing about the reader. The API works the audience out from what it gets
// (no token: anonymous, public; apps/api/src/auth/caller.ts), so the site
// never claims an audience of its own. Five reads only, ListPublishedItems,
// ReadFile, GetFileHead, GetLinkTarget and Search, may carry a signed-in reader's access token
// (A14, /news and its PDFs; LINKS L4, the links in those PDFs, /out/<id>;
// ARCHIVE-SEARCH, /search), as
// "Authorization: Bearer", and only when given a Reader; no other
// read takes one, so the calendar, the roster and every feed stay the
// public's. A token the API refuses (UNAUTHENTICATED) is ApiTokenRefused, for
// the caller to ask again as the public, never a 503. Never a cookie.
//
// Read RPCs only. ReadFile streams a PDF (REDACT R3c): the head comes first,
// then the bytes, handed on as they arrive; a stream that breaks after the
// head fails the body, which the reader sees as a cut-off download.
//
// Read RPCs only. A failure of any kind is logged by call and code (never the
// API's message, never a token) and becomes ApiUnavailable, which the pages
// answer with a plain "temporarily unavailable" and 503; a refused token is
// ApiTokenRefused instead (above).
//
// Search (ARCHIVE-SEARCH S4) sends the visitor's words in the request message
// and nowhere else. No line logged here ever holds them: a search the API
// refuses or has no room for is logged by call and code, like any failure.
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { traceInterceptor } from '../../../server/trace.mjs';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { type ContentItem, ContentKind, ContentService, FileAudience, type FileHead, LinkTargetKind, LinkTargetStatus, PublishedItemOrder, type ReadFileResponse } from '../../gen/nwfl/mensa/v1/content_pb.js';
import { type EventOccurrence, type EventSeries, EventService } from '../../gen/nwfl/mensa/v1/event_pb.js';
import { PicturePlace, PictureService, PictureSize, type PlacedPicture, type PreviewPictureResponse, type ReadPictureResponse } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import type { Office } from '../../gen/nwfl/mensa/v1/roster_pb.js';
import { type SearchHit, SearchService } from '../../gen/nwfl/mensa/v1/search_pb.js';
import { filePlaces, headPlaces, type Leave, leaveSoon } from './file-places';

export interface ApiConfig {
  baseUrl: string;
  timeoutMs: number;
}

/** Off (no API_URL), on, or on but set up wrongly: then every read is unavailable. */
export type ApiSetup = { enabled: false } | { enabled: true; config: ApiConfig } | { enabled: true; error: string };

export { DEFAULT_TIMEOUT_MS } from '../../../server/api-setup.mjs';
/** The API's own cap on a message; a bigger answer is refused, not held. */
export const READ_MAX_BYTES = 4 * 1024 * 1024;

export class ApiUnavailable extends Error {
  constructor(readonly rpc: string) {
    super(`the API did not answer ${rpc}`);
    this.name = 'ApiUnavailable';
  }
}

/** No room for another file just now, here (file-places.ts) or at the API: the reader may try again in a minute. */
export class ApiBusy extends ApiUnavailable {
  constructor(rpc: string) {
    super(rpc);
    this.name = 'ApiBusy';
  }
}

/** The API refused the reader's token (expired, revoked, or not for this site): ask again as the public. */
export class ApiTokenRefused extends Error {
  constructor(readonly rpc: string) {
    super(`the API refused the reader's token (${rpc})`);
    this.name = 'ApiTokenRefused';
  }
}

/** A signed-in reader, by their access token (src/lib/auth/bearer.ts). Only the news reads take one. */
export interface Reader {
  bearer: string;
  /**
   * D4 with AC6 (b): the session's groups claim holds an nwfl enrolee group (nwfl-users or nwfl-members,
   * under the configured prefix: server/session.mjs). The site sends the token only when it does
   * (src/data/live.ts); absent is no. This client never reads it.
   */
  enrolee?: boolean;
}

// RFC 6750 b64token, the one form the API reads (apps/api/src/auth/caller.ts): anything else is not sent at all.
const B64TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;

/** The reader as the API may be sent it: none for a bearer that is not one b64token, which is no token at all (S5a-1). */
export function sendable(as: Reader | undefined): Reader | undefined {
  return as !== undefined && B64TOKEN.test(as.bearer) ? as : undefined;
}

/** The call's Authorization header for a reader, or none for no reader or a bearer that is not one b64token. */
function authorization(as: Reader | undefined): { authorization: string } | undefined {
  const reader = sendable(as);
  return reader === undefined ? undefined : { authorization: `Bearer ${reader.bearer}` };
}

/** The most ReadFile may stream (R11), and how long it may take. */
export const FILE_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_TIMEOUT_MS = 60_000;

/** Whom the API chose a copy for: the caller's own audience. */
export type AudienceRead = 'public' | 'members' | 'officers';
/** Which copy of a file: the sha256 of its bytes, in hex, and the audience. An older API names neither. */
export interface CopyName {
  sha256: string;
  audience: AudienceRead;
}
/** What the API serves this caller for a file now, none of it read. token: it answered to their token. 'unnamed': an older API, which has no such call. */
export type HeadRead = ({ kind: 'pdf'; filename: string; size: number; token: boolean } & CopyName) | { kind: 'not_ready' } | { kind: 'not_found' };

const AUDIENCES: Partial<Record<FileAudience, AudienceRead>> = { [FileAudience.PUBLIC]: 'public', [FileAudience.MEMBERS]: 'members', [FileAudience.OFFICERS]: 'officers' };
/** The copy a head names, or nothing when it does not name one whole. */
function copyName(head: FileHead): CopyName | undefined {
  const audience = AUDIENCES[head.audience];
  return audience === undefined || head.sha256.length !== 32 ? undefined : { sha256: Buffer.from(head.sha256).toString('hex'), audience };
}

/** A file as the public may have it: its bytes, still arriving; "not ready"; or not found (missing and withheld alike). */
export type FileRead = ({ kind: 'pdf'; filename: string; size: number; body: ReadableStream<Uint8Array> } & Partial<CopyName>) | { kind: 'not_ready' } | { kind: 'not_found' };

/**
 * LINKS L4: where a link in a PDF copy leads, as the API answers for the reader now: an active link's
 * URL, its host in ASCII, whether it is a mail link or a login-walled one, and its file, page and the
 * date it was last checked; a link turned off, with its date and no URL; or not found (unknown,
 * another audience's, dropped, held by a mark: the API answers all alike).
 */
export type LinkRead =
  | { kind: 'active'; url: string; host: string; mail: boolean; confirm: boolean; fileId: string; page: number; checkedAt?: Date }
  | { kind: 'disabled'; fileId: string; page: number; at?: Date }
  | { kind: 'not_found' };

/**
 * ARCHIVE-SEARCH: one page of hits, as the API answers for the caller's audience (it sends no total). `invalid`:
 * the API would not take the query (INVALID_ARGUMENT). `busy`: it is at its limit (RESOURCE_EXHAUSTED) or ran
 * out of time (DEADLINE_EXCEEDED, the API's two seconds or this client's timeout): the visitor may try again.
 */
export type SearchRead = { kind: 'ok'; hits: SearchHit[]; hasMore: boolean } | { kind: 'invalid' } | { kind: 'busy' };

export class ApiNotFound extends Error {
  constructor(readonly rpc: string) {
    super(`the API has no such thing (${rpc})`);
    this.name = 'ApiNotFound';
  }
}

/** The sizes of an event picture, by their name in its address (src/pages/pictures). */
export const PICTURE_SIZES = ['512', '1024', '1600', '1024-jpeg'] as const;
export type PictureSizeName = (typeof PICTURE_SIZES)[number];
export const PICTURE_SIZE: Record<PictureSizeName, PictureSize> = { 512: PictureSize.WEBP_512, 1024: PictureSize.WEBP_1024, 1600: PictureSize.WEBP_1600, '1024-jpeg': PictureSize.JPEG_1024 };
/** The places on the pages that show a picture (src/lib/page-pictures.ts). */
export type PlaceName = 'home' | 'about-first' | 'about-second' | 'join' | 'event';
const PLACE: Record<PlaceName, PicturePlace> = { home: PicturePlace.HOME, 'about-first': PicturePlace.ABOUT_FIRST, 'about-second': PicturePlace.ABOUT_SECOND, join: PicturePlace.JOIN, event: PicturePlace.EVENT };
/** The longest a page waits to hear which picture it shows. */
export const PLACED_TIMEOUT_MS = 700;
/** The API gives out no larger copy. */
const PICTURE_MAX_BYTES = 4 * 1024 * 1024;
/** How long one copy may take from the API. */
export const PICTURE_TIMEOUT_MS = 15_000;

export interface PictureInfo {
  type: string;
  size: number;
  /** Of its bytes, in hexadecimal. */
  sha256: string;
  membersOnly: boolean;
}

/**
 * A picture as the reader may have it now. `unchanged`: they have these bytes already. `no_room`: there was no memory for
 * them, and the call was let go. `busy`: the API has no place just now. `left`: the reader went away. Not theirs, taken
 * down and unknown are all `not_found`.
 */
export type PictureRead = { kind: 'picture'; info: PictureInfo; bytes: Buffer } | { kind: 'unchanged' | 'no_room'; info: PictureInfo } | { kind: 'not_found' | 'busy' | 'left' };

export interface PictureOptions {
  /** The sha256 of the bytes the reader has, if any. */
  known?: string | undefined;
  signal?: AbortSignal | undefined;
  /** Whether so many bytes may be taken in: asked once, before the first. */
  room: (bytes: number) => boolean;
}

/** API_URL (http: or https:, the bare origin) and API_TIMEOUT_MS (1 to 60000, default 3000): server/api-setup.mjs, shared with the machine route. */
export { apiSetup } from '../../../server/api-setup.mjs';

/** What the site reads, and nothing it could write with. */
/** Years of the newsletter's issues, by the first month of each; an end left out is open. */
export interface Years {
  from?: number;
  to?: number;
}

export interface ApiReads {
  listOccurrences(from: string, to: string): Promise<EventOccurrence[]>;
  /** Rejects with ApiNotFound when the API has no such event. */
  getOccurrence(id: string): Promise<EventOccurrence | undefined>;
  listSeries(): Promise<EventSeries[]>;
  getRoster(): Promise<Office[]>;
  /**
   * With a reader, as them (A14); a refused token rejects with ApiTokenRefused. `pages` (PUBLISH-TRUTH P5): how many
   * pages to read at most, each after the last by its page token; one when not given. `years`: only the
   * newsletter's issues and extras of these years, both included; an API that does not know it leaves none out.
   */
  listPublishedItems(kind: ContentKind, pageSize: number, as?: Reader, pages?: number, years?: Years): Promise<ContentItem[]>;
  /** With a reader, as them (A14); a refused token rejects with ApiTokenRefused. 'signed-in-public': as the public, for someone signed in (file-places.ts). */
  readFile(id: string, as?: Reader, who?: 'signed-in-public'): Promise<FileRead>;
  /** Which copy ReadFile would serve, none of it read. With a reader, as them; a refused token rejects with ApiTokenRefused. 'unnamed': an older API. */
  fileHead(id: string, as?: Reader, who?: 'signed-in-public'): Promise<HeadRead | { kind: 'unnamed' }>;
  /** LINKS L4. With a reader, as them; a refused token rejects with ApiTokenRefused. */
  getLinkTarget(id: string, as?: Reader): Promise<LinkRead>;
  /** ARCHIVE-SEARCH. `page` is 1-based. With a reader, as them; a refused token rejects with ApiTokenRefused. */
  search(query: string, page: number, as?: Reader): Promise<SearchRead>;
  /** A picture's copy, whole. With a reader, as them; a refused token rejects with ApiTokenRefused. */
  readPicture(id: string, size: PictureSizeName, as: Reader | undefined, options: PictureOptions): Promise<PictureRead>;
  /**
   * The picture at a place for the public, or the reader; `seriesId` for an event's, '' otherwise. Logs nothing: the
   * page goes on without one, and page-pictures.ts says so once. A refused token rejects with ApiTokenRefused.
   */
  getPlacedPicture(place: PlaceName, seriesId: string, as?: Reader): Promise<PlacedPicture | undefined>;
}

const codeName = (code: Code) => Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

const protoDate = (iso: string) => ({ year: Number(iso.slice(0, 4)), month: Number(iso.slice(5, 7)), day: Number(iso.slice(8, 10)) });

/** A picture's copy from the API's messages, for a page's reader and for an officer (officer-pictures.ts) alike. */
export async function copyIn(messages: AsyncIterable<ReadPictureResponse | PreviewPictureResponse>, { known, room }: Pick<PictureOptions, 'known' | 'room'>): Promise<PictureRead> {
  const wrong = (why: string) => new ConnectError(why, Code.DataLoss);
  let info: PictureInfo | undefined;
  let bytes = Buffer.alloc(0);
  let at = 0;
  // Returning before its end lets the call go.
  for await (const { part } of messages) {
    if (info === undefined) {
      if (part.case !== 'info') throw wrong('the answer did not start with its info');
      const { mimeType, sizeBytes, sha256, membersOnly, unchanged } = part.value;
      if (!/^image\/(?:webp|jpeg)$/.test(mimeType) || sizeBytes < 1n || sizeBytes > BigInt(PICTURE_MAX_BYTES) || sha256.length !== 32 || (unchanged && known === undefined)) throw wrong('the info is no picture’s');
      info = { type: mimeType, size: Number(sizeBytes), sha256: Buffer.from(sha256).toString('hex'), membersOnly };
      if (unchanged) return { kind: 'unchanged', info };
      if (!room(info.size)) return { kind: 'no_room', info };
      bytes = Buffer.alloc(info.size);
      continue;
    }
    if (part.case !== 'chunk' || at + part.value.length > info.size) throw wrong('not the bytes the info said');
    bytes.set(part.value, at);
    at += part.value.length;
  }
  if (info === undefined || at !== info.size) throw wrong('the answer ended early');
  return { kind: 'picture', info, bytes };
}

/** The reads over one HTTP/2 connection to the API, and pictures over another. `log` takes one JSON line. */
export function grpcReads(config: ApiConfig, log: (line: string) => void): ApiReads {
  const connection = () => createGrpcTransport({ baseUrl: config.baseUrl, defaultTimeoutMs: config.timeoutMs, readMaxBytes: READ_MAX_BYTES, interceptors: [traceInterceptor] });
  const transport = connection();
  const events = createClient(EventService, transport);
  const content = createClient(ContentService, transport);
  const searches = createClient(SearchService, transport);
  // Pictures use a connection of their own.
  const pictures = createClient(PictureService, connection());

  const call = async <T>(rpc: string, run: () => Promise<T>, notFound = false, bearer = false): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      const code = ConnectError.from(error).code;
      if (notFound && code === Code.NotFound) throw new ApiNotFound(rpc);
      // The call and the code only: never the token, never the API's message.
      if (bearer && code === Code.Unauthenticated) {
        log(JSON.stringify({ level: 'warn', msg: 'api refused the token', rpc, code: codeName(code) }));
        throw new ApiTokenRefused(rpc);
      }
      log(JSON.stringify({ level: 'error', msg: 'api call failed', rpc, code: codeName(code) }));
      if ((rpc === 'ReadFile' || rpc === 'GetFileHead') && code === Code.ResourceExhausted) throw new ApiBusy(rpc);
      throw new ApiUnavailable(rpc);
    }
  };

  /**
   * The bytes after the head, as a stream that fails on a break, or on more or fewer bytes than the head said.
   * A reader that lets it go (PDFVIEW: /read wants the head only) ends it quietly: that is no failure.
   * However it ends, its place is given back (file-places.ts).
   */
  const fileBody = (messages: AsyncIterator<ReadFileResponse>, size: number, abort: AbortController, leave: Leave): ReadableStream<Uint8Array> => {
    let seen = 0;
    let letGo = false;
    const fail = (controller: ReadableStreamDefaultController<Uint8Array>, code: string) => {
      if (letGo) return;
      log(JSON.stringify({ level: 'error', msg: 'api stream failed', rpc: 'ReadFile', code }));
      abort.abort();
      leave();
      controller.error(new ApiUnavailable('ReadFile'));
    };
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        let next: IteratorResult<ReadFileResponse>;
        try {
          next = await messages.next();
        } catch (error) {
          fail(controller, codeName(ConnectError.from(error).code));
          return;
        }
        if (next.done) {
          if (seen !== size) return fail(controller, 'short');
          leave();
          controller.close();
          return;
        }
        const { part } = next.value;
        if (part.case !== 'chunk') return fail(controller, 'unexpected_message');
        seen += part.value.length;
        if (seen > size) return fail(controller, 'too_long');
        controller.enqueue(part.value);
      },
      cancel() {
        letGo = true;
        abort.abort();
        leaveSoon(leave);
      },
    });
  };

  const readFile = async (id: string, as?: Reader, who?: 'signed-in-public'): Promise<FileRead> => {
    const abort = new AbortController();
    const headers = authorization(as);
    const leave = await filePlaces.take(headers !== undefined || (who ?? false));
    if (leave === undefined) {
      log(JSON.stringify({ level: 'warn', msg: 'no place for the file', rpc: 'ReadFile' }));
      throw new ApiBusy('ReadFile');
    }
    try {
      const read = await call(
        'ReadFile',
        async (): Promise<FileRead> => {
          const messages = content.readFile({ fileId: id }, { signal: abort.signal, timeoutMs: FILE_TIMEOUT_MS, ...(headers ? { headers } : {}) })[Symbol.asyncIterator]();
          const first = await messages.next();
          const part = first.done ? undefined : first.value.part;
          if (part?.case === 'notReady') return { kind: 'not_ready' };
          if (part?.case !== 'head') throw new ConnectError('the answer did not start with its head', Code.DataLoss);
          // Over the cap: refused before a byte is handed on (the body checks it keeps to the head's size).
          if (part.value.sizeBytes > BigInt(FILE_MAX_BYTES)) throw new ConnectError('the file is over 10 MiB', Code.OutOfRange);
          return { kind: 'pdf', filename: part.value.filename, size: Number(part.value.sizeBytes), body: fileBody(messages, Number(part.value.sizeBytes), abort, leave), ...copyName(part.value) };
        },
        true,
        headers !== undefined,
      );
      if (read.kind !== 'pdf') leave();
      return read;
    } catch (error) {
      abort.abort();
      leave();
      if (error instanceof ApiNotFound) return { kind: 'not_found' };
      throw error;
    }
  };

  const fileHead = async (id: string, as?: Reader, who?: 'signed-in-public'): Promise<HeadRead | { kind: 'unnamed' }> => {
    const headers = authorization(as);
    const leave = await headPlaces.take(headers !== undefined || (who ?? false));
    if (leave === undefined) {
      log(JSON.stringify({ level: 'warn', msg: 'no place for the file', rpc: 'GetFileHead' }));
      throw new ApiBusy('GetFileHead');
    }
    try {
      return await call(
        'GetFileHead',
        async (): Promise<HeadRead | { kind: 'unnamed' }> => {
          let got;
          try {
            got = await content.getFileHead({ fileId: id }, headers ? { headers } : {});
          } catch (error) {
            if (ConnectError.from(error).code === Code.Unimplemented) return { kind: 'unnamed' };
            throw error;
          }
          if (got.answer.case === 'notReady') return { kind: 'not_ready' };
          const name = got.answer.case === 'head' ? copyName(got.answer.value) : undefined;
          if (got.answer.case !== 'head' || name === undefined) throw new ConnectError('the answer names no copy', Code.DataLoss);
          if (got.answer.value.sizeBytes > BigInt(FILE_MAX_BYTES)) throw new ConnectError('the file is over 10 MiB', Code.OutOfRange);
          return { kind: 'pdf', filename: got.answer.value.filename, size: Number(got.answer.value.sizeBytes), ...name, token: headers !== undefined };
        },
        true,
        headers !== undefined,
      );
    } catch (error) {
      if (error instanceof ApiNotFound) return { kind: 'not_found' };
      throw error;
    } finally {
      leave();
    }
  };

  const readPicture = async (id: string, size: PictureSizeName, as: Reader | undefined, { known, signal, room }: PictureOptions): Promise<PictureRead> => {
    const headers = authorization(as);
    try {
      return await call(
        'ReadPicture',
        async (): Promise<PictureRead> => {
          try {
            const messages = pictures.readPicture(
              { pictureId: id, size: PICTURE_SIZE[size], knownSha256: Buffer.from(known ?? '', 'hex') },
              { ...(signal ? { signal } : {}), timeoutMs: PICTURE_TIMEOUT_MS, ...(headers ? { headers } : {}) },
            );
            return await copyIn(messages, { known, room });
          } catch (error) {
            // Neither is a failure: the reader went away, or waits their turn.
            if (signal?.aborted === true) return { kind: 'left' };
            if (ConnectError.from(error).code === Code.ResourceExhausted) return { kind: 'busy' };
            throw error;
          }
        },
        true,
        headers !== undefined,
      );
    } catch (error) {
      if (error instanceof ApiNotFound) return { kind: 'not_found' };
      throw error;
    }
  };

  const getPlacedPicture = async (place: PlaceName, seriesId: string, as?: Reader): Promise<PlacedPicture | undefined> => {
    const headers = authorization(as);
    try {
      return (await pictures.getPlacedPicture({ place: PLACE[place], seriesId }, { timeoutMs: PLACED_TIMEOUT_MS, ...(headers ? { headers } : {}) })).picture;
    } catch (error) {
      if (headers !== undefined && ConnectError.from(error).code === Code.Unauthenticated) throw new ApiTokenRefused('GetPlacedPicture');
      throw new ApiUnavailable('GetPlacedPicture');
    }
  };

  const getLinkTarget = async (id: string, as?: Reader): Promise<LinkRead> => {
    const headers = authorization(as);
    try {
      return await call(
        'GetLinkTarget',
        async (): Promise<LinkRead> => {
          const got = await content.getLinkTarget({ linkId: id }, headers ? { headers } : {});
          if (got.status === LinkTargetStatus.DISABLED) return { kind: 'disabled', fileId: got.fileId, page: got.page, ...(got.statusAt ? { at: timestampDate(got.statusAt) } : {}) };
          if (got.status !== LinkTargetStatus.ACTIVE || (got.kind !== LinkTargetKind.WEB && got.kind !== LinkTargetKind.MAIL)) return { kind: 'not_found' };
          return {
            kind: 'active',
            url: got.url,
            host: got.host,
            mail: got.kind === LinkTargetKind.MAIL,
            confirm: got.confirm,
            fileId: got.fileId,
            page: got.page,
            ...(got.statusAt ? { checkedAt: timestampDate(got.statusAt) } : {}),
          };
        },
        true,
        headers !== undefined,
      );
    } catch (error) {
      if (error instanceof ApiNotFound) return { kind: 'not_found' };
      throw error;
    }
  };

  const search = (query: string, page: number, as?: Reader): Promise<SearchRead> => {
    const headers = authorization(as);
    return call(
      'Search',
      async (): Promise<SearchRead> => {
        try {
          const got = await searches.search({ query, page }, headers ? { headers } : {});
          return { kind: 'ok', hits: got.hits, hasMore: got.hasMore };
        } catch (error) {
          const code = ConnectError.from(error).code;
          // The call and the code only: the API's message may repeat the query.
          if (code === Code.InvalidArgument) {
            log(JSON.stringify({ level: 'warn', msg: 'api search refused', rpc: 'Search', code: codeName(code) }));
            return { kind: 'invalid' };
          }
          if (code === Code.ResourceExhausted || code === Code.DeadlineExceeded) {
            log(JSON.stringify({ level: 'warn', msg: 'api search busy', rpc: 'Search', code: codeName(code) }));
            return { kind: 'busy' };
          }
          throw error;
        }
      },
      false,
      headers !== undefined,
    );
  };

  return {
    readFile,
    fileHead,
    readPicture,
    getPlacedPicture,
    getLinkTarget,
    search,
    listOccurrences: (from, to) =>
      call('ListOccurrences', async () => (await events.listOccurrences({ from: protoDate(from), to: protoDate(to), includeCancelled: true })).occurrences),
    getOccurrence: (id) => call('GetOccurrence', async () => (await events.getOccurrence({ id })).occurrence, true),
    listSeries: () => call('ListSeries', async () => (await events.listSeries({ includeInactive: false })).series),
    getRoster: () => call('GetRoster', async () => (await content.getRoster({})).offices),
    listPublishedItems: (kind, pageSize, as, pages = 1, years = {}) => {
      const headers = authorization(as);
      // The documents hold the newsletter's issues, and an older issue is loaded long after it was printed: asked for by
      // issue date, the current one is always on the first page. An API that does not know the order leaves it as it was.
      const order = kind === ContentKind.DOCUMENT ? PublishedItemOrder.ISSUE_DATE : PublishedItemOrder.UNSPECIFIED;
      return call(
        'ListPublishedItems',
        async () => {
          const items: ContentItem[] = [];
          let pageToken = '';
          for (let page = 0; page < pages; page++) {
            const got = await content.listPublishedItems({ kind, pageSize, pageToken, order, issueYearFrom: years.from ?? 0, issueYearTo: years.to ?? 0 }, headers ? { headers } : {});
            items.push(...got.items);
            pageToken = got.nextPageToken;
            if (pageToken === '') break;
          }
          // The list of some years is whole or it is none: a page never shows a part of it as all there is.
          if (pageToken !== '' && (years.from !== undefined || years.to !== undefined)) throw new Error('more than the pages asked for');
          return items;
        },
        false,
        headers !== undefined,
      );
    },
  };
}

/** Every read fails: the API is switched on but set up wrongly. */
export function unavailableReads(): ApiReads {
  const fail = (rpc: string) => () => Promise.reject(new ApiUnavailable(rpc));
  return {
    listOccurrences: fail('ListOccurrences'),
    getOccurrence: fail('GetOccurrence'),
    listSeries: fail('ListSeries'),
    getRoster: fail('GetRoster'),
    listPublishedItems: fail('ListPublishedItems'),
    readFile: fail('ReadFile'),
    fileHead: fail('GetFileHead'),
    getLinkTarget: fail('GetLinkTarget'),
    search: fail('Search'),
    readPicture: fail('ReadPicture'),
    getPlacedPicture: fail('GetPlacedPicture'),
  };
}
