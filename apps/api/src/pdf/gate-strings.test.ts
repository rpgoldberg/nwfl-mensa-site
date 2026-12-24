// PDF-GATE-QUAD: the gate reads every literal string, `(...)`, out of a copy's content. The scan must read
// in step with the input's length: a copy is untrusted bytes, and `(` followed by a long run of escaped `\(` with no `)`
// made the old pattern retry from every escaped `(` (100,000 characters took about 1.2 s, 1,000,000 about 2 min).
import { describe, expect, it } from 'vitest';
import { literalStrings } from './gate.js';

const unclosed = (chars: number, tail = ''): string => `(${'\\('.repeat(Math.ceil(chars / 2))}${tail}`;
const TAILS = ['', '\\', 'a(', '\n', ')'];
/** The most reads the scan may make for each character of its input: it looks at one up to three times, and at the length. */
const READS_PER_CHARACTER = 5;

/**
 * The strings the scan finds in `text`, with every read of a character counted: by its place, or passed over by
 * indexOf. Past the bound the scan is stopped there and then.
 */
function counted(text: string): { found: string[]; reads: number } {
  const most = READS_PER_CHARACTER * text.length + 10;
  let reads = 0;
  const read = (n: number): void => {
    reads += n;
    if (reads > most) throw new Error(`more than ${READS_PER_CHARACTER} reads for each of ${text.length} characters`);
  };
  const members: Record<string, unknown> = {
    indexOf: (sought: string, from = 0): number => {
      const at = text.indexOf(sought, from);
      read((at === -1 ? text.length : at + 1) - from);
      return at;
    },
    slice: (from: number, to: number): string => {
      read(to - from);
      return text.slice(from, to);
    },
  };
  const watched = new Proxy(members, {
    get: (_members, name) => {
      if (typeof name === 'string' && /^\d+$/.test(name)) {
        read(1);
        return text[Number(name)];
      }
      if (name === 'length') {
        read(1);
        return text.length;
      }
      const member = typeof name === 'string' ? members[name] : undefined;
      if (member === undefined) throw new Error(`the scan reads its input by ${String(name)}, which is not counted here`);
      return member;
    },
  });
  return { found: literalStrings(watched as unknown as string), reads };
}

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

  // Counted, not timed, so the machine's load has no say. Short first: each length stops at its own bound.
  it.each([5_000, 100_000, 1_000_000])('reads each of %i characters a fixed number of times at most, and finds nothing unclosed', (chars) => {
    for (const tail of TAILS) {
      const text = unclosed(chars, tail);
      const { found, reads } = counted(text);
      expect(reads).toBeGreaterThanOrEqual(text.length);
      expect(found).toEqual(tail === ')' ? [text] : []);
      expect(literalStrings(text)).toEqual(found);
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
