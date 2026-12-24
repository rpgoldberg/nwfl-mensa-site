// public/scripts/add-pictures.js: without it the page sends one picture; with it several, one after the other, each with
// words of its own. Here the sending runs against a stand-in for the site; the page's elements are the browser specs'.
import { describe, expect, it, vi } from 'vitest';
import { LOOKS, LOOK_MS, MOST, TRIES, sendAll, wordsFor } from '../public/scripts/add-pictures.js';

const file = (name: string, size = 1000) => ({ name, size }) as File;
const answers = (...given: { state: string; text?: string }[]) => {
  const left = [...given];
  return vi.fn<(file: File, progress: (part: number) => void) => Promise<{ state: string; text: string }>>(() => Promise.resolve({ text: '', ...left.shift()! }));
};
async function run(files: File[], send: ReturnType<typeof answers>, free: () => Promise<boolean> = () => Promise.resolve(true)) {
  const shown: string[][] = files.map(() => []);
  const said: string[] = [];
  const pause = vi.fn(() => Promise.resolve());
  const result = await sendAll(files, { send, show: (n: number, line: { text: string }) => shown[n]!.push(line.text), say: (text: string) => said.push(text), pause, free });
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

  it('wait for another officer\'s picture without sending: asked every few seconds, and sent as soon as the place is free', async () => {
    const send = answers({ state: 'added', text: 'Added.' });
    const place = [false, false, true];
    const { shown, pause, result } = await run([file('a')], send, () => Promise.resolve(place.shift()!));
    expect(send).toHaveBeenCalledOnce();
    expect(shown[0]).toContain('Another picture is being sent just now. Waiting for our turn.');
    expect(result).toEqual(['added']);
    expect(pause.mock.calls).toEqual([[LOOK_MS], [LOOK_MS]]);
    expect(LOOK_MS, 'no page sits there longer once its turn has come').toBeLessThanOrEqual(3_000);
  });

  it('give up after two minutes of that, still without sending, and say so', async () => {
    const send = answers();
    const gaveUp = await run([file('a')], send, () => Promise.resolve(false));
    expect(send).not.toHaveBeenCalled();
    expect(gaveUp.pause).toHaveBeenCalledTimes(LOOKS);
    expect(LOOKS * LOOK_MS).toBe(120_000);
    expect(gaveUp.result).toEqual(['busy']);
    expect(gaveUp.shown[0]!.at(-1)).toBe('Another picture is being sent just now. Try again in a minute.');
  });

  it('try again when somebody was quicker, a few times and no more: each costs the whole picture', async () => {
    const busy = { state: 'busy', text: 'Another picture is being sent just now. Try again in a minute.' };
    expect((await run([file('a')], answers(busy, { state: 'added', text: 'Added.' }))).result).toEqual(['added']);
    const always = answers(...Array.from({ length: TRIES }, () => busy));
    const gaveUp = await run([file('a')], always);
    expect(always).toHaveBeenCalledTimes(TRIES);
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
