// The officers' calls for event pictures (PictureService), with the signed-in officer's own token, as officer-events.ts
// reads the calendar: gRPC over HTTP/2 only, the API's address and time from API_URL and API_TIMEOUT_MS; a picture on its
// way in has a time of its own. The API decides who may do what.
//
// A refusal becomes the one thing a page can act on: editor.ts's errors, and two of its own (AlreadyInSet, PicturesBusy).
// A saving call without a clear answer is NotConfirmed (saving.ts). Logged by call and code only.
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { createHash } from 'node:crypto';
import { PUBLIC_ONLY } from 'astro:env/server';
import { apiLog } from '../../../server/log.mjs';
import { traceInterceptor } from '../../../server/trace.mjs';
import { type PictureNamesRule, type PicturePeopleRule, type PictureRule, PictureService, type PictureSetVersion, type SavePictureSetRequest_EntrySchema } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { type ApiConfig, ApiNotFound, ApiUnavailable, PICTURE_SIZE, PICTURE_TIMEOUT_MS, type PictureOptions, type PictureRead, type PictureSizeName, READ_MAX_BYTES, type Reader, apiSetup, copyIn, sendable } from './client';
import { DraftChanged, EditorRefused, NotAllowed, STALE_BASE, SignInAgain, baseTimestamp, plainReason } from './editor';
import type { RemovalReason } from '../editor/picture-removal';
import { failureOf } from './saving';

/** A picture's whole time in the API: its own is at most 95 s (75 to store, 20 to delete), and the edge gives a page 125 s. */
export const ADD_TIMEOUT_MS = 100_000;
const CHUNK = 64 * 1024;
/** The API's words when the picture service did not take a picture (apps/api/src/pictures/upload.ts): nothing was kept. */
export const NOT_STORED = 'The picture could not be stored just now. Try again in a minute.';

/** These very bytes are in the set. */
export class AlreadyInSet extends Error {
  override name = 'AlreadyInSet';
}
/** Too many pictures on their way in the API just now. */
export class PicturesBusy extends Error {
  override name = 'PicturesBusy';
}

export type PictureEntry = MessageInitShape<typeof SavePictureSetRequest_EntrySchema>;
export interface PictureSet {
  live?: PictureSetVersion;
  working?: PictureSetVersion;
}

export interface OfficerPicturesApi {
  set(as: Reader, setId: string): Promise<PictureSet>;
  /** The whole draft as it is to be, in order. `base`: what the form was opened from (editor.ts baseToken); DraftChanged if it is no longer current. */
  save(as: Reader, setId: string, base: string, pictures: PictureEntry[]): Promise<PictureSetVersion>;
  /** One picture, at the end of the draft. */
  add(as: Reader, setId: string, file: Buffer): Promise<{ pictureId: string }>;
  /** A picture's copy for the officers' pages, published or not. */
  copy(as: Reader, pictureId: string, size: PictureSizeName, options: PictureOptions): Promise<PictureRead>;
  /** Whether the API has TakeDownPicture yet; without it no page offers it. */
  takesDown: boolean;
  /** One picture, at once and for good. */
  takeDown(as: Reader, pictureId: string, reason: RemovalReason): Promise<void>;
  rule(as: Reader): Promise<PictureRule>;
  setRule(as: Reader, rule: { people: PicturePeopleRule; names: PictureNamesRule }): Promise<PictureRule>;
}

/** TakeDownPicture is not in the generated client yet: called when it is, by the names and numbers of its proto. */
type TakeDownCall = (request: { pictureId: string; reason: number }, options: object) => Promise<unknown>;
const REMOVAL: Record<RemovalReason, number> = { asked: 1, no_yes: 2, private_detail: 3, rights: 4, wrong_picture: 5, other: 6 };

const codeName = (code: Code) => Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANSWERED = new Set([Code.Unauthenticated, Code.PermissionDenied, Code.NotFound, Code.InvalidArgument, Code.FailedPrecondition, Code.AlreadyExists, Code.ResourceExhausted]);

export function grpcOfficerPictures(config: ApiConfig, log: (line: string) => void, addTimeoutMs = ADD_TIMEOUT_MS): OfficerPicturesApi {
  const connection = () => createGrpcTransport({ baseUrl: config.baseUrl, defaultTimeoutMs: config.timeoutMs, readMaxBytes: READ_MAX_BYTES, interceptors: [traceInterceptor] });
  const pictures = createClient(PictureService, connection());
  // The pictures themselves, in and out, use a connection of their own, as in client.ts.
  const files = createClient(PictureService, connection());
  const { takeDownPicture } = pictures as unknown as { takeDownPicture?: TakeDownCall };

  const failed = (rpc: string, error: unknown): Error => {
    const { code, rawMessage } = ConnectError.from(error);
    log(JSON.stringify(ANSWERED.has(code) ? { level: 'warn', msg: 'api refused the call', rpc, code: codeName(code) } : { level: 'error', msg: 'api call failed', rpc, code: codeName(code) }));
    switch (code) {
      case Code.Unauthenticated:
        return new SignInAgain(rpc);
      case Code.PermissionDenied:
        return new NotAllowed(rpc);
      case Code.NotFound:
        return new ApiNotFound(rpc);
      case Code.AlreadyExists:
        return new AlreadyInSet(rpc);
      case Code.ResourceExhausted:
        return new PicturesBusy(rpc);
      case Code.FailedPrecondition:
      case Code.InvalidArgument:
        return rawMessage === STALE_BASE ? new DraftChanged(rpc) : new EditorRefused(rpc, plainReason(rawMessage));
      default:
        return code === Code.Unavailable && rawMessage === NOT_STORED ? new EditorRefused(rpc, NOT_STORED) : failureOf([PictureService], rpc, error);
    }
  };
  const call = async <T>(rpc: string, as: Reader, run: (options: { headers: { authorization: string } }) => Promise<T | undefined>, setId?: string): Promise<T> => {
    const reader = sendable(as);
    if (reader === undefined) throw new SignInAgain(rpc);
    // An id in a page's path is anyone's to type: one that is none is no set, never sent.
    if (setId !== undefined && !UUID.test(setId)) throw new ApiNotFound(rpc);
    try {
      const answer = await run({ headers: { authorization: `Bearer ${reader.bearer}` } });
      if (answer === undefined) throw new ConnectError('nothing in the answer', Code.DataLoss);
      return answer;
    } catch (error) {
      throw failed(rpc, error);
    }
  };

  async function* parts(itemId: string, file: Buffer) {
    yield { part: { case: 'head' as const, value: { itemId, sizeBytes: BigInt(file.length), sha256: createHash('sha256').update(file).digest() } } };
    for (let at = 0; at < file.length; at += CHUNK) yield { part: { case: 'chunk' as const, value: file.subarray(at, at + CHUNK) } };
  }

  return {
    set: (as, setId) =>
      call(
        'GetPictureSet',
        as,
        async (o) => {
          const { live, working } = await pictures.getPictureSet({ itemId: setId }, o);
          return live === undefined && working === undefined ? undefined : { ...(live ? { live } : {}), ...(working ? { working } : {}) };
        },
        setId,
      ),
    save: (as, setId, base, entries) => {
      const updatedAt = baseTimestamp(base);
      return call('SavePictureSet', as, async (o) => (await pictures.savePictureSet({ itemId: setId, ...(updatedAt ? { base: { updatedAt } } : {}), pictures: entries }, o)).working, setId);
    },
    add: (as, setId, file) => call('AddPicture', as, async (o) => ({ pictureId: (await files.addPicture(parts(setId, file), { ...o, timeoutMs: addTimeoutMs })).pictureId }), setId),
    copy: async (as, pictureId, size, { signal, room }) => {
      try {
        const got = await call('PreviewPicture', as, (o) => copyIn(files.previewPicture({ pictureId, size: PICTURE_SIZE[size] }, { ...o, ...(signal ? { signal } : {}), timeoutMs: PICTURE_TIMEOUT_MS }), { known: undefined, room }), pictureId);
        // Seen before it is approved: never for a cache, whatever the picture itself is.
        return 'info' in got ? { ...got, info: { ...got.info, membersOnly: true } } : got;
      } catch (error) {
        // Not an officer to the API, or not this officer's: to them there is no such picture.
        if (error instanceof ApiNotFound || error instanceof NotAllowed || error instanceof SignInAgain) return { kind: 'not_found' };
        if (error instanceof PicturesBusy) return { kind: 'busy' };
        if (signal?.aborted === true) return { kind: 'left' };
        throw error;
      }
    },
    takesDown: takeDownPicture !== undefined,
    takeDown: async (as, pictureId, reason) => {
      if (takeDownPicture === undefined) throw new ApiUnavailable('TakeDownPicture');
      await call('TakeDownPicture', as, (o) => takeDownPicture({ pictureId, reason: REMOVAL[reason] }, o), pictureId);
    },
    rule: (as) => call('GetPictureRule', as, async (o) => (await pictures.getPictureRule({}, o)).rule),
    setRule: (as, rule) => call('SetPictureRule', as, async (o) => (await pictures.setPictureRule(rule, o)).rule),
  };
}

/** The client for this environment: none without API_URL, and none in a public-only build (no sign-in at all). */
export function officerPicturesFromEnv(env: Record<string, string | undefined>, { publicOnly, log }: { publicOnly: boolean; log: (line: string) => void }): OfficerPicturesApi | undefined {
  if (publicOnly) return undefined;
  const setup = apiSetup(env);
  if (!setup.enabled) return undefined;
  if ('error' in setup) {
    log(JSON.stringify({ level: 'error', msg: setup.error }));
    const fail = (rpc: string) => () => Promise.reject(new ApiUnavailable(rpc));
    return { set: fail('GetPictureSet'), save: fail('SavePictureSet'), add: fail('AddPicture'), copy: fail('PreviewPicture'), takesDown: false, takeDown: fail('TakeDownPicture'), rule: fail('GetPictureRule'), setRule: fail('SetPictureRule') };
  }
  return grpcOfficerPictures(setup.config, log);
}

let client: { api: OfficerPicturesApi | undefined } | undefined;

/** One per process, as editorApi() is. */
export function officerPicturesApi(): OfficerPicturesApi | undefined {
  client ??= { api: officerPicturesFromEnv(process.env, { publicOnly: PUBLIC_ONLY, log: apiLog }) };
  return client.api;
}
