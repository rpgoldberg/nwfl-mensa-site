// One copy of a file in memory for everybody who is served that same copy.
//
// The API decides, for every request, before a byte is sent: it is asked which copy this reader is served now
// (GetFileHead, with the reader's own token or none), and names it by its hash and the audience it answered for.
// Only the copy so named is looked for in memory, for that file, never "the file" alone. So a copy for members is never found for a
// visitor, and a file withdrawn or corrected is out of reach at once, whatever is still in memory. Beside that, a
// copy not for the public is never given to a request that went without a token.
//
// The first reader of a copy has it read from the API, with their own token (ReadFile decides again, and names what
// it sends); the others wait for that one reading, which goes on as long as anyone waits. Nothing is sent before the
// whole copy is there and its hash is right. A reader who had to wait is asked about once more: what counts is what
// the API says when their file begins.
import { createHash } from 'node:crypto';
import { logEntry } from '../../server/log.mjs';
import { ApiBusy, ApiUnavailable, type FileRead, type HeadRead } from './api/client';
import { type Asker, FileRoom, ROOM, type Stay } from './file-room';

/** How long a reader waits for their turn, the API's busy moments included. */
export const WAIT_MS = 45_000;
/** Between two asks of a busy API: uneven, so that two sites do not keep in step. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 500 + Math.random() * 2_500));

/**
 * Large files come from the API one after another, as each on its way takes more memory for a moment than its own
 * size: those that signed-in readers are the first to ask for in one row, those of the others in another. One that
 * has not come after this long lets the next begin.
 */
export const ALONE_MS = 4_000;
type Row = 'signed in' | 'signed out';
const rows: Record<Row, Promise<void>> = { 'signed in': Promise.resolve(), 'signed out': Promise.resolve() };
function inTurn<T>(row: Row, work: () => Promise<T>): Promise<T> {
  const before = rows[row];
  let next = () => {};
  rows[row] = new Promise((resolve) => (next = resolve));
  return before.then(() => {
    const timer = setTimeout(next, ALONE_MS);
    return work().finally(() => {
      clearTimeout(timer);
      next();
    });
  });
}

export interface FileSource {
  /** The file asked for. */
  id: string;
  /** Which copy the reader is served now. */
  head(): Promise<HeadRead>;
  /** That copy's bytes. */
  read(): Promise<FileRead>;
}
type Named = Extract<HeadRead, { kind: 'pdf' }>;
/** Its bytes, whole, until `leave` is called: once this reader's connection is done with them. */
export interface OpenFile {
  kind: 'pdf';
  size: number;
  filename: string;
  bytes: Buffer<ArrayBuffer>;
  /** Since when somebody waits whom this reader's leaving would help (file-room.ts); undefined when nobody does. */
  waitedOn(): number | undefined;
  leave(): void;
}
export type Opened = OpenFile | { kind: 'not_found' } | { kind: 'not_ready' } | { kind: 'busy' } | { kind: 'left' };

/** What happened since the last line of the log: counts, and nothing of whom or which file. */
const counts = { asked: 0, read: 0, shared: 0, waited: 0, busy: 0, let_go: 0 };
const log = (level: 'info' | 'warn', msg: string, more: Record<string, unknown> = {}) => console.log(logEntry({ level, msg, ...more }));

/** A copy, from the moment it is asked for. */
class Copy {
  bytes: Buffer<ArrayBuffer> | undefined;
  whole = false;
  #dropped = false;
  #source: ReadableStreamDefaultReader<Uint8Array> | undefined;
  readonly #ready: Promise<boolean | Error>;

  constructor(named: Pick<Named, 'size'> & Partial<Named>, read: () => Promise<FileRead>, until: number, row?: Row) {
    const load = () => this.#load(named, read, until);
    this.#ready = (row !== undefined && named.size > ROOM.small.size ? inTurn(row, load) : load()).then(
      (whole) => (this.whole = whole && !this.#dropped),
      (error: unknown) => (error instanceof ApiUnavailable && !(error instanceof ApiBusy) ? false : (error as Error)),
    );
  }

  /** True once it is all there and is what was named; false when it will not be; or what kept it from being asked for. */
  ready(): Promise<boolean | Error> {
    return this.#ready;
  }

  async #load(named: Pick<Named, 'size'> & Partial<Named>, read: () => Promise<FileRead>, until: number): Promise<boolean> {
    if (this.#dropped) return false;
    const file = await patiently(read, until, () => this.#dropped);
    if (file.kind !== 'pdf') return false;
    const letGo = () => file.body.cancel().catch(() => undefined);
    if (this.#dropped || file.size !== named.size || file.sha256 !== named.sha256 || file.audience !== named.audience) {
      await letGo();
      return false;
    }
    counts.read++;
    this.#source = file.body.getReader();
    const bytes = Buffer.allocUnsafeSlow(named.size);
    this.bytes = bytes;
    const hash = createHash('sha256');
    let at = 0;
    for (;;) {
      const { done, value } = await this.#source.read();
      if (this.#dropped) return false;
      if (done) break;
      if (at + value.length > bytes.length) return false;
      bytes.set(value, at);
      hash.update(value);
      at += value.length;
    }
    return at === bytes.length && (named.sha256 === undefined || hash.digest('hex') === named.sha256);
  }

  /** Its memory is given back now, not when the collector next runs. */
  drop(): void {
    this.#dropped = true;
    this.whole = false;
    this.#source?.cancel().catch(() => undefined);
    this.bytes?.buffer.transfer(0);
    this.bytes = undefined;
  }
}

/** `ask`, again and again while the API says it is busy, until `until`. */
export async function patiently<T>(ask: () => Promise<T>, until: number, stop: () => boolean = () => false): Promise<T> {
  for (;;) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof ApiBusy) || stop() || Date.now() >= until) throw error;
      await pause();
    }
  }
}

const room = new FileRoom<Copy>();
const same = (a: Named, b: Named) => a.sha256 === b.sha256 && a.audience === b.audience;
/** One copy of one file: found only by the file's own id, and with the hash, the audience and the size the API named. */
const keyOf = (id: string, named: Named) => `${id} ${named.sha256} ${named.audience} ${named.size}`;

/** `work`, or undefined as soon as the reader is gone. */
function unlessGone<T>(work: Promise<T>, gone: AbortSignal | undefined): Promise<T | undefined> {
  if (gone === undefined) return work;
  return new Promise((resolve, reject) => {
    const left = () => resolve(undefined);
    if (gone.aborted) left();
    gone.addEventListener('abort', left, { once: true });
    work.then(resolve, reject).finally(() => gone.removeEventListener('abort', left));
  });
}

/** The file as this reader is served it now. `gone`: aborted when they leave. */
export async function openFile(source: FileSource, asker: Asker, gone?: AbortSignal, ms = WAIT_MS): Promise<Opened> {
  const until = Date.now() + ms;
  counts.asked++;
  sayLater();
  const ask = async (): Promise<HeadRead> => {
    const head = await patiently(source.head, until, () => gone?.aborted ?? false);
    if (head.kind === 'pdf' && head.audience !== 'public' && !head.token) {
      log('warn', 'a copy not for the public was named without a token');
      throw new ApiUnavailable('GetFileHead');
    }
    return head;
  };
  const busy = (): Opened => {
    if (gone?.aborted) return { kind: 'left' };
    counts.busy++;
    return { kind: 'busy' };
  };
  let failures = 0;
  let stay: Stay<Copy> | undefined;
  try {
    let named = await ask();
    for (;;) {
      if (named.kind !== 'pdf') return named;
      const { size } = named;
      const now = named;
      stay = await room.enter(asker, keyOf(source.id, now), size, () => new Copy(now, source.read, until, asker.signedIn ? 'signed in' : 'signed out'), until - Date.now(), gone);
      if (stay === undefined) return busy();
      if (stay.waited) counts.waited++;
      if (!stay.first) counts.shared++;
      const stood = stay.waited || !stay.copy.whole;
      const whole = await unlessGone(stay.copy.ready(), gone);
      if (gone?.aborted) return { kind: 'left' };
      if (whole === true) {
        // The first reader's own reading was asked for just now; anyone else who waited is asked about again.
        if (!stay.first && stood) named = await ask();
        if (named.kind === 'pdf' && same(named, now)) {
          const open: OpenFile = { kind: 'pdf', size, filename: named.filename, bytes: stay.copy.bytes as Buffer<ArrayBuffer>, waitedOn: () => room.waitedOn(asker, size), leave: stay.leave };
          stay = undefined;
          return open;
        }
      } else {
        room.discard(stay.copy);
        // The time of the reader who began it was up, not this one's: once more, in their own time.
        const theirs = whole instanceof ApiBusy && !stay.first && Date.now() < until;
        if (whole instanceof Error && !theirs) throw whole;
        if (!theirs && ++failures > 1) throw new ApiUnavailable('ReadFile');
        named = await ask();
      }
      stay.leave();
      stay = undefined;
    }
  } catch (error) {
    if (error instanceof ApiBusy) return busy();
    throw error;
  } finally {
    stay?.leave();
  }
}

let alone = 0;
/** A file already on its way that is this reader's alone (a proof; an API that does not name its copies): now, or busy. */
export async function openOwn(file: Extract<FileRead, { kind: 'pdf' }>, asker: Asker, gone?: AbortSignal): Promise<Opened> {
  counts.asked++;
  sayLater();
  const { size, filename } = file;
  const stay = await room.enter(asker, `own ${++alone}`, size, () => new Copy(file, () => Promise.resolve(file), 0), 0, gone);
  if (stay === undefined) {
    await file.body.cancel().catch(() => undefined);
    if (gone?.aborted) return { kind: 'left' };
    counts.busy++;
    return { kind: 'busy' };
  }
  const whole = await unlessGone(stay.copy.ready(), gone);
  // Nobody else reads it, and it does not rest.
  room.discard(stay.copy);
  if (whole === true && !gone?.aborted) return { kind: 'pdf', size, filename, bytes: stay.copy.bytes as Buffer<ArrayBuffer>, waitedOn: () => room.waitedOn(asker, size), leave: stay.leave };
  stay.leave();
  if (gone?.aborted) return { kind: 'left' };
  throw whole instanceof Error ? whole : new ApiUnavailable('ReadFile');
}

/** A reader who took nothing, or far too long, was let go (pdf-answer.ts). */
export function countLetGo(): void {
  counts.let_go++;
  letGoAt = performance.now();
}
/** Between two who are let go: whoever waits comes in meanwhile, and the others may stay. */
const TURN_MS = 1_000;
let letGoAt = -Infinity;
/** When the next one may be, by performance.now(). */
export const nextLetGo = () => letGoAt + TURN_MS;

const LINE_MS = 60_000;
let line: NodeJS.Timeout | undefined;
/** One line a minute, while files are read. */
function sayLater(): void {
  line ??= setTimeout(() => {
    line = undefined;
    const { bytes, copies, readers, waiting } = room.held();
    log('info', 'files read', { ...counts, held_bytes: bytes, copies, readers, waiting });
    for (const name of Object.keys(counts) as (keyof typeof counts)[]) counts[name] = 0;
    if (readers + waiting > 0) sayLater();
  }, LINE_MS).unref();
}

/** For tests and measurement. */
export const sharedFiles = {
  held: () => room.held(),
  forget: () => {
    room.empty();
    letGoAt = -Infinity;
  },
  fill: () => ({ end: room.fill() }),
};
