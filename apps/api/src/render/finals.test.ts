import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
// NEWS-RENDER R5b-1: the gate's quotes for each final (finalQuotes) and the renderer's size check (fitsRenderer), on
// made-up inputs. The live paths (the freeze, the keeper, the reads) are test/render/finals*.test.ts.
import { describe, expect, it } from 'vitest';
import { MIN_LETTERS, QUOTE_RUN, TEMPLATE_TEXT, finalQuotes, fitsRenderer, money, printedTexts } from './finals.js';
import type { IssueRenderInput } from './issue-input.js';

const tree = (...lines: string[]) => ({ blocks: lines.map((line) => ({ type: 'paragraph', children: [{ type: 'text', text: line }] })) });
const input = (audience: 'members' | 'public', pieces: Array<[string, string[]]>, extra: Partial<IssueRenderInput> = {}): IssueRenderInput =>
  ({
    schema: 'issue-render/1',
    audience,
    edition: { masthead: 'Pensa Mensa', title: 'Made-up Issue', volume: 1, issueNumber: 1, calendarMonths: [], mastheadImage: null },
    standing: [{ section: 'cover', position: 1, size: 'normal', pictures: [], tree: tree('A standing page every issue prints.') }],
    offices: [{ title: 'President', holders: ['Quill Ambersmith'] }],
    pieces: pieces.map(([title, lines], i) => ({ section: 'article', position: i + 1, size: 'normal', title, pictures: [], tree: tree(...lines) })),
    treasurer: null,
    membership: null,
    events: [],
    puzzle: null,
    ballot: null,
    ...extra,
  }) as unknown as IssueRenderInput;

describe('printedTexts', () => {
  it('lists what a copy prints, block by block: the masthead, title and volume line, each box (a standing page has no title), each event (its time exact) and office', () => {
    const texts = printedTexts(
      input('members', [['A Piece', ['First line.', 'Second line.']]], {
        events: [{ date: '2099-02-03', time: '6:00 PM', title: 'Games Night', venue: 'The Copper Kettle', location: 'Fort Walton Beach', phone: '', url: '' }],
      }),
    );
    expect(texts.map((t) => [t.text, t.exact])).toEqual([
      ['Made-up Issue', false],
      ['Pensa Mensa', false],
      ['Volume 1, Issue 1', true],
      ['Pensa Mensa, Made-up Issue, Volume 1, Issue 1', false],
      ['A standing page every issue prints.', false],
      ['A Piece', false],
      ['First line.', false],
      ['Second line.', false],
      ['Games Night', false],
      ['6:00 PM', true],
      ['The Copper Kettle', false],
      ['Fort Walton Beach', false],
      ['President', false],
      ['Quill Ambersmith', false],
    ]);
  });
});

// Fix round 2 (RB-1, A31): prose is quoted per block as printed; the template's strings are classed, and drift fails.
describe('the template’s own text', () => {
  it('classes every string the template can print: what any copy carries, what only the members copy carries', () => {
    const source = readFileSync(fileURLToPath(new URL('../../render/issue.typ', import.meta.url)), 'utf8');
    const literals = [...source.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1] as string);
    const contents = [...source.matchAll(/\[([^\[\]#]*)\]/g)].map((m) => (m[1] as string).replaceAll('*', ''));
    const printable = [...new Set([...literals, ...contents].map((t) => t.trim()).filter((t) => /[A-Za-z]{2}/.test(t)))];
    const classed = new Set<string>([...TEMPLATE_TEXT.any, ...TEMPLATE_TEXT.members, ...TEMPLATE_TEXT.notPrinted]);
    expect(printable.filter((t) => !classed.has(t))).toEqual([]);
  });

  it('quotes a members-only paragraph whole, as printed, never a run of it alone; a link’s target and a picture’s alt apart', () => {
    const members = input('members', [['Party', []]]);
    (members.pieces[0] as unknown as { tree: unknown }).tree = {
      blocks: [
        { type: 'paragraph', children: [{ type: 'text', text: 'Join the ' }, { type: 'text', text: 'Northwest Florida Mensa', bold: true }, { type: 'link', href: 'https://example.com/party', children: [{ type: 'text', text: ' party' }] }, { type: 'text', text: ' tonight.' }] },
        { type: 'image', fileId: 'x', alt: 'The Larchmont clubhouse at dusk' },
      ],
    };
    const quotes = finalQuotes({ members, public: input('public', []) }, { members: [], public: [] }).public;
    expect(quotes).toContain('Join the Northwest Florida Mensa party tonight.');
    expect(quotes).toContain('https://example.com/party');
    expect(quotes).toContain('The Larchmont clubhouse at dusk');
    expect(quotes).not.toContain('Northwest Florida Mensa');
  });

  it('drops a members-only text the public copy carries: its own text, the template’s, its metadata', () => {
    const members = input('members', [['Executive Committee', ['Northwest Florida Mensa', 'Made-up Issue']]]);
    expect(finalQuotes({ members, public: input('public', []) }, { members: [], public: [] }).public).toEqual([]);
  });
});

describe('money', () => {
  it('prints cents as the template does: grouped dollars, two decimals, below zero in parentheses', () => {
    expect([money(0), money(7), money(123456), money(9876543), money(-99993)]).toEqual(['0.00', '0.07', '1,234.56', '98,765.43', '(999.93)']);
  });
});

describe('finalQuotes', () => {
  const members = input('members', [
    ['Harbor Notes', ['The harbor opens at noon.', 'Members-only: the Wrenfield dock code.']],
    ['Members Corner', ['The Larkspur hall booking is members only.']],
  ]);
  const pub = input('public', [['Harbor Notes', ['The harbor opens at noon.']]]);

  it('gives the public final the members copy’s lines it does not print, and every mark passage withheld from each copy', () => {
    const quotes = finalQuotes({ members, public: pub }, { members: ['Marked for members'], public: ['Marked for the public'] });
    expect(quotes.public).toEqual(['Marked for the public', 'Members-only: the Wrenfield dock code.', 'Members Corner', 'The Larkspur hall booking is members only.']);
    expect(quotes.members).toEqual(['Marked for members']);
  });

  it('drops any quote the copy itself prints (folded as the gate folds), a short run, and a blank passage', () => {
    const quotes = finalQuotes({ members, public: pub }, { members: ['  ', 'THE HARBOR OPENS AT NOON'], public: ['the harbor opens'] });
    expect(quotes.members).toEqual([]);
    expect(quotes.public).not.toContain('the harbor opens');
    const short = input('members', [['Tiny', ['Bo Li']]]);
    expect(finalQuotes({ members: short, public: input('public', []) }, { members: [], public: [] }).public).toEqual([]);
    expect(MIN_LETTERS).toBe(8);
  });

  it('cuts a long line into runs of at most QUOTE_RUN characters, at spaces where it can, and a long word where it cannot', () => {
    const spaced = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const unbroken = 'x'.repeat(450);
    const quotes = finalQuotes({ members: input('members', [['Long Piece Title', [spaced, unbroken]]]), public: input('public', []) }, { members: [], public: [] }).public;
    for (const quote of quotes) expect(quote.length).toBeLessThanOrEqual(QUOTE_RUN);
    expect(quotes.filter((q) => q.startsWith('word')).join(' ')).toBe(spaced);
    // Two equal runs are one quote.
    expect(quotes.filter((q) => q.startsWith('x'))).toEqual(['x'.repeat(200), 'x'.repeat(50)]);
  });

  it('quotes a members-only URL whole, cut at 2,000 characters (the gate’s cap on a quote)', () => {
    const url = `https://example.com/${'p'.repeat(3000)}`;
    const members = input('members', [['Linked', []]]);
    (members.pieces[0] as unknown as { tree: unknown }).tree = { blocks: [{ type: 'paragraph', children: [{ type: 'link', href: url, children: [{ type: 'text', text: 'the map' }] }] }] };
    const quotes = finalQuotes({ members, public: input('public', []) }, { members: [], public: [] }).public;
    expect(quotes).toContain(url.slice(0, 2000));
  });

  it('keeps at most 4096 quotes (the gate’s own cap)', () => {
    const many = Array.from({ length: 5000 }, (_, i) => `Made-up members line number ${i}`);
    expect(finalQuotes({ members: input('members', [['Many', many]]), public: input('public', []) }, { members: [], public: [] }).public).toHaveLength(4096);
  });
});

describe('fitsRenderer', () => {
  it('is true for an input the renderer can be sent, false past the protocol’s caps, and lets any other error through', () => {
    const base = { creationSeconds: 1, images: [] };
    expect(fitsRenderer({ ...base, input: input('public', [['A', ['Fits.']]]) })).toBe(true);
    expect(fitsRenderer({ ...base, input: input('public', [['A', ['y'.repeat(5 * 1024 * 1024)]]]) })).toBe(false);
    expect(() => fitsRenderer({ ...base, images: null as unknown as [], input: input('public', []) })).toThrow(TypeError);
  });
});
