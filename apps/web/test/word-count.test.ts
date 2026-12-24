// The word count, on the page (src/lib/editor/writer.ts) and in the browser (public/scripts/editor.js):
// one pass over the text, and for every text the count the site has always given. The earlier rules,
// written plainly, are kept here to compare with.
import { describe, expect, it } from 'vitest';
import { countWords } from '../public/scripts/editor.js';
import { wordCount } from '../src/lib/editor/writer';

/** The rules as first written, each its own pattern. */
const plainly = (markup: string): number =>
  markup
    .replace(/\]\([^)\s]*\)/g, ' ')
    .replace(/:members\[/g, ' ')
    .replace(/^\s*:::.*$/gm, ' ')
    .replace(/^\s*(?:#{1,6}|[-*]|\d+\.|>)\s+/gm, ' ')
    .split(/\s+/)
    .filter((token) => /[\p{L}\p{N}]/u.test(token)).length;

const CHARACTERS = [...'#-*>019.()[]: \t\n\n\r\u2028\u2029\u00a0abé'];
const PIECES = [...CHARACTERS, ...CHARACTERS, '](', ':::', '::: members', ':members[', '1.', '12. ', '## ', '#######', '- ', '> ', '\n\n', '\n \t\n', '\r\n', 'https://club.example/a', 'word '];

/** A repeatable stream of numbers below `n`. */
function numbers(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return Math.floor((s / 2 ** 32) * n);
  };
}

describe('the word count', () => {
  it('is the same as the plain rules give, on the page and in the browser, for 400,000 short texts', { timeout: 120_000 }, () => {
    const next = numbers(1224);
    const wrong: unknown[] = [];
    for (let i = 0; i < 400_000 && wrong.length < 5; i++) {
      const from = i % 2 === 0 ? CHARACTERS : PIECES;
      let text = '';
      for (let k = 1 + next(14); k > 0; k--) text += from[next(from.length)];
      const want = plainly(text);
      const got = [wordCount(text), countWords(text)];
      if (got.some((n) => n !== want)) wrong.push({ text, want, got });
    }
    expect(wrong).toEqual([]);
  });

  const SIZE = 56 * 1024;
  const fill = (piece: string) => piece.repeat(Math.ceil(SIZE / piece.length)).slice(0, SIZE);
  it.each([
    ['line feeds', '\n'],
    ['tabs', '\t'],
    ['spaces', ' '],
    ['tabs on lines of their own', '\n\t'],
    ['CRLF', '\r\n'],
    ['line separators', '\u2028'],
    ['link openings', ']('],
    ['members openings', ':members['],
    ['numbered items', '1.'],
    ['numbered lines', '\n1.'],
    ['digits', '0'],
    ['fences', '\n:::'],
    ['colons', ':'],
    ['marks', '#'],
    ['list marks and spaces', '- '],
  ])('takes under 50 ms for 56 KB of %s', (_name, piece) => {
    const text = fill(piece);
    for (const count of [wordCount, countWords]) {
      // The best of many runs, for two seconds at most: another program busy on the same computer is not the count's time.
      let best = Number.POSITIVE_INFINITY;
      const until = performance.now() + 2000;
      while (best >= 50 && performance.now() < until) {
        const from = performance.now();
        count(text);
        best = Math.min(best, performance.now() - from);
      }
      expect(best).toBeLessThan(50);
    }
  });
});
