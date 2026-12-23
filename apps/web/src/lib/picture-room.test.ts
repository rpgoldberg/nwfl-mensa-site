import { afterEach, describe, expect, it, vi } from 'vitest';
import { PICTURE_LIMITS, PictureRoom, type RoomLimits } from './picture-room';

const LIMITS: RoomLimits = { reads: 5, visitorReads: 3, personReads: 2, bytes: 100, visitorBytes: 80, personBytes: 60, waiting: 6, visitorWaiting: 4, personWaiting: 3 };
const soon = () => performance.now() + 5_000;
const room = (over: Partial<RoomLimits> = {}) => new PictureRoom({ ...LIMITS, ...over });
/** Whether a wait is over by now. */
const settled = async (promise: Promise<unknown>) => Promise.race([promise.then(() => true), new Promise((resolve) => setImmediate(resolve, false))]);

afterEach(() => vi.useRealTimers());

describe('the places for picture reads', () => {
  it('gives one person a few, and passes over them for the next', async () => {
    const r = room();
    const mine = [await r.enter('a', { until: soon() }), await r.enter('a', { until: soon() })];
    const third = r.enter('a', { until: soon() });
    expect(await settled(third)).toBe(false);
    expect(await r.enter('b', { until: soon() })).toBeDefined();
    expect(await r.enter(undefined, { until: soon() })).toBeDefined();
    mine[0]!.leave();
    mine[0]!.leave();
    expect(await third).toBeDefined();
    expect(r.held).toMatchObject({ reads: 4 });
  });

  it('never lets visitors keep a signed-in reader out', async () => {
    const r = room();
    for (let i = 0; i < 3; i += 1) expect(await r.enter(undefined, { until: soon() })).toBeDefined();
    const visitor = r.enter(undefined, { until: soon() });
    expect(await settled(visitor)).toBe(false);
    expect(await r.enter('a', { until: soon() })).toBeDefined();
    expect(await settled(visitor)).toBe(false);
  });

  it('gives no place after the time is over, to one who left, or past the length of the line', async () => {
    const r = room({ reads: 1, visitorReads: 1 });
    const first = await r.enter('a', { until: soon() });
    expect(await r.enter('b', { until: performance.now() + 20 })).toBeUndefined();
    const away = new AbortController();
    const left = r.enter('b', { until: soon(), signal: away.signal });
    away.abort();
    expect(await left).toBeUndefined();
    expect(await r.enter('b', { until: soon(), signal: AbortSignal.abort() })).toBeUndefined();
    const mine = [1, 2, 3].map(() => r.enter('b', { until: soon() }));
    expect(await r.enter('b', { until: soon() })).toBeUndefined();
    const others = [undefined, undefined, 'c'].map((who) => r.enter(who, { until: soon() }));
    expect(await r.enter('d', { until: soon() })).toBeUndefined();
    first!.leave();
    (await mine[0])!.leave();
    expect(await mine[1]).toBeDefined();
    expect(await settled(others[0]!)).toBe(false);
  });
});

describe('the line', () => {
  it('keeps places for members: visitors alone never fill it', async () => {
    const r = room({ reads: 1, visitorReads: 1 });
    const first = await r.enter(undefined, { until: soon() });
    const visitors = Array.from({ length: 10 }, () => r.enter(undefined, { until: soon() }));
    expect((await Promise.all(visitors.map(settled))).filter((over) => !over)).toHaveLength(4);
    const members = ['a', 'b'].map((who) => r.enter(who, { until: soon() }));
    expect(await Promise.all(members.map(settled))).toEqual([false, false]);
    expect(await settled(r.enter('c', { until: soon() }))).toBe(true);
    first!.leave();
    (await visitors[0])!.leave();
  });

  it('has a quarter of its places for members alone', () => {
    expect([PICTURE_LIMITS.waiting, PICTURE_LIMITS.visitorWaiting]).toEqual([200, 150]);
  });
});

describe('the memory for picture copies', () => {
  it('is never more than the limit, for all, for visitors and for one person, and comes back once', async () => {
    const r = room({ personReads: 5 });
    const [a, b, c] = [await r.enter('a', { until: soon() }), await r.enter('a', { until: soon() }), await r.enter(undefined, { until: soon() })];
    const kept = a!.hold(50);
    expect(kept).toBeDefined();
    expect(b!.hold(11)).toBeUndefined();
    expect(c!.hold(51)).toBeUndefined();
    const visitor = c!.hold(50);
    expect(r.held.bytes).toBe(100);
    kept!();
    kept!();
    expect(r.held.bytes).toBe(50);
    expect((await r.enter(undefined, { until: soon() }))!.hold(31)).toBeUndefined();
    visitor!();
    expect(r.held.bytes).toBe(0);
  });

  it('outlives the place: the copy is in memory until its reader has it', async () => {
    const r = room();
    const place = await r.enter('a', { until: soon() });
    const back = place!.hold(40)!;
    place!.leave();
    expect(r.held).toEqual({ reads: 0, bytes: 40 });
    back();
  });

  it('is waited for in turn, and nobody small overtakes the first who waits for it', async () => {
    const r = room();
    const kept = (await r.enter('a', { until: soon() }))!.hold(60)!;
    const waiting = r.enter('b', { until: soon(), bytes: 50 });
    expect(await settled(waiting)).toBe(false);
    const small = await r.enter('c', { until: soon() });
    expect(small!.hold(10)).toBeUndefined();
    kept();
    const place = await waiting;
    expect(place!.held).toBeDefined();
    expect(r.held.bytes).toBe(50);
    expect(small!.hold(10)).toBeDefined();
  });

  it('says at once that a copy larger than the whole share never fits', async () => {
    expect(await room().enter('a', { until: soon(), bytes: 61 })).toBeUndefined();
  });
});
