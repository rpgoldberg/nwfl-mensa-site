// PDF-GATE-QUAD: the gate reads every literal string, `(...)`, out of a copy's content. The scan must take time
// in step with the input: a copy is untrusted bytes, and `(` followed by a long run of escaped `\(` with no `)`
// made the old pattern retry from every escaped `(` (100,000 characters took about 1.2 s, 1,000,000 about 2 min).
import { describe, expect, it } from 'vitest';
import { literalStrings } from './gate.js';

const crafted = (chars: number, tail = ''): string => `(${'\\('.repeat(Math.ceil(chars / 2))}${tail}`;
const TAILS = ['', '\\', 'a(', '\n'];
let shortFailed = false;

const timed = (input: string): [string[], number] => {
  const start = performance.now();
  const found = literalStrings(input);
  return [found, performance.now() - start];
};

describe('reading literal strings out of content', () => {
  it('finds each string with its escapes, in order, and nothing unclosed', () => {
    expect(literalStrings('BT (Wa) Tj (t\\)er) Tj ET')).toEqual(['(Wa)', '(t\\)er)']);
    expect(literalStrings('(a\\(b) (c\\\\) (d')).toEqual(['(a\\(b)', '(c\\\\)']);
    expect(literalStrings('((a)')).toEqual(['(a)']);
    expect(literalStrings('(a(b)c)')).toEqual(['(b)']);
    expect(literalStrings('(\\')).toEqual([]);
    expect(literalStrings('(\\\n)()')).toEqual(['(\\\n)', '()']);
    expect(literalStrings('\\(a)')).toEqual(['(a)']);
    expect(literalStrings('')).toEqual([]);
  });

  // Short first: a regression fails here on time, in well under a second, and the long cases below then stop at once.
  it('takes no time over crafted inputs of 5,000 characters', () => {
    try {
      for (const tail of TAILS) {
        let total = 0;
        for (let round = 0; round < 100; round += 1) {
          const [found, ms] = timed(crafted(5_000, tail));
          expect(found).toEqual([]);
          total += ms;
        }
        expect(total).toBeLessThan(50);
      }
    } catch (error) {
      shortFailed = true;
      throw error;
    }
  });

  it('takes time in step with crafted inputs of 100,000 and 1,000,000 characters', () => {
    if (shortFailed) throw new Error('not run: the short case already failed on time');
    for (const [chars, bound] of [[100_000, 100], [1_000_000, 500]] as const) {
      for (const tail of TAILS) {
        const [found, ms] = timed(crafted(chars, tail));
        expect(found).toEqual([]);
        expect(ms).toBeLessThan(bound);
      }
      const [closed, ms] = timed(crafted(chars, ')'));
      expect(closed).toHaveLength(1);
      expect(ms).toBeLessThan(bound);
    }
  });
});

// The old pattern, kept only to check that the scan finds exactly what it found.
const OLD = (literal: string): string[] => [...literal.matchAll(/\((?:[^()\\]|\\[\s\S])*\)/g)].map((m) => m[0]);
const ALPHABET = ['(', ')', '\\', 'a', '\n'];

describe('the scan finds exactly what the old pattern found', () => {
  it('over every string of up to 7 characters of ( ) \\ a and a line break', () => {
    let strings: string[] = [''];
    let checked = 0;
    for (let length = 0; length <= 7; length += 1) {
      for (const s of strings) {
        expect(literalStrings(s), JSON.stringify(s)).toEqual(OLD(s));
        checked += 1;
      }
      strings = strings.flatMap((s) => ALPHABET.map((c) => s + c));
    }
    expect(checked).toBe((5 ** 8 - 1) / 4);
  });

  it('over 2,000 random strings of up to 400 characters', () => {
    let seed = 0x5eed;
    const next = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) >>> 0;
      return (seed >>> 8) % n;
    };
    for (let round = 0; round < 2_000; round += 1) {
      const s = Array.from({ length: next(400) }, () => ALPHABET[next(ALPHABET.length)]).join('');
      expect(literalStrings(s), JSON.stringify(s)).toEqual(OLD(s));
    }
  });
});
