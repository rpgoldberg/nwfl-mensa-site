// COMPOSE C1-2: the report's amounts looked for in the minutes' text. An aid, never proof: a wrong "found" is the
// failure that matters, so every doubtful number reads as not found. Every figure here is made up.
import { describe, expect, it } from 'vitest';
import type { Block, Inline, Tree } from './tree.js';
import { amountsIn, findAmounts, minutesText } from './amounts.js';

const t = (text: string, bold = false): Inline => ({ type: 'text', text, bold, italic: false });
const para = (...children: Inline[]): Block => ({ type: 'paragraph', children });
const tree = (...blocks: Block[]): Tree => ({ blocks });
/** The signed cents found in one line of text, as strings, sorted. */
const found = (text: string): string[] => [...amountsIn(text)].map(String).sort();

describe('amountsIn: the three ways an amount is written', () => {
  it('$1,234.50 = 1234.50 = 1,234.50', () => {
    expect(found('Deposits were $1,234.50 this time.')).toEqual(['123450']);
    expect(found('Deposits were 1234.50 this time.')).toEqual(['123450']);
    expect(found('Deposits were 1,234.50 this time.')).toEqual(['123450']);
    expect(found('A large sum: $12,345,678.09.')).toEqual(['1234567809']);
    expect(found('Nothing: $0.00')).toEqual(['0']);
  });

  it('a whole dollar amount counts only with its dollar sign', () => {
    expect(found('We spent $1,234 on the hall.')).toEqual(['123400']);
    expect(found('We spent $85.')).toEqual(['8500']);
    expect(found('In 2026 there were 1,234 visits and 85 members.')).toEqual([]);
  });

  it('never 34.50 inside 1,234.50, nor any part of a longer number', () => {
    expect(found('1,234.50')).not.toContain('3450');
    expect(found('12,34.50')).toEqual([]);
    expect(found('1,234.505')).toEqual([]);
    expect(found('1,234.5')).toEqual([]);
    expect(found('1234.50.7')).toEqual([]);
    expect(found('01,234.50 and 0234.50')).toEqual([]);
    expect(found('v.1234.50')).toEqual([]);
    expect(found('A1234.50 and 1234.50B and 1234.50_x')).toEqual([]);
    expect(found('Account 7-1,234.50')).toEqual([]);
    expect(found('Up 12.50% on last year')).toEqual([]);
  });

  it('negative and bracketed amounts keep their sign', () => {
    expect(found('Ending balance -$30.00')).toEqual(['-3000']);
    expect(found('Ending balance $-30.00')).toEqual(['-3000']);
    expect(found('Ending balance \u221230.00')).toEqual(['-3000']);
    expect(found('Ending balance ($30.00)')).toEqual(['-3000']);
    expect(found('Ending balance $(30.00)')).toEqual(['-3000']);
    expect(found('Ending balance (30.00).')).toEqual(['-3000']);
    expect(found('Ending balance 30.00')).toEqual(['3000']);
  });

  it('a sign or bracket it cannot read for sure is not an amount', () => {
    expect(found('Ending balance (-30.00)')).toEqual([]);
    expect(found('Ending balance ($30.00 see below')).toEqual([]);
    expect(found('Ending balance 30.00- carried')).toEqual([]);
    expect(found('Ending balance $$30.00 and --30.00')).toEqual([]);
  });

  it('sentence punctuation around an amount is fine', () => {
    expect(found('Deposits: $1,234.50, checks: $200.00.')).toEqual(['123450', '20000']);
    expect(found('(Deposits were $1,234.50.)')).toEqual(['123450']);
    expect(found('Balance as of 11/30 $2,000.00')).toEqual(['200000']);
  });

  it('a number joined to another by a grouping space, a comma or a point across a line is not an amount', () => {
    expect(found('1\u00a0234.50')).toEqual([]);
    expect(found('1\u2009234.50')).toEqual([]);
    expect(found("1'234.50")).toEqual([]);
    expect(found('$1,\n234.50')).toEqual([]);
    expect(found('$1,234.\n50')).toEqual([]);
    expect(found('234.50\u202f7')).toEqual([]);
  });

  it('reads full-width digits as the digits they show; other scripts next to a number spoil it', () => {
    expect(found('\uff04\uff11,\uff12\uff13\uff14.\uff15\uff10')).toEqual(['123450']);
    expect(found('1\u0662\u0663.50')).toEqual([]);
  });
});

describe('amountsIn: a number a reader may read another way is not found', () => {
  it('a dash before the number, or a minus with a space after it, is doubtful (any dash, after a $ too)', () => {
    for (const dash of ['\u2010', '\u2011', '\u2012', '\u2013', '\u2014', '\u2015', '\ufe58', '\ufe63', '\u2e3a']) {
      expect(found(`Ending balance ${dash}$30.00`), dash).toEqual([]);
      expect(found(`Ending balance ${dash}30.00`), dash).toEqual([]);
      expect(found(`Ending balance $${dash}30.00`), dash).toEqual([]);
      expect(found(`Ending balance ${dash} $30.00`), dash).toEqual([]);
    }
    expect(found('Ending balance - $30.00')).toEqual([]);
    expect(found('Ending balance - 30.00')).toEqual([]);
    expect(found('Ending balance \u2212 30.00')).toEqual([]);
    expect(found('Ending balance \u2212 $30.00')).toEqual([]);
    expect(found('Ending balance $ -30.00')).toEqual([]);
    expect(found('Ending balance $- 30.00')).toEqual([]);
    expect(found('Ending balance -\n$30.00')).toEqual([]);
    expect(found('Between 10.00 - 30.00')).toEqual([]);
  });

  it('a bracket with a space inside is doubtful', () => {
    expect(found('Ending balance ( 30.00 )')).toEqual([]);
    expect(found('Ending balance ( 30.00)')).toEqual([]);
    expect(found('Ending balance ($ 30.00)')).toEqual([]);
    expect(found('Ending balance ( $30.00)')).toEqual([]);
    expect(found('Ending balance (30.00 )')).toEqual([]);
  });

  it('the sign forms it can read for sure still count, and a lone $ before a space is a dollar sign', () => {
    expect(found('Ending balance -$30.00, or $-30.00, or \u2212$30.00, or ($30.00)')).toEqual(['-3000']);
    expect(found('Ending balance $ 30.00')).toEqual(['3000']);
    expect(found('Ending balance $ 85')).toEqual(['8500']);
    expect(found('Ending balance: -30.00')).toEqual(['-3000']);
  });

  it('digits grouped by a plain space are one number: neither part is found', () => {
    expect(found('Balance 1 234.50 at close')).toEqual([]);
    expect(found('Balance $1 234.50 at close')).toEqual([]);
    expect(found('Balance 12 345 678.09')).toEqual([]);
    expect(found('Balance $1  234.50')).toEqual([]);
    expect(found('Balance $1 234')).toEqual([]);
    expect(found('Item 3\n234.50')).toEqual([]);
    expect(found('Balance as of 11/30 $2,000.00 and 3 $4.00')).toEqual(['200000', '400']);
  });

  it('only ASCII and full-width digits are read; a superscript, circled or fraction digit, or a combining mark, spoils the number', () => {
    expect(found('Deposits \u00b934.50 total')).toEqual([]);
    expect(found('Deposits 1,2\u00b334.50')).toEqual([]);
    expect(found('Total \u2460234.50')).toEqual([]);
    expect(found('Total 234.50\u2460')).toEqual([]);
    expect(found('Total \u00bd234.50 and 234.50\u00bc')).toEqual([]);
    expect(found('Total 1234.50\u0305')).toEqual([]);
    expect(found('Total $1234.\u030550')).toEqual([]);
    expect(found('Total \u03051234.50')).toEqual([]);
    expect(found('Total 1\u03362\u03363\u03364\u0336.\u03365\u03360\u0336')).toEqual([]);
    expect(found('Total $1\u0336,234.50')).toEqual([]);
    expect(found('Total \ud835\udfcf234.50')).toEqual([]);
    // Outside the first plane: no character is on an allow-list, so any one next to it spoils it (an emoji too).
    expect(found('Total \u{1d400}1234.50 and 1234.50\u{1d165} and \u{1e2ff}30.00 and \u{10ead}30.00')).toEqual([]);
    expect(found('Total \u{1f600}30.00')).toEqual([]);
    expect(found('Total \u0967234.50')).toEqual([]);
    expect(found('Total \uff11\uff12\uff13\uff14\uff0e\uff15\uff10 and \uff04\uff18\uff15 and \uff0d\uff04\uff13\uff10\uff0e\uff10\uff10')).toEqual(['-3000', '123450', '8500']);
  });

  it('another currency, a CR or DR after, a # before or a fraction slash next to it is doubtful', () => {
    for (const sign of ['\u20ac', '\u00a3', '\u00a5', '\u20b9', '\u00a2', '\ufe69']) {
      expect(found(`Ending balance ${sign}30.00`), sign).toEqual([]);
      expect(found(`Ending balance ${sign} 30.00`), sign).toEqual([]);
      expect(found(`Ending balance 30.00${sign}`), sign).toEqual([]);
      expect(found(`Ending balance 30.00 ${sign}`), sign).toEqual([]);
    }
    expect(found('Ending balance 30.00$')).toEqual([]);
    expect(found('Ending balance 30.00 CR and 40.00 dr and $50.00 Cr.')).toEqual([]);
    expect(found('Ending balance 30.00 credit')).toEqual([]);
    expect(found('Check #1234.50 and # 1234.50 and #$1234.50')).toEqual([]);
    expect(found('Deposits $1\u20444 and $1\u22154 and $1/4 and 3/$1.00 and 3\u2044$1.00')).toEqual([]);
    expect(found('Dues are $30.00/year')).toEqual([]);
    expect(found('Dues are $30.00 a year')).toEqual(['3000']);
  });

  it('a number with cents and no $ next to am or pm, or after "section" or \u00a7, is doubtful; with a $ it counts', () => {
    expect(found('We met at 10.30 am and left at 12.15pm, or 1.45 P.M., or 9.30 a.m.')).toEqual([]);
    expect(found('Under section 1.50, Section  12.31, sec. 2.10 and \u00a7 4.20 and \u00a74.25')).toEqual([]);
    expect(found('We paid $10.30 am rent, under section $1.50')).toEqual(['1030', '150']);
    expect(found('A rule 10.30 with no marker')).toEqual(['1030']);
    expect(found('The amazing 10.30 and the bisection 1.50')).toEqual(['1030', '150']);
  });
});

describe('amountsIn: allow-lists on both sides (fix round 2)', () => {
  // Marks a reader may take for a minus that are not dashes: never a positive "found", against the number or a space away.
  const MINUS_LIKE = ['\u02d7', '\u2796', '\u2043', '\u23af', '\u2500', '\u2053', '\u203e', '\u00af', '\ufe63', '\uff0d', '\u2010', '\u2011', '\u2015', '\u2e3a', '\ufe58', '\u1428', '\u30fc', '\u2cba', '\u{10191}', '\u{1f5d5}', '\u02c9', '\u2014'];
  it.each(MINUS_LIKE.map((m) => [`U+${m.codePointAt(0)!.toString(16).padStart(4, '0')}`, m]))('%s before an amount never reads as a plus', (_name, m) => {
    expect(found(`Ending balance ${m}$30.00 now`)).not.toContain('3000');
    expect(found(`Ending balance ${m}30.00 now`)).not.toContain('3000');
    expect(found(`Ending balance ${m} 30.00 now`)).not.toContain('3000');
    expect(found(`Ending balance ${m} $30.00 now`)).not.toContain('3000');
  });

  it('a minus-like mark in one node and the number in the next is read the same', () => {
    const via = (...parts: string[]) => [...amountsIn(minutesText([tree(para(...parts.map((p, i) => t(p, i % 2 === 1))))]))].map(String).sort();
    expect(via('End ', '-', '$30.00')).toEqual(['-3000']);
    expect(via('End ', '\u2013', '$30.00')).toEqual([]);
    expect(via('End ', '(', '30.00)')).toEqual(['-3000']);
    expect(via('End ', '\u02d7', '30.00')).toEqual([]);
  });

  it('every kind of space between digit groups: neither part is found', () => {
    for (const sp of ['\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005', '\u2006', '\u2007', '\u2008', '\u2009', '\u200a', '\u202f', '\u3000', '\u205f', '\u1680', '\t', '\n', '\u2028', '\u2029', '\u00a0', '\u000b', '\u000c', '\u0085', '\u180e', '\ufeff', '\u200b']) {
      const name = `U+${sp.codePointAt(0)!.toString(16)}`;
      expect(found(`Balance 1${sp}234.50 at close`), name).toEqual([]);
      expect(found(`Balance $1${sp}234.50 at close`), name).toEqual([]);
      // Through the minutes' text a character print drops (a control, an invisible one) is gone: the reader sees 1234.50.
      expect([...amountsIn(minutesText([tree(para(t(`Balance 1${sp}234.50 at close`)))]))], name).not.toContain(23450n);
    }
  });

  it('mixed full-width, foreign digits and a lone surrogate', () => {
    expect(found('End \uff0d30.00')).toEqual(['-3000']);
    expect(found('End 1\uff0c234.50')).toEqual(['123450']);
    expect(found('End 3\u00b9.00')).toEqual([]);
    expect(found('End \u{1d7d1}30.00 and 1,\u{1d7d0}34.50')).toEqual([]);
    expect(found('End 1\ufe0f\u20e3234.50')).toEqual([]);
    expect(found('End \ud83530.00')).toEqual([]);
  });

  it('a word before or after: minus, less, negative, credit, debit or a currency code but USD make it doubtful', () => {
    for (const word of ['minus', 'Less', 'NEGATIVE', 'credit', 'debit', 'EUR', 'gbp', 'CAD', 'JPY']) {
      expect(found(`End ${word} $30.00 now`), word).toEqual([]);
      expect(found(`End ${word} 30.00 now`), word).toEqual([]);
      expect(found(`End $30.00 ${word} now`), word).toEqual([]);
      expect(found(`End 30.00 ${word}.`), word).toEqual([]);
      expect(found(`End ${word}: $30.00 now`), word).toEqual([]);
    }
    expect(found('End USD 30.00, or 30.00 usd, or $30.00 dollars, or 40.00 Dollars.')).toEqual(['3000', '4000']);
    expect(found('The lessee paid $30.00 and the debitor 40.00 in credits')).toEqual(['3000', '4000']);
  });

  it('anything but the listed punctuation right before or after is doubtful; the accept forms all still count', () => {
    expect(found('End 30.00 -')).toEqual([]);
    expect(found('End #30.00, @30.00, *30.00, ~30.00, ^30.00, 30.00*, 30.00~, 30.00]')).toEqual([]);
    expect(found('Paid (total $30.00) in full')).toEqual([]);
    expect(found('Beginning $1,234.50, then 1,234.50; also 1234.50: (1,234.50) and -1,234.50 and \u22121,234.50 and $1,234!')).toEqual(['-123450', '123400', '123450']);
    expect(found('\u201c$30.00\u201d, \u2018$40.00\u2019 and "$50.00"? Yes: $60.00!')).toEqual(['3000', '4000', '5000', '6000']);
    expect(found('$1.00\n-$2.00\n$3.00 (see note)')).toEqual(['-200', '100', '300']);
  });
});

describe('minutesText: what the minutes print, as one text', () => {
  it('joins an amount split across bold and plain text, and links', () => {
    const minutes = tree(para(t('Deposits were $1,'), t('234', true), t('.50.')), para({ type: 'link', href: 'https://example.org', children: [t('$200.00')] }));
    expect([...amountsIn(minutesText([minutes]))].map(String).sort()).toEqual(['123450', '20000']);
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
    expect([...amountsIn(minutesText([minutes]))].map(String).sort()).toEqual(['100', '200', '300', '400', '500', '600']);
  });

  it('a withheld passage splits the text around it: the two halves never join into an amount', () => {
    expect([...amountsIn(minutesText([tree(para(t('$1,'), { type: 'redacted' }, t('234.50')))]))]).toEqual([]);
  });

  it('drops invisible characters as print does, so what shows is what is read', () => {
    expect([...amountsIn(minutesText([tree(para(t('$1,2\u200b34.50')))]))].map(String)).toEqual(['123450']);
    expect([...amountsIn(minutesText([tree(para(t('$1,234\u00ad.50')))]))].map(String)).toEqual(['123450']);
  });

  it('skips a paragraph with a direction override: its order on screen is not its order in the text', () => {
    expect([...amountsIn(minutesText([tree(para(t('\u202e05.432,1$')))]))]).toEqual([]);
    expect([...amountsIn(minutesText([tree(para(t('\u2067$1,234.50\u2069')))]))]).toEqual([]);
    expect([...amountsIn(minutesText([tree(para(t('ok $2.00')), para(t('\u202a$1.00\u202c')))]))].map(String)).toEqual(['200']);
  });

  it('several minutes pieces read as one, each block apart', () => {
    expect([...amountsIn(minutesText([tree(para(t('$1,'))), tree(para(t('234.50')))]))]).toEqual([]);
    expect([...amountsIn(minutesText([tree(para(t('$1.00'))), tree(para(t('$2.00')))]))].map(String).sort()).toEqual(['100', '200']);
  });
});

describe('findAmounts', () => {
  it('says found or not found for each amount, by its sign too', () => {
    const text = 'Beginning $1,000.00; deposits 234.50; checks $34.50; ending ($30.00).';
    expect(findAmounts(text, { beginning: 100000n, deposits: 23450n, checks: 3450n, ending: -3000n })).toEqual({ beginning: true, deposits: true, checks: true, ending: true });
    expect(findAmounts(text, { beginning: -100000n, deposits: 23451n, checks: 3450n, ending: 3000n })).toEqual({ beginning: false, deposits: false, checks: true, ending: false });
  });
});
