import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignOutAnswers } from './sign-out-answers';

const NOW = 1_800_000_000;

describe('SignOutAnswers', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps an address for 60 seconds, then nothing', async () => {
    const answers = new SignOutAnswers();
    expect(answers.find('s', NOW)).toBeUndefined();
    answers.keep('s', Promise.resolve({ location: '/there', asked: true }), NOW);
    await expect(answers.find('s', NOW + 59)).resolves.toEqual({ location: '/there', asked: true });
    expect(answers.find('s', NOW + 60)).toBeUndefined();
    expect(answers.find('other', NOW)).toBeUndefined();
  });

  it('lets go of the address by itself after 60 seconds, asked for or not', () => {
    const answers = new SignOutAnswers();
    answers.keep('s', Promise.resolve({ location: '/there', asked: true }), NOW);
    vi.advanceTimersByTime(59_999);
    expect(answers.held).toBe(1);
    vi.advanceTimersByTime(1);
    expect(answers.held).toBe(0);
    expect(answers.find('s', NOW)).toBeUndefined();
  });

  it('is bounded: the oldest goes first, its address with it', () => {
    const answers = new SignOutAnswers(2);
    for (const sid of ['a', 'b', 'c']) answers.keep(sid, Promise.resolve({ location: `/${sid}`, asked: true }), NOW);
    expect(answers.held).toBe(2);
    expect(answers.find('a', NOW)).toBeUndefined();
    expect(answers.find('c', NOW)).toBeInstanceOf(Promise);
    expect(vi.getTimerCount()).toBe(2);
  });
});
