// public/scripts/picture-words.js: the words behind an event picture are gone once it is there, and have all the space
// they need when it could not be loaded. Here it runs against small stand-ins; a browser has it in e2e/event-pictures.spec.ts.
import { describe, expect, it } from 'vitest';
import { wirePictureWords } from '../public/scripts/picture-words.js';

/** A figure with its picture as wide as `width` (0: not loaded), and whether the browser is done with it. */
const shot = (width: number, complete: boolean) => {
  const classes = new Set<string>();
  const words = { hidden: false };
  const img = Object.assign(new EventTarget(), { naturalWidth: width, complete });
  const figure = {
    querySelector: (name: string) => (name === 'img' ? img : words),
    classList: { toggle: (name: string, on: boolean) => (on ? classes.add(name) : classes.delete(name)) },
  };
  return { figure, img, state: () => [words.hidden, [...classes]], now: (type: 'load' | 'error', to: number) => (Object.assign(img, { naturalWidth: to, complete: true }), img.dispatchEvent(new Event(type))) };
};
const wire = (...shots: ReturnType<typeof shot>[]) => wirePictureWords({ querySelectorAll: () => shots.map(({ figure }) => figure) } as unknown as Document);

describe('the words behind a picture', () => {
  it('stay as they are while it is on its way, are gone when it is there, and are whole when it failed', () => {
    const [first, second] = [shot(0, false), shot(0, false)];
    wire(first, second);
    expect([first.state(), second.state()]).toEqual([[false, []], [false, []]]);
    first.now('load', 1024);
    second.now('error', 0);
    expect([first.state(), second.state()]).toEqual([[true, []], [false, ['shot--words']]]);
    // Another copy of the same picture, as on a turned phone, may do better.
    second.now('load', 512);
    expect(second.state()).toEqual([true, []]);
  });

  it('follow what happened before the script came', () => {
    const [there, failed] = [shot(1024, true), shot(0, true)];
    wire(there, failed);
    expect([there.state(), failed.state()]).toEqual([[true, []], [false, ['shot--words']]]);
  });
});
