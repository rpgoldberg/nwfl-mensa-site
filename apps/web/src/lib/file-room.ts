// The memory that files being read may take, and who may take how much of it.
//
// A copy is in memory once for all its readers (shared-files.ts) and counts at its size. A reader counts
// what their connection can hold of it (CONNECTION: what the system takes for a reader who has stopped
// reading), until it closes. A reader comes in for both at once, their place and the copy if it is not there
// yet: whoever waits holds nothing, so nobody waits for somebody who waits.
//
// - Each person signed in, and each address of those who are not, has a share: of places, and of copies that are in
//   memory because they came. Past it they wait in a line of their own; nobody else waits behind them.
// - Signed-out readers together have a part of the whole, for their places and the copies they brought, and signed-in readers
//   are let in before them. (Large files come from the API in a row for each kind: shared-files.ts.)
// - A part is kept for small files, one for signed-in readers and one for the others.
// - A reader is told whether somebody waits whom their leaving would help (waitedOn): until then they may take their time.
// - A copy nobody reads any more rests for a moment (REST_MS), as the usual next step is the same file again:
//   the viewer, then Download. It goes at once when its memory is wanted.
import { TOLD_MS } from '../../server/answer.mjs';

const MIB = 1024 * 1024;

export const ROOM = {
  all: 90 * MIB,
  signedOut: 52 * MIB,
  person: 20 * MIB,
  address: 24 * MIB,
  /** The copies one person or one address may have brought: two of the largest files, or one proof. */
  brought: 20 * MIB,
  /** Files up to `size` have `each` of their own, twice. */
  small: { size: MIB, each: 4 * MIB },
  /** The most of a file one connection holds: Linux's send buffer and node's own. */
  connection: 4 * MIB + 128 * 1024,
  /** Readers waiting at once: for one person, for one address, and in all, signed-in readers and the others apart. */
  line: { person: 8, address: 20, all: 200 },
};
export const REST_MS = 15_000;
export { TOLD_MS };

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
  /** Whose coming brought it: the reader who came when nobody read it. */
  by: Asker;
  /** How many readers of theirs it has. It is on their account while there are any, and in the visitors' part, if they are one, while it is read at all. */
  theirs: number;
  rest?: NodeJS.Timeout | undefined;
}
/** What may keep somebody out: their own share, the part of all visitors, or that all is taken. */
type Short = 'own' | 'visitors' | 'all';
interface Wanted {
  asker: Asker;
  key: string;
  size: number;
  since: number;
}
interface Waiter extends Wanted {
  /** Comes in if there is room now. */
  tryNow(): boolean;
}

/** Adds to somebody's count; nothing is kept of whoever has none. */
function add(counts: Map<string, number>, who: string, bytes: number): void {
  const sum = (counts.get(who) ?? 0) + bytes;
  if (sum > 0) counts.set(who, sum);
  else counts.delete(who);
}

export class FileRoom<C extends Kept> {
  #used = 0;
  #signedOut = 0;
  /** What small files take, for signed-in readers and for the others. */
  readonly #small = { true: 0, false: 0 };
  readonly #entries = new Map<string, Entry<C>>();
  readonly #held = new Map<string, number>();
  readonly #brought = new Map<string, number>();
  readonly #line: Waiter[] = [];
  readonly #told = new Set<Wanted>();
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
    if (this.#short(asker, key, size).length === 0) return Promise.resolve(this.#come(asker, key, size, make, false));
    const wanted = { asker, key, size, since: performance.now() };
    const most = this.room.line;
    if (ms <= 0 || this.#line.filter((w) => w.asker.signedIn === asker.signedIn).length >= most.all || (!asker.shareless && this.#line.filter((w) => w.asker.who === asker.who).length >= (asker.signedIn ? most.person : most.address))) return Promise.resolve(this.#tell(wanted));
    return new Promise((resolve) => {
      const end = (stay: Stay<C> | undefined) => {
        clearTimeout(timer);
        gone?.removeEventListener('abort', leave);
        this.#line.splice(this.#line.indexOf(waiter), 1);
        resolve(stay);
      };
      const waiter: Waiter = {
        ...wanted,
        tryNow: () => {
          if (this.#short(asker, key, size).length > 0) return false;
          end(this.#come(asker, key, size, make, true));
          return true;
        },
      };
      const leave = () => end(undefined);
      const timer = setTimeout(() => end(this.#tell(wanted)), ms);
      gone?.addEventListener('abort', leave);
      this.#line.push(waiter);
    });
  }

  /** Since when (performance.now()) somebody waits who could come in if readers like this one, of a file of `size` bytes, left; undefined when nobody does. */
  waitedOn({ who, signedIn }: Asker, size: number): number | undefined {
    const { small } = this.room;
    // What they leave in the part kept for small files of their kind stays kept for those.
    const inKept = size <= small.size && this.#small[`${signedIn}`] <= small.each;
    const helped = [...this.#line, ...this.#told].filter((wanted) => {
      const { asker } = wanted;
      const short = this.#short(asker, wanted.key, wanted.size);
      if (short.includes('all') && inKept && !(wanted.size <= small.size && asker.signedIn === signedIn)) return false;
      if (short.includes('own')) return asker.who === who;
      if (short.includes('visitors')) return !signedIn;
      return short.length > 0;
    });
    return helped.length === 0 ? undefined : Math.min(...helped.map(({ since }) => since));
  }

  #tell(wanted: Wanted): undefined {
    if (this.#told.size >= this.room.line.all) return;
    this.#told.add(wanted);
    setTimeout(() => this.#told.delete(wanted), TOLD_MS).unref();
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

  /** What keeps them out now; nothing when there is room for them. */
  #short({ who, signedIn, shareless = false }: Asker, key: string, size: number): Short[] {
    const { all, signedOut, person, address, small } = this.room;
    const place = this.#counted(size);
    const isSmall = size <= small.size;
    const entry = this.#entries.get(key);
    const brings = entry !== undefined && entry.readers > 0 ? 0 : size;
    const own = !shareless && ((this.#held.get(who) ?? 0) + place > (signedIn ? person : address) || (brings > 0 && (this.#brought.get(who) ?? 0) + brings > this.room.brought));
    const visitors = !signedIn && this.#signedOut + place + brings > signedOut + (isSmall ? small.each : 0);
    // What is kept for small files and not used by them is nobody else's.
    const kept = (of: boolean) => (isSmall && of === signedIn ? 0 : Math.max(0, small.each - this.#small[`${of}`]));
    const need = place + (entry === undefined ? size : 0);
    const free = all - this.#used - kept(true) - kept(false);
    const taken = need > free + this.#resting(key).reduce((sum, e) => sum + e.size, 0);
    return [...(own ? ['own' as const] : []), ...(visitors ? ['visitors' as const] : []), ...(taken ? ['all' as const] : [])];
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
      entry = { key, size, copy: make(), readers: 0, small: isSmall ? signedIn : undefined, by: asker, theirs: 0 };
      this.#entries.set(key, entry);
      this.#copies++;
      this.#used += size;
      if (isSmall) this.#small[`${signedIn}`] += size;
    }
    const mine = entry;
    clearTimeout(mine.rest);
    if (mine.readers === 0) this.#bring(mine, asker);
    // Once they have left it, whoever it was, it stays off their account.
    const isTheirs = mine.by.who === who && (mine.readers === 0 || mine.theirs > 0);
    if (isTheirs) mine.theirs++;
    mine.readers++;
    this.#readers++;
    this.#used += place;
    if (!signedIn) this.#signedOut += place;
    if (isSmall) this.#small[`${signedIn}`] += place;
    add(this.#held, who, place);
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
        add(this.#held, who, -place);
        if (isTheirs && --mine.theirs === 0) add(this.#brought, who, -size);
        if (--mine.readers === 0) {
          if (!mine.by.signedIn) this.#signedOut -= size;
          if (mine.copy.whole && this.#entries.get(key) === mine) mine.rest = setTimeout(() => this.#gone(mine), REST_MS).unref();
          else this.#gone(mine);
        }
        this.#next();
      },
    };
  }

  #bring(entry: Entry<C>, by: Asker): void {
    entry.by = by;
    add(this.#brought, by.who, entry.size);
    if (!by.signedIn) this.#signedOut += entry.size;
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
