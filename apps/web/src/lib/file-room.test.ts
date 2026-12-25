// Who may take how much of the memory that files being read may take, and who waits for whom.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROOF_MAX_BYTES } from './api/editor';
import { type Asker, FileRoom, REST_MS, ROOM, type Stay, TOLD_MS } from './file-room';

const MIB = 1024 * 1024;
const LARGE = 9.5 * MIB;
const SMALL = Math.floor(0.95 * MIB);
class Copy {
  whole = true;
  dropped = 0;
  drop() {
    this.dropped++;
  }
}
const person = (n: number | string): Asker => ({ who: `person ${n}`, signedIn: true });
const address = (n: number | string): Asker => ({ who: `address ${n}`, signedIn: false });
const make = () => new Copy();
let room: FileRoom<Copy>;
const now = (asker: Asker, key: string, size: number) => room.enter(asker, key, size, make, 0);
const later = (asker: Asker, key: string, size: number, gone?: AbortSignal) => {
  const seen: { stay?: Stay<Copy> | undefined; over: boolean } = { over: false };
  void room.enter(asker, key, size, make, 45_000, gone).then((stay) => Object.assign(seen, { stay, over: true }));
  return seen;
};
const tick = () => vi.advanceTimersByTimeAsync(0);
/** Everybody of `who` who gets in at once. */
async function crowd(who: Asker[], key: (n: number) => string, size: number): Promise<Stay<Copy>[]> {
  const stays = await Promise.all(who.map((asker, n) => now(asker, key(n), size)));
  return stays.filter((stay): stay is Stay<Copy> => stay !== undefined);
}
const many = (count: number, of: (n: number) => Asker) => Array.from({ length: count }, (_, n) => of(n));

beforeEach(() => {
  vi.useFakeTimers();
  room = new FileRoom<Copy>();
});
afterEach(() => void vi.useRealTimers());

describe('the memory', () => {
  it('counts a copy once, and each reader at what their connection can hold', async () => {
    await now(person(1), 'a', LARGE);
    expect(room.held().bytes).toBe(LARGE + ROOM.connection);
    await now(person(2), 'a', LARGE);
    expect(room.held()).toEqual({ bytes: LARGE + 2 * ROOM.connection, copies: 1, readers: 2, waiting: 0 });
  });

  it('has room for many people at once on both copies of the largest issue there is', async () => {
    const people = [...many(8, person), ...many(7, address)];
    expect(await crowd(people, (n) => (n < 8 ? 'members' : 'public'), LARGE)).toHaveLength(15);
  });

  it('never holds more than all, whoever comes', async () => {
    for (let n = 0; n < 200; n++) await now(n % 2 ? person(n) : address(n), `f${n % 7}`, n % 3 ? LARGE : SMALL);
    expect(room.held().bytes).toBeLessThanOrEqual(ROOM.all);
    expect(room.held().bytes).toBeGreaterThan(ROOM.all - LARGE - ROOM.connection);
  });

  it('comes back whole, once, however often somebody leaves', async () => {
    const stays = await crowd([...many(5, person), ...many(5, address)], (n) => `f${n % 2}`, SMALL);
    for (const stay of [...stays, ...stays]) stay.leave();
    await vi.advanceTimersByTimeAsync(REST_MS);
    expect(room.held()).toEqual({ bytes: 0, copies: 0, readers: 0, waiting: 0 });
    // All of it is there again: for signed-in readers and for the others.
    expect((await crowd(many(40, address), () => 'a', LARGE)).length).toBe(10);
    expect((await crowd(many(40, person), () => 'a', LARGE)).length).toBeGreaterThan(5);
  });
});

describe('a share each', () => {
  it('lets one person, and one address, take a few large files, and everybody else as before', async () => {
    expect(await crowd(many(24, () => person('one')), () => 'a', LARGE)).toHaveLength(4);
    expect(await crowd(many(48, () => address('one')), () => 'b', LARGE)).toHaveLength(5);
    expect(await now(person('two'), 'a', LARGE)).toBeDefined();
    expect(await now(address('two'), 'b', LARGE)).toBeDefined();
  });

  it.each([
    ['person', person],
    ['address', address],
  ])('lets one %s bring a few large files into memory at once, and read more of what is there already', async (_kind, of) => {
    const one = of('one');
    const stays = await crowd(many(5, () => one), (n) => `file ${n}`, LARGE);
    expect(stays).toHaveLength(2);
    await now(of('two'), 'shared', LARGE);
    expect(await now(one, 'shared', LARGE)).toBeDefined();
    expect(await now(of('three'), 'shared', LARGE)).toBeDefined();
    // One of theirs is done: there is room for the next.
    stays[0]!.leave();
    expect(await now(one, 'file 9', LARGE)).toBeDefined();
  });

  it('no longer counts a file they brought once they have left it, though others read on', async () => {
    const one = address('one');
    for (const key of ['a', 'b']) {
      const mine = (await now(one, key, LARGE)) as Stay<Copy>;
      expect(await now(address(`other ${key}`), key, LARGE)).toBeDefined();
      mine.leave();
    }
    expect(await now(one, 'c', LARGE)).toBeDefined();
  });

  it('goes on counting it while they read it at all, and the visitors part as long as anybody does', async () => {
    const one = address('one');
    for (const key of ['a', 'b']) {
      const first = (await now(one, key, LARGE)) as Stay<Copy>;
      expect(await now(one, key, LARGE)).toBeDefined();
      first.leave();
    }
    expect(await now(one, 'c', LARGE)).toBeUndefined();
    // Two copies and their two readers, and one more of each, is all that fits the visitors' part.
    expect(await now(address('two'), 'c', LARGE)).toBeDefined();
    expect(await now(address('three'), 'd', LARGE)).toBeUndefined();
  });

  it('takes the biggest file there is, a proof', async () => {
    expect(await now(person(1), 'proof', PROOF_MAX_BYTES)).toBeDefined();
  });

  it('has them wait in a line of their own: nobody else waits behind it', async () => {
    await crowd(many(4, () => person('one')), () => 'a', LARGE);
    const waiting = later(person('one'), 'a', LARGE);
    await tick();
    expect(room.held().waiting).toBe(1);
    expect(await now(person('two'), 'a', LARGE)).toBeDefined();
    expect(waiting.over).toBe(false);
  });

  it('lets people at one address read a large issue, in turns if they are many', async () => {
    const all = many(10, () => address('room')).map((asker) => later(asker, 'a', LARGE));
    await tick();
    const first = all.filter((one) => one.stay);
    expect(first).toHaveLength(5);
    for (const one of first) one.stay?.leave();
    await tick();
    expect(all.filter((one) => one.stay)).toHaveLength(10);
  });

  it('has an end for one person and for one address: past it they are told at once, and nobody else is', async () => {
    await crowd(many(4, () => person('one')), () => 'a', LARGE);
    await crowd(many(5, () => address('one')), () => 'b', LARGE);
    const people = many(12, () => person('one')).map((asker) => later(asker, 'a', LARGE));
    const visitors = many(25, () => address('one')).map((asker) => later(asker, 'b', LARGE));
    await tick();
    expect(people.filter((one) => one.over)).toHaveLength(4);
    expect(visitors.filter((one) => one.over)).toHaveLength(5);
    expect(await now(person('two'), 'a', LARGE)).toBeDefined();
  });

  it('is not one for all visitors when nobody can be told from anybody', async () => {
    const unknown = { ...address('unnamed'), shareless: true };
    expect(await crowd(many(30, () => unknown), () => 'a', LARGE)).toHaveLength(10);
    const waiting = many(30, () => unknown).map((asker) => later(asker, 'a', LARGE));
    await tick();
    expect(waiting.filter((one) => one.over)).toHaveLength(0);
  });
});

describe('the parts', () => {
  it('leaves signed-in readers room for large files, however many visitors read', async () => {
    expect(await crowd(many(100, address), () => 'public', LARGE)).toHaveLength(10);
    expect((await crowd(many(10, person), () => 'members', LARGE)).length).toBeGreaterThanOrEqual(4);
  });

  it('leaves signed-in readers that room too when each visitor reads another large file', async () => {
    expect((await crowd(many(100, address), (n) => `public ${n}`, LARGE)).length).toBeGreaterThanOrEqual(3);
    expect((await crowd(many(10, person), () => 'members', LARGE)).length).toBeGreaterThanOrEqual(4);
  });

  it('counts a copy again as a visitor\'s, or not, by who comes to it after its rest', async () => {
    (await now(address(1), 'a', LARGE))?.leave();
    expect(await now(person(1), 'a', LARGE)).toBeDefined();
    // Not one of theirs any more: visitors have all of their part for others.
    expect(await crowd(many(100, address), (n) => `other ${n}`, LARGE)).toHaveLength(3);
  });

  it('keeps places for small files, for signed-in readers and for visitors apart', async () => {
    await crowd([...many(100, address), ...many(100, person)], (n) => (n < 100 ? 'public' : 'members'), LARGE);
    expect(await now(person('large'), 'members', LARGE)).toBeUndefined();
    const visitors = await crowd(many(20, (n) => address(`small ${n}`)), () => 'small public', SMALL);
    expect(visitors.length).toBeGreaterThanOrEqual(3);
    // Whatever visitors took of theirs, members have their own.
    expect((await crowd(many(20, (n) => person(`small ${n}`)), () => 'small members', SMALL)).length).toBeGreaterThanOrEqual(3);
  });

  it("never lets visitors' small files take the places kept for members' small files", async () => {
    await crowd(many(100, person), () => 'members', LARGE);
    expect((await crowd(many(60, address), (n) => `small ${n}`, SMALL)).length).toBeGreaterThanOrEqual(2);
    expect((await crowd(many(20, (n) => person(`small ${n}`)), () => 'small members', SMALL)).length).toBeGreaterThanOrEqual(3);
  });

  it('keeps nothing free for small files that they have taken already', async () => {
    await crowd(many(8, person), () => 'small', SMALL);
    const taken = room.held().bytes;
    const large = await crowd(many(100, (n) => person(`l${n}`)), () => 'large', LARGE);
    expect(taken + LARGE + large.length * ROOM.connection).toBeGreaterThan(ROOM.all - ROOM.small.each - ROOM.connection);
  });
});

describe('whom a reader keeps waiting', () => {
  const since = (asker: Asker, size = LARGE) => room.waitedOn(asker, size);

  it('is nobody while everybody has a place', async () => {
    await now(person(1), 'a', LARGE);
    expect(since(person(1))).toBeUndefined();
  });

  it('is somebody past their own share for their own readers only', async () => {
    expect(await crowd(many(Math.floor(ROOM.address / ROOM.connection), () => address(1)), () => 'a', LARGE)).toHaveLength(5);
    vi.advanceTimersByTime(1_000);
    const from = performance.now();
    later(address(1), 'a', LARGE);
    expect(since(address(1))).toBe(from);
    for (const other of [address(2), person(1)]) expect(since(other)).toBeUndefined();
  });

  it('is a visitor when visitors have all of their part, for visitors only', async () => {
    await crowd(many(100, address), () => 'a', LARGE);
    later(address('late'), 'a', LARGE);
    expect(since(address(1))).toBeDefined();
    expect(since(person(1))).toBeUndefined();
  });

  it('is everybody when all is taken, from the first who came', async () => {
    room.fill();
    const from = performance.now();
    later(person('first'), 'a', LARGE);
    vi.advanceTimersByTime(2_000);
    later(address('second'), 'a', LARGE);
    for (const asker of [person(1), address(1)]) expect(since(asker)).toBe(from);
  });

  it('is nobody for a reader of a small file, in the part kept for such files, when a large one is waited for', async () => {
    await crowd([...many(100, address), ...many(100, person)], (n) => (n < 100 ? 'public' : 'members'), LARGE);
    await now(address('small'), 'small public', SMALL);
    await now(person('small'), 'small members', SMALL);
    later(person('late'), 'members', LARGE);
    expect(since(person(1))).toBeDefined();
    for (const asker of [address('small'), person('small')]) expect(since(asker, SMALL)).toBeUndefined();
  });

  it('is whoever waits for a small file of their kind, for a reader of one in that part', async () => {
    // One large reader and the two parts for small files are all there is.
    room = new FileRoom<Copy>({ ...ROOM, all: LARGE + ROOM.connection + 2 * ROOM.small.each });
    for (const [asker, key, size] of [[person('large'), 'large', LARGE], [address(1), 'public', SMALL], [address(2), 'public', SMALL], [address(3), 'public', SMALL], [person('small'), 'members', SMALL]] as const) expect(await now(asker, key, size)).toBeDefined();
    later(address('late'), 'public', SMALL);
    expect(since(address(1), SMALL)).toBeDefined();
    expect(since(person('small'), SMALL)).toBeUndefined();
  });

  it('is whoever waits for a large file too, once small ones have more than their part', async () => {
    await crowd(many(8, person), () => 'small', SMALL);
    await crowd(many(100, (n) => person(`l${n}`)), () => 'large', LARGE);
    later(person('late'), 'large', LARGE);
    expect(since(person(1), SMALL)).toBeDefined();
  });

  it('is somebody told to come again too, for as long as they were told to wait', async () => {
    const end = room.fill();
    await now(person('told'), 'a', LARGE);
    expect(since(address(1))).toBeDefined();
    await vi.advanceTimersByTimeAsync(TOLD_MS);
    expect(since(address(1))).toBeUndefined();
    await now(person('told again'), 'a', LARGE);
    // There is room for them by now.
    end();
    expect(since(address(1))).toBeUndefined();
  });
});

describe('waiting', () => {
  it('lets signed-in readers in first, and each kind in the order they came', async () => {
    const end = room.fill();
    const order: string[] = [];
    for (const asker of [address(1), person(1), address(2), person(2)]) void room.enter(asker, 'a', LARGE, make, 45_000).then(() => order.push(asker.who));
    await tick();
    expect(room.held().waiting).toBe(4);
    end();
    await tick();
    expect(order).toEqual(['person 1', 'person 2', 'address 1', 'address 2']);
  });

  it('is over after the time given, with no place and nothing held', async () => {
    const end = room.fill();
    const one = later(person(1), 'a', LARGE);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(one.over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(one).toEqual({ over: true, stay: undefined });
    end();
    expect(room.held()).toEqual({ bytes: 0, copies: 0, readers: 0, waiting: 0 });
  });

  it('is over at once for a reader who leaves, or had left before', async () => {
    const end = room.fill();
    const gone = new AbortController();
    const one = later(person(1), 'a', LARGE, gone.signal);
    await tick();
    gone.abort();
    await tick();
    expect(one).toEqual({ over: true, stay: undefined });
    end();
    expect(await room.enter(person(1), 'a', LARGE, make, 45_000, gone.signal)).toBeUndefined();
    expect(room.held()).toEqual({ bytes: 0, copies: 0, readers: 0, waiting: 0 });
  });

  it('holds nothing: people waiting for different files never keep each other out', async () => {
    const end = room.fill();
    const all = Array.from({ length: 12 }, (_, n) => later(person(n), `file ${n}`, LARGE));
    await tick();
    end();
    for (let round = 0; round < 12; round++) {
      await tick();
      const reading = all.filter((one) => one.stay);
      expect(reading.length + all.filter((one) => one.over && !one.stay).length).toBeGreaterThan(0);
      for (const one of reading) {
        one.stay?.leave();
        one.stay = undefined;
      }
    }
    expect(all.every((one) => one.over)).toBe(true);
    expect(vi.getTimerCount()).toBeLessThanOrEqual(12);
  });

  it('is in a line for each kind: a full line of visitors turns no member away', async () => {
    const end = room.fill();
    const visitors = many(220, (n) => address(n % 11)).map((asker) => later(asker, 'a', LARGE));
    await tick();
    expect(visitors.filter((one) => one.over)).toHaveLength(20);
    const member = later(person('late'), 'a', LARGE);
    await tick();
    expect(member.over).toBe(false);
    end();
    await tick();
    expect(member.stay).toBeDefined();
  });

  it('has an end for each kind', async () => {
    room.fill();
    const all = many(201, person).map((asker) => later(asker, 'a', LARGE));
    await tick();
    expect(all.filter((one) => one.over)).toHaveLength(1);
  });
});

describe('a popular issue', () => {
  it('goes on being read by many while others wait for issues of their own', async () => {
    // Twelve visitors read one large issue after another; one visitor a second comes for the popular one and reads for two seconds.
    let over = false;
    for (let n = 0; n < 12; n++) {
      void (async () => {
        for (let i = 0; !over; i++) {
          const stay = await room.enter(address(`own ${n}`), `own ${n} ${i}`, LARGE, make, 45_000);
          if (stay) await new Promise((resolve) => setTimeout(resolve, 20_000));
          stay?.leave();
        }
      })();
    }
    let read = 0;
    for (let n = 0; n < 180; n++) {
      void room.enter(address(n), 'popular', LARGE, make, 45_000).then((stay) => {
        if (!stay) return;
        read++;
        setTimeout(stay.leave, 2_000);
      });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    over = true;
    await vi.advanceTimersByTimeAsync(50_000);
    expect(read).toBeGreaterThan(150);
  });
});

describe('a copy nobody reads any more', () => {
  it('rests for a moment, and is the same copy for whoever comes meanwhile', async () => {
    const first = (await now(person(1), 'a', LARGE)) as Stay<Copy>;
    first.leave();
    await vi.advanceTimersByTimeAsync(REST_MS - 1);
    const again = (await now(person(2), 'a', LARGE)) as Stay<Copy>;
    expect(again).toMatchObject({ copy: first.copy, first: false });
    await vi.advanceTimersByTimeAsync(10 * REST_MS);
    expect(first.copy.dropped).toBe(0);
    again.leave();
    await vi.advanceTimersByTimeAsync(REST_MS);
    expect(first.copy.dropped).toBe(1);
    expect(room.held().bytes).toBe(0);
  });

  it('goes at once when its memory is wanted, the oldest first, and only as many as it takes', async () => {
    const copies: Copy[] = [];
    for (let n = 0; n < 8; n++) {
      const stay = (await now(person(n), `f${n}`, LARGE)) as Stay<Copy>;
      copies.push(stay.copy);
      stay.leave();
    }
    expect(copies.map((copy) => copy.dropped)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(await now(person('next'), 'new', LARGE)).toBeDefined();
    expect(copies.map((copy) => copy.dropped)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('goes at once when it never was whole, and when it is not to be given out again', async () => {
    const part = (await now(person(1), 'a', LARGE)) as Stay<Copy>;
    part.copy.whole = false;
    part.leave();
    expect(part.copy.dropped).toBe(1);
    const old = (await now(person(1), 'b', LARGE)) as Stay<Copy>;
    room.discard(old.copy);
    expect((await now(person(2), 'b', LARGE))?.copy).not.toBe(old.copy);
    old.leave();
    expect(old.copy.dropped).toBe(1);
  });
});
