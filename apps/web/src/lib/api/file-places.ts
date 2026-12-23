// The site's own places for calls to the API that carry a file (ReadFile, ReadProof). The API runs few of
// them at once and refuses the rest outright, so the site asks for no more than it will take: a further
// reader waits here a few seconds for a place, in turn, and past that is told to try again. Some places
// are never given to signed-out readers. A place is held only while the file crosses from the API.

export interface PlaceLimits {
  /** Calls at once, and how many of them for signed-out readers. */
  all: number;
  signedOut: number;
  /** Readers waiting at once, each kind (PlaceFor) apart, and for how long at most. */
  waiting: number;
  waitMs: number;
  /** A place is given back by then whatever happens: the call itself has ended (its own time limit). */
  holdMs: number;
}

/** One under the API's own caps (8 at once, 5 with no reader, the fifth for 'signed-in-public'): it may count a call a moment after it ended here. */
export const FILE_PLACES: PlaceLimits = { all: 7, signedOut: 4, waiting: 100, waitMs: 15_000, holdMs: 60_000 };

export type Leave = () => void;

/**
 * Who a call is for: a signed-in reader, with their token (true); a signed-out one (false); or 'signed-in-public', a
 * call for someone signed in that goes with no token: the look at the public copy (reader.ts), and any file for a
 * reader whose token is not sent or was refused. Those have one place more than signed-out readers do, so they
 * never wait behind them.
 */
export type PlaceFor = boolean | 'signed-in-public';

/**
 * A call let go partway is over at the API only once it has heard so: its place is given back a moment later. With
 * every place in use, that is under 30 such calls a second.
 */
export const LET_GO_MS = 250;
export const leaveSoon = (leave: Leave): void => void setTimeout(leave, LET_GO_MS).unref();

interface Waiter {
  who: PlaceFor;
  enter: (leave: Leave) => void;
}

export class FilePlaces {
  #held = 0;
  #heldNoToken = 0;
  readonly #queue: Waiter[] = [];

  constructor(private readonly limits: PlaceLimits) {}

  /** A place, now or in turn; undefined when none came free in time. Give it back with the function answered. */
  take(who: PlaceFor): Promise<Leave | undefined> {
    if (this.#free(who)) return Promise.resolve(this.#enter(who));
    if (this.#queue.filter((w) => w.who === who).length >= this.limits.waiting) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        who,
        enter: (leave) => {
          clearTimeout(timer);
          resolve(leave);
        },
      };
      const timer = setTimeout(() => {
        this.#queue.splice(this.#queue.indexOf(waiter), 1);
        resolve(undefined);
      }, this.limits.waitMs);
      this.#queue.push(waiter);
    });
  }

  #free(who: PlaceFor): boolean {
    return this.#held < this.limits.all && (who === true || this.#heldNoToken < this.limits.signedOut + (who === 'signed-in-public' ? 1 : 0));
  }

  #enter(who: PlaceFor): Leave {
    this.#held++;
    if (who !== true) this.#heldNoToken++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      clearTimeout(timer);
      this.#held--;
      if (who !== true) this.#heldNoToken--;
      // The first in line who may have it: a signed-in reader never waits behind signed-out ones.
      const next = this.#queue.findIndex((w) => this.#free(w.who));
      if (next === -1) return;
      const [waiter] = this.#queue.splice(next, 1) as [Waiter];
      waiter.enter(this.#enter(waiter.who));
    };
    const timer = setTimeout(leave, this.limits.holdMs);
    timer.unref();
    return leave;
  }
}

/** The process's own: ReadFile and ReadProof share the API's caps. */
export const filePlaces = new FilePlaces(FILE_PLACES);

/**
 * The places for asking which copy a reader is served (GetFileHead). It is a short call, but the pages use the same
 * calls of the API: so only a few at once, however many readers come together, and some of them never for signed-out
 * readers. The others wait in turn, which is short.
 */
export const HEAD_PLACES: PlaceLimits = { all: 6, signedOut: 4, waiting: 200, waitMs: 15_000, holdMs: 60_000 };
export const headPlaces = new FilePlaces(HEAD_PLACES);
