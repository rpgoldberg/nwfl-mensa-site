// Who may read a picture from the API now, and how much memory picture copies may take.
//
//   Places  the API runs 12 picture reads at once, 9 of them for visitors with no token, 4 for one person, and
//           refuses the rest. The site asks for one fewer of each total, and lets the others wait here, in turn.
//           Somebody who has their share is passed over, so nobody waits behind them, and a signed-in reader
//           never waits behind visitors. A place is held only while the copy crosses from the API.
//   Memory  a copy is taken whole before it goes on, and counts from before its first byte until its reader has
//           it. Its size is known only once the API has said it: when there is no room then, the reader waits for
//           a place and that much memory together, and the API is asked again. While somebody waits for memory,
//           nobody behind them takes it.
//
// A wait ends by itself: with a place, when the time is over, or when the reader has left.

const MIB = 1024 * 1024;

export interface RoomLimits {
  /** Reads at once: in all, for visitors with no token, for one signed-in person. */
  reads: number;
  visitorReads: number;
  personReads: number;
  /** Bytes of copies held at once, likewise. One copy is at most 4 MiB. */
  bytes: number;
  visitorBytes: number;
  personBytes: number;
  /** Readers waiting: in all, visitors with no token, and for one person. */
  waiting: number;
  visitorWaiting: number;
  personWaiting: number;
}

export const PICTURE_LIMITS: RoomLimits = { reads: 11, visitorReads: 8, personReads: 4, bytes: 12 * MIB, visitorBytes: 9 * MIB, personBytes: 6 * MIB, waiting: 200, visitorWaiting: 150, personWaiting: 30 };

/** A signed-in person, whose token goes with the read; undefined is a visitor. */
export type Who = string | undefined;
type GiveBack = () => void;

export interface Place {
  /** The memory asked for with the place, if any was. */
  held: GiveBack | undefined;
  /** So much memory now, given back with the function answered; or undefined when there is none. */
  hold(bytes: number): GiveBack | undefined;
  leave(): void;
}

interface Waiter {
  who: Who;
  bytes: number;
  enter: () => void;
}

/** A count for each person, forgotten at 0. */
class Counts {
  readonly #of = new Map<string, number>();
  of(who: string): number {
    return this.#of.get(who) ?? 0;
  }
  add(who: string, n: number): void {
    const now = this.of(who) + n;
    if (now === 0) this.#of.delete(who);
    else this.#of.set(who, now);
  }
}

/** `run` once, however often it is called. */
function once(run: () => void): GiveBack {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    run();
  };
}

export class PictureRoom {
  #reads = 0;
  #visitorReads = 0;
  #bytes = 0;
  #visitorBytes = 0;
  readonly #personReads = new Counts();
  readonly #personBytes = new Counts();
  readonly #line: Waiter[] = [];

  constructor(private readonly limits: RoomLimits) {}

  /** What is held now. */
  get held(): { reads: number; bytes: number } {
    return { reads: this.#reads, bytes: this.#bytes };
  }

  /** A place, and `bytes` of memory with it; now, or in turn. Undefined: not by `until` (performance.now()), the line is full, or the reader left. */
  enter(who: Who, { until, bytes = 0, signal }: { until: number; bytes?: number; signal?: AbortSignal | undefined }): Promise<Place | undefined> {
    const { limits } = this;
    if (signal?.aborted === true || bytes > (who === undefined ? limits.visitorBytes : limits.personBytes)) return Promise.resolve(undefined);
    if (this.#hasPlace(who) && (bytes === 0 || this.#hasRoom(who, bytes))) return Promise.resolve(this.#take(who, bytes));
    // Places in the line are kept for members: a crowd of visitors never fills it.
    const alike = this.#line.filter((w) => w.who === who).length;
    if (this.#line.length >= limits.waiting || alike >= (who === undefined ? limits.visitorWaiting : limits.personWaiting)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const over = () => {
        this.#line.splice(this.#line.indexOf(waiter), 1);
        end(undefined);
        // What was kept for this one is free for the next.
        this.#next();
      };
      const end = (place: Place | undefined) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', over);
        resolve(place);
      };
      const waiter: Waiter = { who, bytes, enter: () => end(this.#take(who, bytes)) };
      const timer = setTimeout(over, Math.max(0, until - performance.now()));
      signal?.addEventListener('abort', over, { once: true });
      this.#line.push(waiter);
    });
  }

  #hasPlace(who: Who): boolean {
    const { reads, visitorReads, personReads } = this.limits;
    return this.#reads < reads && (who === undefined ? this.#visitorReads < visitorReads : this.#personReads.of(who) < personReads);
  }

  /** Whether so many more bytes fit, for them and in all, leaving alone what `before` them in the line wait for. */
  #hasRoom(who: Who, bytes: number, before: readonly Waiter[] = this.#line): boolean {
    const { limits } = this;
    const theirs = who === undefined ? this.#visitorBytes + bytes <= limits.visitorBytes : this.#personBytes.of(who) + bytes <= limits.personBytes;
    // Of those before, only one whom the total holds up: one past their own share would keep everybody waiting.
    const kept = before.find((w) => w.bytes > 0 && this.#withinShare(w))?.bytes ?? 0;
    return theirs && this.#bytes + kept + bytes <= limits.bytes;
  }

  #withinShare({ who, bytes }: Waiter): boolean {
    return who === undefined ? this.#visitorBytes + bytes <= this.limits.visitorBytes : this.#personBytes.of(who) + bytes <= this.limits.personBytes;
  }

  #take(who: Who, bytes: number): Place {
    this.#count(who, 1);
    return {
      held: bytes === 0 ? undefined : this.#hold(who, bytes),
      hold: (more) => (this.#hasRoom(who, more) ? this.#hold(who, more) : undefined),
      leave: once(() => {
        this.#count(who, -1);
        this.#next();
      }),
    };
  }

  #count(who: Who, n: number): void {
    this.#reads += n;
    if (who === undefined) this.#visitorReads += n;
    else this.#personReads.add(who, n);
  }

  #hold(who: Who, bytes: number): GiveBack {
    const count = (n: number) => {
      this.#bytes += n;
      if (who === undefined) this.#visitorBytes += n;
      else this.#personBytes.add(who, n);
    };
    count(bytes);
    return once(() => {
      count(-bytes);
      this.#next();
    });
  }

  /** Everybody in the line who may go now, in turn. */
  #next(): void {
    for (let at = 0; at < this.#line.length; ) {
      const waiter = this.#line[at] as Waiter;
      if (this.#hasPlace(waiter.who) && (waiter.bytes === 0 || this.#hasRoom(waiter.who, waiter.bytes, this.#line.slice(0, at)))) {
        this.#line.splice(at, 1);
        waiter.enter();
      } else at += 1;
    }
  }
}

/** The process's own. */
export const pictureRoom = new PictureRoom(PICTURE_LIMITS);
