// public/scripts/add-pictures.js: without it the page sends one picture; with it several, one after the other, each with
// words of its own. Here the sending runs against a stand-in for the site; the page's elements are the browser specs'.
import { describe, expect, it, vi } from 'vitest';
import { MOST, WAITS, sendAll, wordsFor } from '../public/scripts/add-pictures.js';

const file = (name: string, size = 1000) => ({ name, size }) as File;
const answers = (...given: { state: string; text?: string }[]) => {
  const left = [...given];
  return vi.fn<(file: File, progress: (part: number) => void) => Promise<{ state: string; text: string }>>(() => Promise.resolve({ text: '', ...left.shift()! }));
};
async function run(files: File[], send: ReturnType<typeof answers>) {
  const shown: string[][] = files.map(() => []);
  const said: string[] = [];
  const pause = vi.fn(() => Promise.resolve());
  const result = await sendAll(files, { send, show: (n: number, line: { text: string }) => shown[n]!.push(line.text), say: (text: string) => said.push(text), pause });
  return { shown, said, pause, result };
}

describe('several pictures', () => {
  it('go one after the other, never two at once, and each says where it is', async () => {
    let under = 0;
    let most = 0;
    const send = vi.fn(async (_file: File, progress: (part: number) => void) => {
      most = Math.max(most, ++under);
      progress(0.4);
      progress(1);
      await Promise.resolve();
      under--;
      return { state: 'added', text: 'Added.' };
    });
    const { shown, said, result } = await run([file('a.jpg'), file('b.jpg')], send);
    expect(most).toBe(1);
    expect(shown[0]).toEqual(['Waiting', 'Sending, 0 %', 'Sending, 40 %', 'Being prepared. This can take a minute.', 'Added.']);
    expect(shown[1]![0]).toBe('Waiting');
    expect(said.at(-1)).toBe('2 of 2 added.');
    expect(result).toEqual(['added', 'added']);
  });

  it('go on when one is refused, and say how many were added', async () => {
    const { shown, said, result } = await run([file('a'), file('b'), file('c')], answers({ state: 'added', text: 'Added.' }, { state: 'problem', text: 'It was not added: damaged.' }, { state: 'already', text: 'It is there once.' }));
    expect(shown.map((lines) => lines.at(-1))).toEqual(['Added.', 'It was not added: damaged.', 'It is there once.']);
    expect(said.at(-1)).toBe('2 of 3 added. 1 needs another look: see the list below.');
    expect(result).toEqual(['added', 'problem', 'already']);
  });

  it('wait for another officer\'s picture, a few times and no longer', async () => {
    const busy = { state: 'busy', text: 'Another picture is being sent just now. Try again in a minute.' };
    const once = answers(busy, { state: 'added', text: 'Added.' });
    const waited = await run([file('a')], once);
    expect(waited.pause).toHaveBeenCalledOnce();
    expect(waited.shown[0]).toContain('Another picture is being sent just now. Waiting for our turn.');
    expect(waited.result).toEqual(['added']);
    const always = answers(...Array.from({ length: WAITS + 1 }, () => busy));
    const gaveUp = await run([file('a')], always);
    expect(always).toHaveBeenCalledTimes(WAITS + 1);
    // Soon at first, as most pictures take a few seconds; then more slowly, in all as long as the server gives one.
    const waits = gaveUp.pause.mock.calls.map(([ms]: unknown[]) => Number(ms));
    expect(waits[0]).toBeLessThanOrEqual(5_000);
    expect(waits).toEqual([...waits].sort((a, b) => a - b));
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(100_000);
    expect(gaveUp.shown[0]!.at(-1)).toBe(busy.text);
  });

  it('stop when the sign-in has run out: the rest is not sent, and says so', async () => {
    const send = answers({ state: 'sign_in', text: 'Your sign-in has run out.' });
    const { shown, result } = await run([file('a'), file('b')], send);
    expect(send).toHaveBeenCalledOnce();
    expect(shown[1]!.at(-1)).toBe('Not sent yet. Sign in again first.');
    expect(result).toEqual(['sign_in', 'not_sent']);
  });

  it('one that is too large is not sent at all', async () => {
    const send = answers({ state: 'added', text: 'Added.' });
    const { shown } = await run([file('huge', 20 * 1024 * 1024 + 1), file('b')], send);
    expect(send).toHaveBeenCalledOnce();
    expect(shown[0]!.at(-1)).toBe('This file is larger than 20 MB, so it was not sent. Send a smaller copy of the picture.');
  });
});

describe('an answer', () => {
  it('is the page\'s own words; anything else is not known, never "not added"', () => {
    expect(wordsFor(200, '{"state":"added","text":"Added."}')).toEqual({ state: 'added', text: 'Added.' });
    for (const [status, body] of [[0, ''], [524, '<html>'], [200, 'null'], [200, '{"state":1}'], [500, '{}']] as const) {
      expect(wordsFor(status, body), `${status} ${body}`).toEqual({ state: 'unknown', text: 'We could not confirm that this picture was added. Look at the set first. Sending it again never adds it twice.' });
    }
  });
  it('is asked for at most ten pictures at a time', () => expect(MOST).toBe(10));
});
