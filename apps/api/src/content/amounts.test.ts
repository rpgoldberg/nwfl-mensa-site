// COMPOSE C1-2 (round 3): where each of the report's amounts appears in the minutes' text. The site never judges a
// sign, a word or a currency: it shows the passage, the amount marked, and the Editor reads it. Every figure is made up.
import { describe, expect, it } from 'vitest';
import type { Block, Inline, Tree } from './tree.js';
import { type Passage, locate, minutesText, passagesOf } from './amounts.js';

const t = (text: string, bold = false): Inline => ({ type: 'text', text, bold, italic: false });
const para = (...children: Inline[]): Block => ({ type: 'paragraph', children });
const tree = (...blocks: Block[]): Tree => ({ blocks });
/** The marked parts of the passages for `cents` in `text`. */
const marked = (text: string, cents: bigint): string[] => passagesOf(text, cents).map((p) => p.amount);

describe('passagesOf: the same digits and cents, grouping ignored', () => {
  it('$1,234.50 = 1234.50 = 1,234.50, each shown as written', () => {
    expect(passagesOf('Deposits were $1,234.50 this time.', 123450n)).toEqual([{ before: 'Deposits were $', amount: '1,234.50', after: ' this time.', clippedBefore: false, clippedAfter: false }]);
    expect(marked('Deposits were 1234.50, or 1,234.50.', 123450n)).toEqual(['1234.50', '1,234.50']);
    expect(marked('A large sum: $12,345,678.09.', 1234567809n)).toEqual(['12,345,678.09']);
    expect(marked('Nothing: $0.00', 0n)).toEqual(['0.00']);
  });

  it('whole dollars stand for an amount with no cents', () => {
    expect(marked('We spent $1,234 on the hall, and 1234 more.', 123400n)).toEqual(['1,234', '1234']);
    expect(marked('We spent $1,234 on the hall.', 123450n)).toEqual([]);
  });

  it('never inside a longer digit run, and only two decimals', () => {
    expect(marked('1,234.50', 3450n)).toEqual([]);
    expect(marked('12,34.50 and 1234.505 and 1234.5 and 1234.50.7 and 01234.50', 123450n)).toEqual([]);
    expect(marked('Deposits \u00b934.50 and 34.50\u00b2 and \u0661234.50 and \u{1d7cf}234.50 and 234.50\u{1d7d0}', 3450n)).toEqual([]);
    expect(marked('Deposits \u00b934.50 and 34.50\u00b2 and \u0661234.50 and \u{1d7cf}234.50 and 234.50\u{1d7d0}', 23450n)).toEqual([]);
    expect(marked('Deposits 34.50.\u0662 and \u0662.34.50', 3450n)).toEqual([]);
  });

  it('a space-grouped number shows the part after the space: the Editor reads it', () => {
    expect(passagesOf('Balance 1 234.50 at close', 23450n)).toEqual([{ before: 'Balance 1 ', amount: '234.50', after: ' at close', clippedBefore: false, clippedAfter: false }]);
  });

  it('signs, words and currencies are not judged: the passage shows them', () => {
    for (const text of ['Ending -$30.00 now', 'Ending ($30.00) now', 'Ending Dr. $30.00 now', 'Ending \u201330.00 now', 'Ending 30.00 EUR now', 'Ending \u02d7$30.00 now']) {
      expect(marked(text, 3000n), text).toEqual(['30.00']);
      expect(marked(text, -3000n), text).toEqual(['30.00']);
    }
    expect(passagesOf('Ending Dr. $30.00 now', 3000n)[0]).toMatchObject({ before: 'Ending Dr. $', amount: '30.00', after: ' now' });
  });

  it('full-width digits count; the passage keeps them as printed', () => {
    expect(passagesOf('Total \uff04\uff11,\uff12\uff13\uff14.\uff15\uff10 in all', 123450n)).toEqual([{ before: 'Total \uff04', amount: '\uff11,\uff12\uff13\uff14.\uff15\uff10', after: ' in all', clippedBefore: false, clippedAfter: false }]);
  });

  it('about 40 characters each side, cut at a space (never inside a word or a number), at the line, never inside a character', () => {
    const words = 'one two three four five six seven eight nine ten';
    // 40 characters back from the amount fall inside "three": the cut moves on to the next space; likewise after.
    expect(passagesOf(`${words} $30.00 ${words}`, 3000n)).toEqual([{ before: 'four five six seven eight nine ten $', amount: '30.00', after: ' one two three four five six seven eight', clippedBefore: true, clippedAfter: true }]);
    expect(passagesOf('Checks came to 1,049.53 in all, and the 1,000.47 we began with was 1,000.47 again.', 104953n)[0]?.after).toBe(' in all, and the 1,000.47 we began with');
    // No space in the window: cut there, still marked as cut.
    const left = 'a'.repeat(60);
    expect(passagesOf(`${left}$30.00`, 3000n)).toEqual([{ before: `${'a'.repeat(39)}$`, amount: '30.00', after: '', clippedBefore: true, clippedAfter: false }]);
    expect(passagesOf('Line one\nPaid $30.00\nLine three', 3000n)).toEqual([{ before: 'Paid $', amount: '30.00', after: '', clippedBefore: false, clippedAfter: false }]);
    // An odd offset on both sides: a plain cut at 40 code units would split a character in two.
    const astral = `${'\u{1f600}'.repeat(30)}z30.00y${'\u{1f600}'.repeat(30)}`;
    const [p] = passagesOf(astral, 3000n) as [Passage];
    expect(p.before.length).toBeLessThanOrEqual(40);
    expect(p.after.length).toBeLessThanOrEqual(40);
    expect(p.before.isWellFormed() && p.after.isWellFormed()).toBe(true);
    expect(p.before.endsWith('z') && [...p.before.slice(0, -1)].every((c) => c === '\u{1f600}') && p.after.startsWith('y') && [...p.after.slice(1)].every((c) => c === '\u{1f600}')).toBe(true);
    expect(p.before.length).toBeGreaterThanOrEqual(38);
    expect(p).toMatchObject({ clippedBefore: true, clippedAfter: true });
  });

  it('always keeps the 24 characters touching the amount on each side, cut mid-word if it must', () => {
    expect(passagesOf('Ending-balance-for-November-and-December:Dr. $30.00 now', 3000n)).toEqual([
      { before: '-balance-for-November-and-December:Dr. $', amount: '30.00', after: ' now', clippedBefore: true, clippedAfter: false },
    ]);
    const minus = passagesOf('See statement/period/November/December/2045/minus $30.00', 3000n)[0] as Passage;
    expect(minus.before.endsWith('/2045/minus $')).toBe(true);
    expect(minus.clippedBefore).toBe(true);
    const credit = passagesOf('Ending balance $30.00 CR-for-the-period-of-November-and-December-2045 now', 3000n)[0] as Passage;
    expect(credit.after.startsWith(' CR-for-the-period-of-No')).toBe(true);
    expect(credit.clippedAfter).toBe(true);
    // Prose still cuts at a space, outside the 24 kept.
    expect(passagesOf('one two three four five six seven eight nine ten $30.00 one two three four five six seven eight nine ten', 3000n)[0]).toMatchObject({
      before: 'four five six seven eight nine ten $',
      after: ' one two three four five six seven eight',
    });
  });

  it.each(Array.from({ length: 300 }, (_, i) => 9000 + i))('the 24 characters each side are always kept (seed %i)', (seed) => {
    let a = seed >>> 0;
    const rnd = (): number => {
      a = (a + 0x6d2b79f5) >>> 0;
      let x = a;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    // Words of 0 to 70 characters (paths, URLs, hyphenated headings), one space or a line end between.
    const LETTERS = [...'abcXYZ-/:.$(),', '\u2013', '\u{1f600}'];
    const word = (): string => Array.from({ length: Math.floor(rnd() * 71) }, () => LETTERS[Math.floor(rnd() * LETTERS.length)]).join('');
    let text = '';
    for (let n = 1 + Math.floor(rnd() * 8); n > 0; n -= 1) text += `${word()}${rnd() < 0.15 ? '\n' : ' '}${rnd() < 0.5 ? '$30.00' : ''}${word()}${rnd() < 0.5 ? ' ' : ''}`;
    // The words hold no digit: every "30.00" not joined to another number by a point or comma is a whole number.
    const places: number[] = [];
    for (let i = text.indexOf('30.00'); i !== -1; i = text.indexOf('30.00', i + 1)) {
      if (/^[.,]3/.test(text.slice(i + 5, i + 7)) || /0[.,]$/.test(text.slice(Math.max(0, i - 2), i))) continue;
      places.push(i);
    }
    const got = passagesOf(text, 3000n);
    expect(got.length, JSON.stringify(text)).toBe(Math.min(3, places.length));
    got.forEach((p, n) => {
      const at = places[n] as number;
      expect(text.slice(at - p.before.length, at + p.amount.length + p.after.length), JSON.stringify(text)).toBe(p.before + p.amount + p.after);
      const lineStart = text.lastIndexOf('\n', at - 1) + 1;
      const end = at + p.amount.length;
      const newline = text.indexOf('\n', end);
      const lineEnd = newline === -1 ? text.length : newline;
      // At least 24 code units each side, one more when that cut would split a character.
      const need = (k: number, edge: number, back: boolean): string => {
        let i = back ? Math.max(edge, k - 24) : Math.min(edge, k + 24);
        if (back && i > edge && (text.charCodeAt(i) & 0xfc00) === 0xdc00) i -= 1;
        if (!back && i < edge && (text.charCodeAt(i) & 0xfc00) === 0xdc00) i += 1;
        return back ? text.slice(i, k) : text.slice(k, i);
      };
      expect(p.before.endsWith(need(at, lineStart, true)), JSON.stringify([text, p])).toBe(true);
      expect(p.after.startsWith(need(end, lineEnd, false)), JSON.stringify([text, p])).toBe(true);
    });
  });

  it('at most three passages, in text order', () => {
    expect(marked('$1.00 1.00 (1.00) -1.00 1.00', 100n)).toEqual(['1.00', '1.00', '1.00']);
    expect(passagesOf('a 1.00, b 1.00, c 1.00, d 1.00', 100n).map((p) => p.before)).toEqual(['a ', 'a 1.00, b ', 'a 1.00, b 1.00, c ']);
  });

  it('locate: each named amount with its passages', () => {
    const text = 'Beginning $1,000.00; deposits 234.50; checks $34.50; ending ($30.00).';
    expect(Object.fromEntries(Object.entries(locate(text, { beginning: 100000n, deposits: 23450n, checks: 3450n, ending: -3000n })).map(([k, v]) => [k, v.map((p) => p.amount)]))).toEqual({
      beginning: ['1,000.00'],
      deposits: ['234.50'],
      checks: ['34.50'],
      ending: ['30.00'],
    });
  });
});

describe('minutesText: what the minutes print, as one text', () => {
  const at = (minutes: Tree[], cents: bigint): string[] => marked(minutesText(minutes), cents);
  it('joins an amount split across bold and plain text, and links', () => {
    const minutes = tree(para(t('Deposits were $1,'), t('234', true), t('.50.')), para({ type: 'link', href: 'https://example.org/$7.00', children: [t('$200.00')] }));
    expect(at([minutes], 123450n)).toEqual(['1,234.50']);
    expect(at([minutes], 20000n)).toEqual(['200.00']);
    expect(at([minutes], 700n)).toEqual([]);
  });

  it('reads lists, quotes and members passages; never an image or a withheld passage', () => {
    const minutes = tree(
      { type: 'list', ordered: true, items: [[para(t('$1.00'))], [para(t('$2.00'))]] },
      { type: 'quote', children: [para(t('$3.00'))] },
      { type: 'members', children: [para(t('$4.00'), { type: 'members', children: [t(' $5.00')] })] },
      { type: 'heading', level: 2, children: [t('$6.00')] },
      { type: 'image', fileId: '00000000-0000-4000-8000-000000000001', alt: '$7.00' },
      { type: 'redacted' },
    );
    for (const cents of [100n, 200n, 300n, 400n, 500n, 600n]) expect(at([minutes], cents)).toHaveLength(1);
    expect(at([minutes], 700n)).toEqual([]);
  });

  it('a withheld passage splits the text around it: the two halves never join into an amount', () => {
    expect(at([tree(para(t('$1,'), { type: 'redacted' }, t('234.50')))], 123450n)).toEqual([]);
  });

  it('drops invisible characters as print does', () => {
    expect(at([tree(para(t('$1,2\u200b34.50')))], 123450n)).toEqual(['1,234.50']);
    expect(at([tree(para(t('$1,234\u00ad.50')))], 123450n)).toEqual(['1,234.50']);
  });

  it('skips a paragraph with a direction override: its order on screen is not its order in the text', () => {
    expect(at([tree(para(t('\u202e05.432,1$')))], 123450n)).toEqual([]);
    expect(at([tree(para(t('\u2067$1,234.50\u2069')))], 123450n)).toEqual([]);
    expect(at([tree(para(t('ok $2.00')), para(t('\u202a$1.00\u202c')))], 100n)).toEqual([]);
  });

  it('several minutes pieces read as one, each block apart', () => {
    expect(at([tree(para(t('$1,'))), tree(para(t('234.50')))], 123450n)).toEqual([]);
    expect(at([tree(para(t('$1.00'))), tree(para(t('$2.00')))], 200n)).toEqual(['2.00']);
  });
});

describe('passagesOf over random texts (a property, 400 seeds)', () => {
  /** mulberry32. */
  function random(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let x = a;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  }
  const ALPHABET = [...'0123456789,.,. $-()a\n', '\uff11', '\uff12', '\uff0e', '\uff0c', '\u00b9', '\u0661', '\u{1f600}', '\u2013', '\u00a0'];
  const fold = (c: string): string => {
    const cp = c.codePointAt(0) as number;
    return cp >= 0xff01 && cp <= 0xff5e ? String.fromCodePoint(cp - 0xfee0) : c;
  };
  /** Written on its own: is this run of digits, commas and points one amount, and of how many cents? */
  function centsOf(run: string): bigint | undefined {
    const parts = run.split('.');
    if (parts.length > 2) return undefined;
    const [whole, decimals] = parts as [string, string?];
    if (decimals !== undefined && !/^[0-9]{2}$/.test(decimals)) return undefined;
    const groups = whole.split(',');
    const plain = groups.length === 1 && /^(0|[1-9][0-9]*)$/.test(whole);
    const grouped = groups.length > 1 && /^[1-9][0-9]{0,2}$/.test(groups[0] as string) && groups.slice(1).every((g) => /^[0-9]{3}$/.test(g));
    if (!plain && !grouped) return undefined;
    return BigInt(groups.join('')) * 100n + BigInt(decimals ?? '0');
  }
  /** Every whole number for `cents`, by a walk over the characters: where it starts and how it is written. */
  function reference(text: string, cents: bigint): Array<{ at: number; written: string }> {
    const chars = [...text];
    const offsets: number[] = [];
    let o = 0;
    for (const c of chars) {
      offsets.push(o);
      o += c.length;
    }
    const out: Array<{ at: number; written: string }> = [];
    const isRun = (c: string | undefined): boolean => c !== undefined && /^[0-9.,]$/.test(fold(c));
    const isAscii = (c: string | undefined): boolean => c !== undefined && /^[0-9]$/.test(fold(c));
    const num = (c: string | undefined): boolean => c !== undefined && /^\p{N}$/u.test(c);
    for (let i = 0; i < chars.length; ) {
      if (!isAscii(chars[i])) {
        i += 1;
        continue;
      }
      let j = i;
      while (isRun(chars[j])) j += 1;
      let k = j;
      while (k > i && !isAscii(chars[k - 1])) k -= 1;
      const run = chars.slice(i, k).map(fold).join('');
      const prev = chars[i - 1] === undefined ? undefined : fold(chars[i - 1] as string);
      const longerBefore = num(prev) || ((prev === '.' || prev === ',') && num(chars[i - 2]));
      const next = chars[k] === undefined ? undefined : fold(chars[k] as string);
      const longerAfter = num(next) || ((next === '.' || next === ',') && num(chars[k + 1]));
      if (!longerBefore && !longerAfter && centsOf(run) === (cents < 0n ? -cents : cents)) out.push({ at: offsets[i] as number, written: chars.slice(i, k).join('') });
      i = j;
    }
    return out;
  }

  it.each(Array.from({ length: 400 }, (_, i) => 7000 + i))('seed %i', (seed) => {
    const rnd = random(seed);
    const cents = BigInt(Math.floor(rnd() * 3) === 0 ? Math.floor(rnd() * 50) * 100 : Math.floor(rnd() * 200000));
    const dollars = cents / 100n;
    const rest = String(cents % 100n).padStart(2, '0');
    const forms = [`${dollars}.${rest}`, `${dollars.toLocaleString('en-US')}.${rest}`, ...(cents % 100n === 0n ? [`${dollars}`] : [])];
    let text = '';
    const pieces = 1 + Math.floor(rnd() * 10);
    for (let n = 0; n < pieces; n += 1) {
      for (let f = Math.floor(rnd() * 6); f > 0; f -= 1) text += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
      if (rnd() < 0.6) text += forms[Math.floor(rnd() * forms.length)];
    }
    const want = reference(text, cents);
    const got = passagesOf(text, rnd() < 0.5 ? cents : -cents);
    expect(got.map((p) => p.amount), JSON.stringify(text)).toEqual(want.slice(0, 3).map((w) => w.written));
    got.forEach((p, i) => {
      const at = (want[i] as { at: number }).at;
      // The passage is the text around the place, on its line, the amount exactly as located.
      expect(text.slice(at - p.before.length, at + p.amount.length + p.after.length), JSON.stringify(text)).toBe(p.before + p.amount + p.after);
      expect(p.before + p.after).not.toContain('\n');
      // A cut side starts at a space when the window holds one beyond the 24 characters always kept, so no word or
      // number is shown in part needlessly.
      const line = text.slice(text.lastIndexOf('\n', at - 1) + 1);
      expect(p.clippedBefore).toBe(p.before.length < at - (text.length - line.length));
      if (p.clippedBefore && /\s/u.test(text.slice(Math.max(0, at - 40), Math.max(0, at - 24)))) expect(/\s/u.test(text[at - p.before.length - 1] as string)).toBe(true);
      expect(p.before.isWellFormed() && p.after.isWellFormed()).toBe(true);
    });
  });
});
