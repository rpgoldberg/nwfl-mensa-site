// ============================================================================
// The calls that carry a file (every call that streams its answer), and their
// bounds. Each holds a whole file in memory while its reader takes it, so they
// get places of their own INSIDE the site's budget (grpc/server.ts):
//
//   - at most MAX_FILE_CALLS at once, and at most MAX_ANONYMOUS_FILE_CALLS of
//     them with no token (one with a token the caller gate refuses ends before
//     any file is read), and at most MAX_PROOF_CALLS of them for a proof, which
//     may be larger than any other file. One over is refused RESOURCE_EXHAUSTED at once, and
//     the rest of the site's budget always stays for every other call;
//   - a place is given back once the call's stream is closed AND the work done
//     for it has stopped: a reader who leaves while the file is still being
//     read from the database holds the place until that read is over;
//   - a reader who does not take what was sent (one message of up to 64 KiB,
//     or what is left at the end) within FILE_IDLE_MS has the call ended, which it
//     reads as CANCELLED. The time the API itself takes never counts.
// ============================================================================
import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { requestInfoOf } from './request.js';

export const FILE_CALLS: ReadonlySet<string> = new Set(['nwfl.mensa.v1.ContentService/ReadFile', 'nwfl.mensa.v1.ContentService/ReadProof']);
export const MAX_FILE_CALLS = 8;
export const MAX_ANONYMOUS_FILE_CALLS = 5;
/** The call that carries a proof (render/proof-jobs.ts MAX_PROOF_BYTES). */
export const PROOF_CALL = 'nwfl.mensa.v1.ContentService/ReadProof';
export const MAX_PROOF_CALLS = 2;
export const FILE_IDLE_MS = 10_000;

/** One file call's place, from its admission until its stream is closed and its work has stopped. */
export class FileCall {
  #working = false;
  #closed = false;
  #idle: NodeJS.Timeout | undefined;

  /** `end` closes the stream of a reader who takes nothing; `release` gives the place back, once. */
  constructor(
    private readonly idleMs: number,
    private readonly end: () => void,
    private readonly release: () => void,
  ) {}

  /** Runs one step of the call. Between steps the call waits for its reader; after the stream is closed no step begins. */
  async work<T>(step: () => Promise<T>): Promise<T> {
    if (this.#closed) throw new ConnectError('the call is over', Code.Canceled);
    clearTimeout(this.#idle);
    this.#working = true;
    try {
      return await step();
    } finally {
      this.#working = false;
      if (this.#closed) this.release();
      else this.#idle = setTimeout(this.end, this.idleMs);
    }
  }

  /** The call's stream is closed; called once. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#idle);
    if (!this.#working) this.release();
  }
}

/** Tells a file call when the API works for it and when it waits for its reader. Outermost, so all of its work counts. */
export function fileCallInterceptor(): Interceptor {
  return (next) => async (req) => {
    const call = requestInfoOf(req.contextValues)?.file;
    if (call === undefined) return next(req);
    const response = await call.work(() => next(req));
    return response.stream ? { ...response, message: steps(response.message, call) } : response;
  };
}

async function* steps<T>(messages: AsyncIterable<T>, call: FileCall): AsyncGenerator<T> {
  const from = messages[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await call.work(() => from.next());
      if (next.done === true) return;
      yield next.value;
    }
  } finally {
    await from.return?.();
  }
}
