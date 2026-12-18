// COMPOSE C1-2 (fix round 2): the boundary rules are allow-lists, so a "found" next to any character not on them is
// impossible by construction. Every code point U+0000 to U+FFFF (no surrogates), and 2,000 seeded ones outside the first
// plane, is put right before and right after "$30.00" and "30.00", with and without one space between. The amount
// (either sign) may be found ONLY when that character is on the allow-list for its side, defined here on its own.
import { describe, expect, it } from 'vitest';
import { amountsIn } from './amounts.js';

/** Right before the number (or its sign): sentence punctuation; a space; the sign itself. */
const PUNCT_BEFORE = new Set([...':;,"\u201c\u201d\u2018\u2019!?']);
/** Right after the number: sentence punctuation; a space. */
const PUNCT_AFTER = new Set([...'.,:;"\u201d\u2019!?']);
/** Full-width forms read as the ASCII they show. */
const fold = (c: string): string => {
  const cp = c.codePointAt(0) as number;
  return cp >= 0xff01 && cp <= 0xff5e ? String.fromCodePoint(cp - 0xfee0) : c;
};
const space = (c: string): boolean => /^\s$/u.test(c);
/** A word letter: Latin script, not a modifier letter. */
const latin = (c: string): boolean => /^\p{Script=Latin}$/u.test(c) && /^\p{L}$/u.test(c) && !/^\p{Lm}$/u.test(c);
const digit = (c: string): boolean => /^[0-9]$/.test(c);

type Variant = { name: string; text: (c: string) => string; ok: (c: string) => boolean };
const VARIANTS: Variant[] = [
  { name: 'right before $30.00', text: (c) => `End ${c}$30.00 now`, ok: (c) => space(c) || PUNCT_BEFORE.has(c) || c === '-' || c === '\u2212' },
  { name: 'right before 30.00', text: (c) => `End ${c}30.00 now`, ok: (c) => space(c) || PUNCT_BEFORE.has(c) || c === '-' || c === '\u2212' || c === '$' },
  { name: 'a space before $30.00', text: (c) => `End ${c} $30.00 now`, ok: (c) => space(c) || PUNCT_BEFORE.has(c) || c === '.' || c === ')' || latin(c) || digit(c) },
  { name: 'a space before 30.00', text: (c) => `End ${c} 30.00 now`, ok: (c) => space(c) || PUNCT_BEFORE.has(c) || c === '.' || c === ')' || latin(c) || c === '$' },
  { name: 'right after $30.00', text: (c) => `End $30.00${c} now`, ok: (c) => space(c) || PUNCT_AFTER.has(c) },
  { name: 'right after 30.00', text: (c) => `End 30.00${c} now`, ok: (c) => space(c) || PUNCT_AFTER.has(c) },
  { name: 'a space after $30.00', text: (c) => `End $30.00 ${c} now`, ok: (c) => space(c) || PUNCT_AFTER.has(c) || ')$('.includes(c) || latin(c) || digit(c) },
  { name: 'a space after 30.00', text: (c) => `End 30.00 ${c} now`, ok: (c) => space(c) || PUNCT_AFTER.has(c) || ')$('.includes(c) || latin(c) || digit(c) },
];

const hit = (text: string): boolean => {
  const found = amountsIn(text);
  return found.has(3000n) || found.has(-3000n);
};

/** mulberry32: the same astral sample on every run. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('every character beside an amount: found only when it is on the allow-list', () => {
  it.each(VARIANTS.map((v) => [v.name, v] as const))('%s: every code point of the first plane', (_name, variant) => {
    const wrong: string[] = [];
    for (let cp = 0; cp <= 0xffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      if (hit(variant.text(c)) && !variant.ok(fold(c))) wrong.push(`U+${cp.toString(16).padStart(4, '0')}`);
    }
    expect(wrong).toEqual([]);
  });

  it('2,000 seeded code points outside the first plane are never on an allow-list', () => {
    const rnd = random(20261218);
    const wrong: string[] = [];
    for (let i = 0; i < 2000; i += 1) {
      const cp = 0x10000 + Math.floor(rnd() * 0x100000);
      const c = String.fromCodePoint(cp);
      for (const variant of VARIANTS) if (hit(variant.text(c))) wrong.push(`U+${cp.toString(16)} ${variant.name}`);
    }
    expect(wrong).toEqual([]);
  });

  it('each allowed character does let the amount through (the lists are not empty by mistake)', () => {
    for (const c of [' ', ...PUNCT_BEFORE]) expect(hit(`End ${c}$30.00 now`), `before ${c}`).toBe(true);
    for (const c of [' ', ...PUNCT_AFTER]) expect(hit(`End $30.00${c} now`), `after ${c}`).toBe(true);
    for (const c of ['.', ')', 'a', 'Z', '\u00e9', '7']) expect(hit(`End ${c} $30.00 now`), `before ${c} and a space`).toBe(true);
    for (const c of ['.', ')', '$', '(', 'a', '\u00e9', '7']) expect(hit(`End $30.00 ${c} now`), `after a space and ${c}`).toBe(true);
  });
});
