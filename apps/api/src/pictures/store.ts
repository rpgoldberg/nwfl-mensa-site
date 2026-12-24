// ============================================================================
// The client of the picture store (media.pictures.v1): put, read, delete, list.
// The store keeps clean copies by id and knows nothing else; who may see a
// picture is decided here, in the database, before it is asked.
//
//   Time     each call has one limit of its own, tries included. The store
//            handles one picture at a time and lets a second wait 10 s, so a put
//            has the longest: the sender's own minute (grpc/picture-calls.ts), and
//            the store's wait after it.
//   Retry    read, delete and list are asked again (three times in all) when the
//            store answers UNAVAILABLE. A put is not: its bytes came past once
//            and were not kept. The person sends the picture again, as a new id.
//            STOPPED_BY_DELETE and MALFORMED_REQUEST are final wherever they
//            come from: a put after the delete would bring an erased picture back.
//   Lost     a put that ends in UNAVAILABLE may still have been stored. The store
//            is asked for the five copies of the id: there, the put succeeded.
//            It does not say its pipeline version then ("not said").
//   Checked  no answer is taken on trust: a put gives five different copies, of
//            their right type and within their edge, or it failed; a read gives
//            exactly the bytes whose sha256 was recorded, whole, or nothing. A
//            copy is held in memory to be checked before its first byte leaves.
//
// The transport is gRPC over h2c; the mesh adds mTLS and our identity, which is
// the only thing that tells the store whose pictures these are.
// ============================================================================
import { Code, ConnectError, type Interceptor, type Transport, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { context, propagation } from '@opentelemetry/api';
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { PictureStoreService, Rendition, type RenditionInfo } from '../gen/media/pictures/v1/picture_store_pb.js';

/** The five copies by the database's names (picture_rendition), with the longest edge each may have. */
const COPIES = {
  webp_512: { wire: Rendition.WEBP_512, edge: 512, mime: 'image/webp' },
  webp_1024: { wire: Rendition.WEBP_1024, edge: 1024, mime: 'image/webp' },
  webp_1600: { wire: Rendition.WEBP_1600, edge: 1600, mime: 'image/webp' },
  jpeg_1024: { wire: Rendition.JPEG_1024, edge: 1024, mime: 'image/jpeg' },
  jpeg_2048: { wire: Rendition.JPEG_2048, edge: 2048, mime: 'image/jpeg' },
} as const;
export type CopyName = keyof typeof COPIES;
export const COPY_NAMES = Object.keys(COPIES) as CopyName[];

/** The largest copy a reader is given: a read holds it whole. The largest rendition is given to none (reader.ts). */
export const MAX_COPY_BYTES = 4 * 1024 * 1024;

/** The most pieces a copy of this size may come in: 1 KiB each and 16 more, where the contract's are up to 64 KiB. */
const mostPieces = (sizeBytes: number): number => Math.ceil(sizeBytes / 1024) + 16;

/** One copy as the store described it, and as the database records it. */
export interface Copy {
  rendition: CopyName;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  sha256: Buffer;
}

export interface Stored {
  copies: Copy[];
  pipelineVersion: string;
}

export interface Upload {
  id: string;
  sizeBytes: number;
  sha256: Buffer;
}

export interface PictureStore {
  put(upload: Upload, pieces: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<Stored>;
  /** The bytes of a recorded copy. */
  read(id: string, copy: Copy, signal?: AbortSignal): Promise<Buffer>;
  /** Erases every object of the picture; answers once none is left, with how many there were. */
  delete(id: string, signal?: AbortSignal): Promise<number>;
  list(after: string, size?: number, signal?: AbortSignal): Promise<{ ids: string[]; next: string }>;
}

/** What the store says of the picture itself (contract, point 11). */
const PICTURE_REFUSALS = ['UNSUPPORTED_FORMAT', 'TOO_MANY_BYTES', 'TOO_MANY_PIXELS', 'UNDECODABLE', 'HASH_MISMATCH', 'ANIMATED', 'MALFORMED_REQUEST'] as const;
export type StoreReason =
  | (typeof PICTURE_REFUSALS)[number]
  | 'STOPPED_BY_DELETE'
  | 'ALREADY_EXISTS'
  | 'NOT_FOUND'
  /** The store, or our own limit, gave up. */
  | 'TIMED_OUT'
  /** The caller went away. */
  | 'LEFT'
  /** One of its copies is larger than a reader is given: sending the same picture again ends the same way. */
  | 'COPY_TOO_LARGE'
  /** An answer that is not what the contract, or the record, says. */
  | 'WRONG_ANSWER'
  | 'UNAVAILABLE';

export class StoreError extends Error {
  /** `final`: the same call would end the same way, or must not be made again. */
  constructor(
    readonly reason: StoreReason,
    readonly final: boolean,
  ) {
    super(`the picture store: ${reason}`);
    this.name = 'StoreError';
  }

  static from(error: unknown): StoreError {
    if (error instanceof StoreError) return error;
    const { code, rawMessage } = ConnectError.from(error);
    switch (code) {
      case Code.InvalidArgument: {
        const known = PICTURE_REFUSALS.find((reason) => reason === rawMessage);
        return new StoreError(known ?? 'WRONG_ANSWER', true);
      }
      case Code.FailedPrecondition:
        return new StoreError('STOPPED_BY_DELETE', true);
      case Code.AlreadyExists:
        return new StoreError('ALREADY_EXISTS', true);
      case Code.NotFound:
        return new StoreError('NOT_FOUND', true);
      case Code.DeadlineExceeded:
        return new StoreError('TIMED_OUT', false);
      case Code.Canceled:
        return new StoreError('LEFT', true);
      default:
        return new StoreError('UNAVAILABLE', false);
    }
  }
}

const wrong = (): StoreError => new StoreError('WRONG_ANSWER', true);

export interface StoreLimits {
  putMs: number;
  readMs: number;
  deleteMs: number;
  listMs: number;
  /** Before the second try; twice that before the third. */
  pauseMs: number;
}
export const STORE_LIMITS: StoreLimits = { putMs: 75_000, readMs: 8_000, deleteMs: 20_000, listMs: 20_000, pauseMs: 200 };
const TRIES = 3;
/** The contract's largest message. */
const CHUNK = 64 * 1024;

function copyOf(info: RenditionInfo): Copy {
  const rendition = COPY_NAMES.find((name) => COPIES[name].wire === info.rendition);
  if (rendition === undefined) throw wrong();
  const { edge, mime } = COPIES[rendition];
  const fits = info.width >= 1 && info.height >= 1 && Math.max(info.width, info.height) <= edge;
  if (!fits || info.mimeType !== mime || info.sizeBytes < 1n || info.sizeBytes > BigInt(Number.MAX_SAFE_INTEGER) || info.sha256.length !== 32) throw wrong();
  if (rendition !== 'jpeg_2048' && info.sizeBytes > BigInt(MAX_COPY_BYTES)) throw new StoreError('COPY_TOO_LARGE', true);
  return { rendition, mimeType: mime, width: info.width, height: info.height, sizeBytes: Number(info.sizeBytes), sha256: Buffer.from(info.sha256) };
}

/** The head, then the bytes in the store's own chunks, whatever pieces they come in. */
async function* messages(upload: Upload, pieces: AsyncIterable<Uint8Array>) {
  yield { part: { case: 'head' as const, value: { pictureId: upload.id, sizeBytes: BigInt(upload.sizeBytes), sha256: upload.sha256 } } };
  for await (const piece of pieces) {
    for (let at = 0; at < piece.length; at += CHUNK) yield { part: { case: 'chunk' as const, value: piece.subarray(at, at + CHUNK) } };
  }
}

export function pictureStore(transport: Transport, overrides: Partial<StoreLimits> = {}): PictureStore {
  const limits = { ...STORE_LIMITS, ...overrides };
  const client = createClient(PictureStoreService, transport);

  /** One call within `ms`, asked again while the store says to and time is left. */
  const asking = async <T>(ms: number, signal: AbortSignal | undefined, call: (options: { timeoutMs: number; signal?: AbortSignal }) => Promise<T>): Promise<T> => {
    const until = Date.now() + ms;
    for (let tried = 1; ; tried += 1) {
      try {
        return await call({ timeoutMs: Math.max(1, until - Date.now()), ...(signal === undefined ? {} : { signal }) });
      } catch (error) {
        const refused = StoreError.from(error);
        const wait = limits.pauseMs * tried;
        if (refused.reason !== 'UNAVAILABLE' || tried === TRIES || signal?.aborted === true || Date.now() + wait >= until) throw refused;
        await pause(wait);
      }
    }
  };

  /** What the store says of one copy: a read's first message, and no more of it. */
  const described = (id: string, name: CopyName, signal: AbortSignal | undefined): Promise<Copy> =>
    asking(limits.readMs, signal, async (options) => {
      for await (const { part } of client.getRendition({ pictureId: id, rendition: COPIES[name].wire }, options)) {
        const copy = part.case === 'info' ? copyOf(part.value) : undefined;
        if (copy?.rendition !== name) throw wrong();
        return copy;
      }
      throw wrong();
    });

  return {
    put: async (upload, pieces, signal) => {
      try {
        const answer = await client.putPicture(messages(upload, pieces), { timeoutMs: limits.putMs, ...(signal === undefined ? {} : { signal }) });
        const copies = answer.renditions.map(copyOf);
        const byName = COPY_NAMES.map((name) => copies.find((copy) => copy.rendition === name));
        if (answer.pictureId !== upload.id || copies.length !== COPY_NAMES.length || byName.includes(undefined) || answer.pipelineVersion === '' || answer.pipelineVersion.length > 100) throw wrong();
        return { copies: byName as Copy[], pipelineVersion: answer.pipelineVersion };
      } catch (error) {
        const refused = StoreError.from(error);
        if (refused.reason !== 'UNAVAILABLE') throw refused;
        // The answer may be all that was lost.
        try {
          const copies: Copy[] = [];
          for (const name of COPY_NAMES) copies.push(await described(upload.id, name, signal));
          return { copies, pipelineVersion: 'not said' };
        } catch {
          throw refused;
        }
      }
    },

    read: (id, copy, signal) =>
      asking(limits.readMs, signal, async (options) => {
        const chunks: Uint8Array[] = [];
        let total = 0;
        let told: Copy | undefined;
        for await (const { part } of client.getRendition({ pictureId: id, rendition: COPIES[copy.rendition].wire }, options)) {
          if (told === undefined) {
            if (part.case !== 'info') throw wrong();
            told = copyOf(part.value);
            if (told.rendition !== copy.rendition || told.sizeBytes !== copy.sizeBytes) throw wrong();
            continue;
          }
          // An empty piece adds nothing, however many come; and very small ones cost more than they carry.
          if (part.case !== 'chunk' || part.value.length === 0 || chunks.length === mostPieces(copy.sizeBytes)) throw wrong();
          total += part.value.length;
          if (total > copy.sizeBytes) throw wrong();
          chunks.push(part.value);
        }
        const bytes = Buffer.concat(chunks);
        if (bytes.length !== copy.sizeBytes || !createHash('sha256').update(bytes).digest().equals(copy.sha256)) throw wrong();
        return bytes;
      }),

    delete: (id, signal) => asking(limits.deleteMs, signal, async (options) => (await client.deletePicture({ pictureId: id }, options)).objectsDeleted),

    list: (after, size = 500, signal) =>
      asking(limits.listMs, signal, async (options) => {
        const page = await client.listPictures({ pageSize: size, pageToken: after }, options);
        return { ids: page.pictureIds, next: page.nextPageToken };
      }),
  };
}

/** The caller's trace goes with each call, so the store's log lines can be found by it. */
const traced: Interceptor = (next) => (request) => {
  propagation.inject(context.active(), request.header, { set: (header, key, value) => header.set(key, value) });
  return next(request);
};

export const pictureStoreAt = (address: string): PictureStore => pictureStore(createGrpcTransport({ baseUrl: address, interceptors: [traced], readMaxBytes: 256 * 1024 }));

const none = (): Promise<never> => Promise.reject(new StoreError('UNAVAILABLE', false));
/** No store is configured: every call says "try again", and the pages show without pictures. */
export const NO_STORE: PictureStore = { put: none, read: none, delete: none, list: none };
