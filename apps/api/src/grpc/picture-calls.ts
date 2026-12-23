// ============================================================================
// The calls that carry a picture, and their bounds. Each may hold a picture's
// bytes, so they have places of their OWN, beside the budgets of grpc/server.ts
// and never out of them: however many pictures are being read or sent, a page
// still finds its place.
//
//   reads     MAX_PICTURE_READS at once, and at most MAX_ANONYMOUS_PICTURE_READS
//             of them with no token, so visitors cannot keep a signed-in reader
//             out; and at most MAX_READS_EACH for one signed-in person, asked as soon
//             as the caller is known (pictureReaderInterceptor). Each holds one copy of at most MAX_COPY_BYTES
//             (pictures/reader.ts). A reader who takes nothing of what was sent for
//             PICTURE_IDLE_MS has the call ended; the API's own time never counts.
//             Each read also has a whole time, from its admission on: PICTURE_WHOLE_MS
//             and its size at PICTURE_BYTES_PER_SECOND, so that taking a little now
//             and then does not keep a place.
//   uploads   MAX_UPLOADS at once, and one for each person. One with no token is
//             refused on its headers. Another is only LOOKED at first, at most
//             MAX_UPLOAD_LOOKS at once: the handler takes a place with enterUpload once
//             it knows that the caller may send at all, without waiting for a byte, so
//             whoever may not send never holds one.
//             The sender has UPLOAD_MS for the whole file; nothing of it is kept
//             (pictures/upload.ts passes each chunk on), so what a call may hold is
//             the connection's own window and one message.
//
// One call too many is refused RESOURCE_EXHAUSTED on its headers. A place is
// given back once the stream is closed AND the work done for it has stopped: a
// reader who leaves while a copy is being fetched does not make room for another
// before that fetch is over.
// ============================================================================
import { Code, ConnectError, type ContextValues, type Interceptor } from '@connectrpc/connect';
import { callerOf } from '../auth/caller.js';
import { requestInfoOf } from './request.js';

const SERVICE = 'nwfl.mensa.v1.PictureService';
const READS: ReadonlySet<string> = new Set([`${SERVICE}/ReadPicture`, `${SERVICE}/PreviewPicture`]);
const UPLOAD = `${SERVICE}/AddPicture`;

export const MAX_PICTURE_READS = 12;
export const MAX_ANONYMOUS_PICTURE_READS = 9;
export const MAX_READS_EACH = 4;
export const MAX_UPLOADS = 2;
export const MAX_UPLOAD_LOOKS = 4;
export const PICTURE_IDLE_MS = 10_000;
export const PICTURE_WHOLE_MS = 30_000;
export const PICTURE_BYTES_PER_SECOND = 20_000;
export const UPLOAD_MS = 60_000;

export type PictureCallKind = 'read' | 'upload';
export const pictureCallKind = (rpc: string): PictureCallKind | undefined => (READS.has(rpc) ? 'read' : rpc === UPLOAD ? 'upload' : undefined);

export interface PictureCallLimits {
  reads: number;
  anonymousReads: number;
  readsEach: number;
  uploads: number;
  looks: number;
  idleMs: number;
  /** A read's whole time: this, and its size at `bytesPerSecond`. */
  wholeMs: number;
  bytesPerSecond: number;
  uploadMs: number;
}
export const PICTURE_CALL_LIMITS: PictureCallLimits = { reads: MAX_PICTURE_READS, anonymousReads: MAX_ANONYMOUS_PICTURE_READS, readsEach: MAX_READS_EACH, uploads: MAX_UPLOADS, looks: MAX_UPLOAD_LOOKS, idleMs: PICTURE_IDLE_MS, wholeMs: PICTURE_WHOLE_MS, bytesPerSecond: PICTURE_BYTES_PER_SECOND, uploadMs: UPLOAD_MS };

/** One call's place, from its admission until its stream is closed and its work has stopped. */
export class PicturePlace {
  #working = false;
  #closed = false;
  #idle: NodeJS.Timeout | undefined;
  #whole: NodeJS.Timeout | undefined;
  readonly #from = performance.now();

  /** `end` closes the stream of a reader who takes nothing, or too long (none for an upload); `release` gives the place back, once. */
  constructor(
    private readonly limits: Pick<PictureCallLimits, 'idleMs' | 'wholeMs' | 'bytesPerSecond'>,
    private readonly end: ((why: 'reader_idle' | 'reader_slow') => void) | undefined,
    private readonly release: () => void,
    /** Counts the place for this person, or throws: an upload's takes the place, a read's has it already. */
    readonly enter: (subject: string) => void,
  ) {
    this.carries(0);
  }

  /** The read answers this many bytes: its whole time follows, counted from its admission. */
  carries(bytes: number): void {
    const { end } = this;
    if (end === undefined || this.#closed) return;
    clearTimeout(this.#whole);
    const { wholeMs, bytesPerSecond } = this.limits;
    this.#whole = setTimeout(() => end('reader_slow'), Math.max(0, wholeMs + (bytes / bytesPerSecond) * 1000 - (performance.now() - this.#from)));
  }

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
      else if (this.end !== undefined) this.#idle = setTimeout(this.end, this.limits.idleMs, 'reader_idle');
    }
  }

  /** The call's stream is closed; called once. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#idle);
    clearTimeout(this.#whole);
    if (!this.#working) this.release();
  }
}

/** Who holds a place now. */
export class PicturePlaces {
  readonly #held = { reads: 0, anonymousReads: 0, looks: 0 };
  /** Who is sending now, and who reads how many. */
  readonly #senders = new Set<string>();
  readonly #readers = new Map<string, number>();
  constructor(private readonly limits: PictureCallLimits) {}

  /** A place for the call, or undefined when there is none for it. */
  admit(kind: PictureCallKind, anonymous: boolean, end: (why: 'reader_idle' | 'reader_slow') => void): PicturePlace | undefined {
    const held = this.#held;
    if (kind === 'upload') {
      if (held.looks >= this.limits.looks) return undefined;
      held.looks += 1;
      let sender: string | undefined;
      return new PicturePlace(
        this.limits,
        undefined,
        () => {
          if (sender === undefined) held.looks -= 1;
          else this.#senders.delete(sender);
        },
        (subject) => {
          if (this.#senders.has(subject)) throw new ConnectError('You are sending a picture already. Wait until it is done.', Code.ResourceExhausted);
          if (this.#senders.size >= this.limits.uploads) throw new ConnectError('Others are sending pictures just now. Try again in a minute.', Code.ResourceExhausted);
          this.#senders.add(subject);
          held.looks -= 1;
          sender = subject;
        },
      );
    }
    if (held.reads >= this.limits.reads || (anonymous && held.anonymousReads >= this.limits.anonymousReads)) return undefined;
    held.reads += 1;
    if (anonymous) held.anonymousReads += 1;
    let reader: string | undefined;
    return new PicturePlace(
      this.limits,
      end,
      () => {
        held.reads -= 1;
        if (anonymous) held.anonymousReads -= 1;
        if (reader === undefined) return;
        const left = (this.#readers.get(reader) as number) - 1;
        if (left === 0) this.#readers.delete(reader);
        else this.#readers.set(reader, left);
      },
      (subject) => {
        const has = this.#readers.get(subject) ?? 0;
        if (has >= this.limits.readsEach) throw new ConnectError('You are loading several pictures already. Try again in a moment.', Code.ResourceExhausted);
        this.#readers.set(subject, has + 1);
        reader = subject;
      },
    );
  }
}

/** Takes the upload's place for this person, once the handler knows that they may send. Without one nothing is taken in. */
export function enterUpload(values: ContextValues, subject: string): void {
  const enter = requestInfoOf(values)?.picture?.enter;
  if (enter === undefined) throw new ConnectError('no place for an upload', Code.Internal);
  enter(subject);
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

/** Counts a read for the person who asks, before the request itself is waited for. After the caller gate (interceptors.ts). */
export function pictureReaderInterceptor(): Interceptor {
  return (next) => (req) => {
    const { subject } = callerOf(req.contextValues);
    if (subject !== null && pictureCallKind(`${req.service.typeName}/${req.method.name}`) === 'read') requestInfoOf(req.contextValues)?.picture?.enter(subject);
    return next(req);
  };
}

/** The size a read's first message states (PictureInfo). */
function sizeIn(message: unknown): number | undefined {
  const { part } = message as { part?: { case?: string; value?: { sizeBytes?: bigint } } };
  return part?.case === 'info' ? Number(part.value?.sizeBytes ?? 0n) : undefined;
}

async function* steps<T>(messages: AsyncIterable<T>, place: PicturePlace): AsyncGenerator<T> {
  const from = messages[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await place.work(() => from.next());
      if (next.done === true) return;
      const size = sizeIn(next.value);
      if (size !== undefined) place.carries(size);
      yield next.value;
    }
  } finally {
    await from.return?.();
  }
}
