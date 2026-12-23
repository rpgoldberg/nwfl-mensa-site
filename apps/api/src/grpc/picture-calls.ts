// ============================================================================
// The calls that carry a picture, and their bounds. Each may hold a picture's
// bytes, so they have places of their OWN, beside the budgets of grpc/server.ts
// and never out of them: however many pictures are being read or sent, a page
// still finds its place.
//
//   reads     MAX_PICTURE_READS at once, and at most MAX_ANONYMOUS_PICTURE_READS
//             of them with no token, so visitors cannot keep a signed-in reader
//             out. Each holds one copy of at most MAX_COPY_BYTES
//             (pictures/reader.ts). A reader who takes nothing of what was sent for
//             PICTURE_IDLE_MS has the call ended; the API's own time never counts.
//   uploads   MAX_UPLOADS at once. One with no token is refused on its headers.
//             The sender has UPLOAD_MS for the whole file; nothing of it is kept
//             (pictures/upload.ts passes each chunk on), so what a call may hold is
//             the connection's own window and one message.
//
// One call too many is refused RESOURCE_EXHAUSTED on its headers. A place is
// given back once the stream is closed AND the work done for it has stopped: a
// reader who leaves while a copy is being fetched does not make room for another
// before that fetch is over.
// ============================================================================
import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { requestInfoOf } from './request.js';

const SERVICE = 'nwfl.mensa.v1.PictureService';
const READS: ReadonlySet<string> = new Set([`${SERVICE}/ReadPicture`, `${SERVICE}/PreviewPicture`]);
const UPLOAD = `${SERVICE}/AddPicture`;

export const MAX_PICTURE_READS = 12;
export const MAX_ANONYMOUS_PICTURE_READS = 9;
export const MAX_UPLOADS = 2;
export const PICTURE_IDLE_MS = 10_000;
export const UPLOAD_MS = 60_000;

export type PictureCallKind = 'read' | 'upload';
export const pictureCallKind = (rpc: string): PictureCallKind | undefined => (READS.has(rpc) ? 'read' : rpc === UPLOAD ? 'upload' : undefined);

export interface PictureCallLimits {
  reads: number;
  anonymousReads: number;
  uploads: number;
  idleMs: number;
  uploadMs: number;
}
export const PICTURE_CALL_LIMITS: PictureCallLimits = { reads: MAX_PICTURE_READS, anonymousReads: MAX_ANONYMOUS_PICTURE_READS, uploads: MAX_UPLOADS, idleMs: PICTURE_IDLE_MS, uploadMs: UPLOAD_MS };

/** One call's place, from its admission until its stream is closed and its work has stopped. */
export class PicturePlace {
  #working = false;
  #closed = false;
  #idle: NodeJS.Timeout | undefined;

  /** `end` closes the stream of a reader who takes nothing (none for an upload); `release` gives the place back, once. */
  constructor(
    private readonly idleMs: number,
    private readonly end: (() => void) | undefined,
    private readonly release: () => void,
  ) {}

  /** Runs one step of the call. Between steps the call waits for its reader; once the stream is closed no step begins. */
  async work<T>(step: () => Promise<T>): Promise<T> {
    if (this.#closed) throw new ConnectError('the call is over', Code.Canceled);
    clearTimeout(this.#idle);
    this.#working = true;
    try {
      return await step();
    } finally {
      this.#working = false;
      if (this.#closed) this.release();
      else if (this.end !== undefined) this.#idle = setTimeout(this.end, this.idleMs);
    }
  }

  /** The call's stream is closed; called once. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#idle);
    if (!this.#working) this.release();
  }
}

/** Who holds a place now. */
export class PicturePlaces {
  readonly #held = { reads: 0, anonymousReads: 0, uploads: 0 };
  constructor(private readonly limits: PictureCallLimits) {}

  /** A place for the call, or undefined when there is none for it. */
  admit(kind: PictureCallKind, anonymous: boolean, end: () => void): PicturePlace | undefined {
    const held = this.#held;
    if (kind === 'upload') {
      if (held.uploads >= this.limits.uploads) return undefined;
      held.uploads += 1;
      return new PicturePlace(this.limits.idleMs, undefined, () => (held.uploads -= 1));
    }
    if (held.reads >= this.limits.reads || (anonymous && held.anonymousReads >= this.limits.anonymousReads)) return undefined;
    held.reads += 1;
    if (anonymous) held.anonymousReads += 1;
    return new PicturePlace(this.limits.idleMs, end, () => {
      held.reads -= 1;
      if (anonymous) held.anonymousReads -= 1;
    });
  }
}

/** Tells a place when the API works for its call and when it waits for the reader. Outermost, so all of its work counts. */
export function pictureCallInterceptor(): Interceptor {
  return (next) => async (req) => {
    const place = requestInfoOf(req.contextValues)?.picture;
    if (place === undefined) return next(req);
    const response = await place.work(() => next(req));
    return response.stream ? { ...response, message: steps(response.message, place) } : response;
  };
}

async function* steps<T>(messages: AsyncIterable<T>, place: PicturePlace): AsyncGenerator<T> {
  const from = messages[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await place.work(() => from.next());
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    await from.return?.();
  }
}
