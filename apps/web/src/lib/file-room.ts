// The memory that files being read may take, and who may take how much of it.
//
// A copy is in memory once for all its readers (shared-files.ts) and counts at its size. A reader counts
// what their connection can hold of it (CONNECTION: what the system takes for a reader who has stopped
// reading), until it closes. A reader comes in for both at once, their place and the copy if it is not there
// yet: whoever waits holds nothing, so nobody waits for somebody who waits.
//
// - Each person signed in, and each address of those who are not, has a share. Past it they wait in a line
//   of their own; nobody else waits behind them.
// - Signed-out readers together have a part of the whole, and signed-in readers never wait behind them.
// - A part is kept for small files, one for signed-in readers and one for the others.
// - A copy nobody reads any more rests for a moment (REST_MS), as the usual next step is the same file again:
//   the viewer, then Download. It goes at once when its memory is wanted.
const MIB = 1024 * 1024;

export const ROOM = {
  all: 90 * MIB,
  signedOut: 45 * MIB,
  person: 20 * MIB,
  address: 24 * MIB,
  /** Files up to `size` have `each` of their own, twice. */
  small: { size: MIB, each: 4 * MIB },
  /** The most of a file one connection holds: Linux's send buffer and node's own. */
  connection: 4 * MIB + 128 * 1024,
  /** Readers waiting at once, for one person or one address, and in all. */
  line: { person: 8, address: 20, all: 200 },
};
export const REST_MS = 15_000;

export interface Asker {
  /** The person or the address the reader is counted against. */
  who: string;
  signedIn: boolean;
  /** Has no share, only the part of all signed-out readers: nobody can be told from anybody (files.ts askerOf). */
  shareless?: boolean;
}
interface Kept {
  /** Lets go of its memory, and of its loading if that still goes on. */
  drop(): void;
  /** Whether it is whole: only then does it rest. */
  readonly whole: boolean;
}
export interface Stay<C> {
  copy: C;
  /** This reader's coming made the copy. */
  first: boolean;
  /** They waited for a place. */
  waited: boolean;
  leave(): void;
}

interface Entry<C> {
  key: string;
  size: number;
  copy: C;
  readers: number;
  small: Asker['signedIn'] | undefined;
  rest?: NodeJS.Timeout | undefined;
}
interface Waiter {
  asker: Asker;
  /** Comes in if there is room now. */
  tryNow(): boolean;
}

export class FileRoom<C extends Kept> {
  #used = 0;
  #signedOut = 0;
  /** What small files take, for signed-in readers and for the others. */
  readonly #small = { true: 0, false: 0 };
  readonly #entries = new Map<string, Entry<C>>();
  readonly #held = new Map<string, number>();
  readonly #line: Waiter[] = [];
  #readers = 0;
  #copies = 0;

  constructor(private readonly room = ROOM) {}

  /** For tests and measurement. */
  held() {
    return { bytes: this.#used, copies: this.#copies, readers: this.#readers, waiting: this.#line.length };
  }

  /**
   * A place to read the copy `key` of `size` bytes, now or in turn; undefined when none came free within `ms`,
   * the line is full, or the reader left. `make` makes the copy when it is not there.
   */
  enter(asker: Asker, key: string, size: number, make: () => C, ms: number, gone?: AbortSignal): Promise<Stay<C> | undefined> {
    if (gone?.aborted) return Promise.resolve(undefined);
    if (this.#fits(asker, key, size)) return Promise.resolve(this.#come(asker, key, size, make, false));
    const most = this.room.line;
    if (ms <= 0 || this.#line.length >= most.all || (!asker.shareless && this.#line.filter((w) => w.asker.who === asker.who).length >= (asker.signedIn ? most.person : most.address))) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const end = (stay: Stay<C> | undefined) => {
        clearTimeout(timer);
        gone?.removeEventListener('abort', leave);
        this.#line.splice(this.#line.indexOf(waiter), 1);
        resolve(stay);
      };
      const waiter: Waiter = {
        asker,
        tryNow: () => {
          if (!this.#fits(asker, key, size)) return false;
          end(this.#come(asker, key, size, make, true));
          return true;
        },
      };
      const leave = () => end(undefined);
      const timer = setTimeout(leave, ms);
      gone?.addEventListener('abort', leave);
      this.#line.push(waiter);
    });
  }

  /** This copy is not to be given to anyone who comes from now on. */
  discard(copy: C): void {
    for (const [key, entry] of this.#entries) if (entry.copy === copy) this.#entries.delete(key);
  }

  /** For tests: nobody comes in until the function answered is called. */
  fill(): () => void {
    const bytes = this.room.all * 2;
    this.#used += bytes;
    return () => {
      this.#used -= bytes;
      this.#next();
    };
  }

  /** For tests: every resting copy goes. */
  empty(): void {
    for (const entry of [...this.#entries.values()]) if (entry.readers === 0) this.#gone(entry);
  }

  #counted(size: number): number {
    return Math.min(size, this.room.connection);
  }

  #resting(key: string): Entry<C>[] {
    return [...this.#entries.values()].filter((entry) => entry.readers === 0 && entry.key !== key);
  }

  #fits({ who, signedIn, shareless = false }: Asker, key: string, size: number): boolean {
    const { all, signedOut, person, address, small } = this.room;
    const place = this.#counted(size);
    const isSmall = size <= small.size;
    if (!shareless && (this.#held.get(who) ?? 0) + place > (signedIn ? person : address)) return false;
    if (!signedIn && this.#signedOut + place > signedOut + (isSmall ? small.each : 0)) return false;
    // What is kept for small files and not used by them is nobody else's.
    const kept = (of: boolean) => (isSmall && of === signedIn ? 0 : Math.max(0, small.each - this.#small[`${of}`]));
    const need = place + (this.#entries.has(key) ? 0 : size);
    const free = all - this.#used - kept(true) - kept(false);
    return need <= free + this.#resting(key).reduce((sum, entry) => sum + entry.size, 0);
  }

  #come(asker: Asker, key: string, size: number, make: () => C, waited: boolean): Stay<C> {
    const { who, signedIn } = asker;
    const isSmall = size <= this.room.small.size;
    const place = this.#counted(size);
    let entry = this.#entries.get(key);
    const first = entry === undefined;
    // The oldest of the resting copies go, as many as it takes.
    for (const old of this.#resting(key)) {
      if (this.#used + place + (first ? size : 0) + (isSmall ? 0 : 2 * this.room.small.each) <= this.room.all) break;
      this.#gone(old);
    }
    if (entry === undefined) {
      entry = { key, size, copy: make(), readers: 0, small: isSmall ? signedIn : undefined };
      this.#entries.set(key, entry);
      this.#copies++;
      this.#used += size;
      if (isSmall) this.#small[`${signedIn}`] += size;
    }
    const mine = entry;
    clearTimeout(mine.rest);
    mine.readers++;
    this.#readers++;
    this.#used += place;
    if (!signedIn) this.#signedOut += place;
    if (isSmall) this.#small[`${signedIn}`] += place;
    this.#held.set(who, (this.#held.get(who) ?? 0) + place);
    let left = false;
    return {
      copy: mine.copy,
      first,
      waited,
      leave: () => {
        if (left) return;
        left = true;
        this.#readers--;
        this.#used -= place;
        if (!signedIn) this.#signedOut -= place;
        if (isSmall) this.#small[`${signedIn}`] -= place;
        const held = (this.#held.get(who) as number) - place;
        if (held > 0) this.#held.set(who, held);
        else this.#held.delete(who);
        if (--mine.readers === 0) {
          if (mine.copy.whole && this.#entries.get(key) === mine) mine.rest = setTimeout(() => this.#gone(mine), REST_MS).unref();
          else this.#gone(mine);
        }
        this.#next();
      },
    };
  }

  #gone(entry: Entry<C>): void {
    clearTimeout(entry.rest);
    if (this.#entries.get(entry.key) === entry) this.#entries.delete(entry.key);
    this.#copies--;
    this.#used -= entry.size;
    if (entry.small !== undefined) this.#small[`${entry.small}`] -= entry.size;
    entry.copy.drop();
  }

  /** Lets in whoever there is room for now: signed-in readers first, each kind in the order they came. */
  #next(): void {
    for (const signedIn of [true, false]) for (const waiter of this.#line.filter((w) => w.asker.signedIn === signedIn)) waiter.tryNow();
  }
}
