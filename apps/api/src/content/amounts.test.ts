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
