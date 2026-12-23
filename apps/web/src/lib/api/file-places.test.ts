import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_PLACES, FilePlaces, LET_GO_MS, type Leave, leaveSoon } from './file-places';

const LIMITS = { all: 3, signedOut: 2, waiting: 2, waitMs: 1000, holdMs: 5000 };

/** What a promise has answered so far: 'waiting' until it has. */
async function now(taking: Promise<Leave | undefined>): Promise<'waiting' | 'in' | 'refused'> {
  let answer: 'waiting' | 'in' | 'refused' = 'waiting';
  void taking.then((leave) => (answer = leave ? 'in' : 'refused'));
  await vi.advanceTimersByTimeAsync(0);
  return answer;
}

describe('FilePlaces', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stays under what the API runs at once: 8 calls, 5 of them with no reader', () => {
    expect(FILE_PLACES.all).toBeLessThan(8);
    expect(FILE_PLACES.signedOut).toBeLessThan(5);
  });

  it('gives the place of a call let go partway back a moment later, so such calls stay under 30 a second', async () => {
    expect((FILE_PLACES.all * 1000) / LET_GO_MS).toBeLessThan(30);
    const places = new FilePlaces({ ...LIMITS, all: 1, signedOut: 1 });
    leaveSoon((await places.take(false)) as Leave);
    const next = places.take(false);
    await vi.advanceTimersByTimeAsync(LET_GO_MS - 1);
    expect(await now(next)).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await now(next)).toBe('in');
  });

  it('keeps some places from signed-out readers', async () => {
    const places = new FilePlaces(LIMITS);
    expect(await now(places.take(false))).toBe('in');
    expect(await now(places.take(false))).toBe('in');
    expect(await now(places.take(false))).toBe('waiting');
    expect(await now(places.take(true))).toBe('in');
    expect(await now(places.take(true))).toBe('waiting');
  });

  it('keeps one more place with no token for the public copy a signed-in reader\'s page looks at, ahead of signed-out readers', async () => {
    const places = new FilePlaces({ ...LIMITS, all: 5 });
    const first = (await places.take(false)) as Leave;
    await places.take(false);
    const signedOut = places.take(false);
    const beside = (await places.take('signed-in-public')) as Leave;
    const next = places.take('signed-in-public');
    expect(await now(signedOut)).toBe('waiting');
    expect(await now(next)).toBe('waiting');
    beside();
    expect(await now(signedOut)).toBe('waiting');
    expect(await now(next)).toBe('in');
    first();
    expect(await now(signedOut)).toBe('waiting');
    ((await next) as Leave)();
    expect(await now(signedOut)).toBe('in');
    // With that one, still no more than the API takes with no reader.
    expect(FILE_PLACES.signedOut + 1).toBeLessThanOrEqual(5);
  });

  it('gives a freed place to the first in line who may have it, and once only', async () => {
    const places = new FilePlaces(LIMITS);
    const first = (await places.take(false)) as Leave;
    await places.take(false);
    const signedIn = (await places.take(true)) as Leave;
    const third = places.take(false);
    const member = places.take(true);
    signedIn();
    signedIn();
    expect(await now(third)).toBe('waiting');
    expect(await now(member)).toBe('in');
    first();
    expect(await now(third)).toBe('in');
    expect(await now(places.take(true))).toBe('waiting');
  });

  it('refuses a reader who has waited long enough, and one past the length of the line, a signed-in one counted apart', async () => {
    const places = new FilePlaces({ ...LIMITS, all: 1, signedOut: 1 });
    const leave = (await places.take(false)) as Leave;
    const waiting = [places.take(false), places.take(false)];
    expect(await now(places.take(false))).toBe('refused');
    const member = places.take(true);
    expect(await now(member)).toBe('waiting');
    await vi.advanceTimersByTimeAsync(LIMITS.waitMs);
    expect(await Promise.all([...waiting, member].map(now))).toEqual(['refused', 'refused', 'refused']);
    leave();
    expect(await now(places.take(false))).toBe('in');
  });

  it('gives a place back by itself once the call must have ended', async () => {
    const places = new FilePlaces({ ...LIMITS, all: 1, signedOut: 1, waitMs: 60_000 });
    const never = (await places.take(false)) as Leave;
    const next = places.take(false);
    expect(await now(next)).toBe('waiting');
    await vi.advanceTimersByTimeAsync(LIMITS.holdMs);
    expect(await now(next)).toBe('in');
    // Late, and no longer its own.
    never();
    expect(await now(places.take(false))).toBe('waiting');
  });
});
