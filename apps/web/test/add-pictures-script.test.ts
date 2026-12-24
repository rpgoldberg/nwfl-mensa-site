// public/scripts/add-pictures.js: without it the page sends one picture; with it several, one after the other, each with
// words of its own. Here the sending runs against a stand-in for the site; the page's elements are the browser specs'.
import { describe, expect, it, vi } from 'vitest';
import { LOOKS, LOOK_MS, MOST, TRIES, sendAll, wordsFor } from '../public/scripts/add-pictures.js';

const file = (name: string, size = 1000) => ({ name, size }) as File;
const answers = (...given: { state: string; text?: string }[]) => {
  const left = [...given];
  return vi.fn<(file: File, progress: (part: number) => void) => Promise<{ state: string; text: string }>>(() => Promise.resolve({ text: '', ...left.shift()! }));
};
async function run(files: File[], send: ReturnType<typeof answers>, ask: () => Promise<{ state: string; text?: string }> = () => Promise.resolve({ state: 'free' })) {
  const shown: string[][] = files.map(() => []);
  const said: string[] = [];
  const pause = vi.fn(() => Promise.resolve());
  const result = await sendAll(files, { send, show: (n: number, line: { text: string }) => shown[n]!.push(line.text), say: (text: string) => said.push(text), pause, ask: () => ask().then((line) => ({ text: '', ...line })) });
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
    expect(said.at(-1)).toBe('1 of 3 added. 1 was in the set already. 1 needs another look: see the list below.');
    expect(result).toEqual(['added', 'problem', 'already']);
  });

  it('sends a picture only when its place is free, and then soon', async () => {
    const send = answers({ state: 'added', text: 'Added.' });
    const place = [{ state: 'busy' }, { state: 'busy' }, { state: 'free' }];
    const { shown, pause, result } = await run([file('a')], send, () => Promise.resolve(place.shift()!));
    expect(send).toHaveBeenCalledOnce();
    expect(shown[0]).toContain('Another picture is being sent just now. Waiting for our turn.');
    expect(result).toEqual(['added']);
    expect(pause.mock.calls).toEqual([[LOOK_MS], [LOOK_MS]]);
    expect(LOOK_MS, 'no page sits there longer once its turn has come').toBeLessThanOrEqual(3_000);
  });

  it('offers Send again when no place came free', async () => {
    const send = answers();
    const gaveUp = await run([file('a')], send, () => Promise.resolve({ state: 'busy' }));
    expect(send).not.toHaveBeenCalled();
    expect(gaveUp.pause).toHaveBeenCalledTimes(LOOKS);
    expect(LOOKS * LOOK_MS).toBe(120_000);
    expect(gaveUp.result).toEqual(['busy']);
    expect(gaveUp.shown[0]!.at(-1)).toBe('Another picture is being sent just now. Try again in a minute.');
  });

  it('tries again when somebody was quicker, a few times and no more', async () => {
    const busy = { state: 'busy', text: 'Another picture is being sent just now. Try again in a minute.' };
    expect((await run([file('a')], answers(busy, { state: 'added', text: 'Added.' }))).result).toEqual(['added']);
    const always = answers(...Array.from({ length: TRIES }, () => busy));
    const gaveUp = await run([file('a')], always);
    expect(always).toHaveBeenCalledTimes(TRIES);
    expect(gaveUp.shown[0]!.at(-1)).toBe(busy.text);
  });

  it.each([
    ['the sign-in has run out', { state: 'sign_in', text: 'Your sign-in has run out.' }, ['sign_in', 'not_sent']],
    ['the site cannot reach its records', { state: 'again', text: 'It was not added.' }, ['again', 'again']],
  ])('do not go out when the question says that %s', async (_label, said, result) => {
    const send = answers();
    const got = await run([file('a'), file('b')], send, () => Promise.resolve(said));
    expect(send).not.toHaveBeenCalled();
    expect(got.shown[0]!.at(-1)).toBe(said.text);
    expect(got.result).toEqual(result);
  });

  it('do not go out while the site gives the question no answer: asked three times, then to be sent again', async () => {
    const send = answers({ state: 'added', text: 'Added.' });
    const silent = await run([file('a')], send, () => Promise.resolve({ state: 'unclear' }));
    expect(send).not.toHaveBeenCalled();
    expect(silent.pause).toHaveBeenCalledTimes(2);
    expect(silent.result).toEqual(['again']);
    expect(silent.shown[0]!.at(-1)).toBe('The site did not answer, so this picture was not sent. Try again in a minute.');
    const place = [{ state: 'unclear' }, { state: 'busy' }, { state: 'unclear' }, { state: 'unclear' }, { state: 'free' }];
    expect((await run([file('a')], send, () => Promise.resolve(place.shift()!))).result, 'a gap in the network is no end').toEqual(['added']);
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

it('counts as added only what was not in the set before', async () => {
  const [added, already] = [{ state: 'added' }, { state: 'already' }];
  const last = async (...given: { state: string }[]) => (await run(given.map((_one, n) => file(`${n}`)), answers(...given))).said.at(-1);
  expect(await last(already, already)).toBe('2 of 2 were in the set already.');
  expect(await last(already)).toBe('1 of 1 was in the set already.');
  expect(await last(added, already, already)).toBe('1 of 3 added. 2 were in the set already.');
});

it('passes on whether a question of the set is open, only as a plain yes or no', () => {
  expect(wordsFor(200, JSON.stringify({ state: 'already', text: 'x', open: false }))).toEqual({ state: 'already', text: 'x', open: false });
  expect(wordsFor(200, JSON.stringify({ state: 'already', text: 'x', open: 'no' }))).toEqual({ state: 'already', text: 'x' });
});
