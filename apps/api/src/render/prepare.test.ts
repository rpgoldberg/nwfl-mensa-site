// NEWS-RENDER R0: what the renderer accepts (issue-render/1, R0's fields), and what it hands the template.
import { describe, expect, it } from 'vitest';
import { MASTHEAD_ID, PHOTO_ID, images, para, solidPng, syntheticEdition, text, tree } from '../../test/render/fixture.js';
import { loadCoverage } from './fonts.js';
import { LONG_WORD, RenderInputError, forPrint, prepareIssue } from './prepare.js';
import { THEME } from './theme.js';

const coverage = loadCoverage();
type Json = Record<string, unknown>;
const prepare = (input: unknown, imgs = images()) => prepareIssue(input, { coverage, images: imgs });
const edition = (patch: (e: Json) => void): Json => {
  const e = syntheticEdition();
  patch(e);
  return e;
};
const firstPiece = (e: Json): Json => (e['pieces'] as Json[])[0] as Json;

describe('prepareIssue: the input', () => {
  it('accepts the synthetic edition, with no warning, and hands the template the theme and the images it may draw', () => {
    const out = prepare(syntheticEdition());
    expect(out.warnings).toEqual([]);
    expect(out.data['theme']).toEqual(THEME);
    expect(out.data['images']).toEqual([MASTHEAD_ID, PHOTO_ID].sort());
    expect([...out.images.keys()].sort()).toEqual([MASTHEAD_ID, PHOTO_ID].sort());
    expect((out.data['edition'] as Json)['title']).toBe('February-March 2099');
  });

  it.each([
    ['not an object', () => 'x', '$'],
    ['another schema', () => edition((e) => (e['schema'] = 'issue-render/0')), '$.schema'],
    ['another audience', () => edition((e) => (e['audience'] = 'officers')), '$.audience'],
    ['a fractional volume', () => edition((e) => ((e['edition'] as Json)['volume'] = 1.5)), '$.edition.volume'],
    ['a month 13', () => edition((e) => ((e['edition'] as Json)['calendarMonths'] = [{ year: 2099, month: 13 }])), '$.edition.calendarMonths[0].month'],
    ['four calendar months', () => edition((e) => ((e['edition'] as Json)['calendarMonths'] = Array.from({ length: 4 }, () => ({ year: 2099, month: 1 })))), '$.edition.calendarMonths'],
    ['a masthead image that is not a string', () => edition((e) => ((e['edition'] as Json)['mastheadImage'] = 7)), '$.edition.mastheadImage'],
    ['an unknown slot', () => edition((e) => (firstPiece(e)['slot'] = 'sidebar')), '$.pieces[0].slot'],
    ['a holder that is not a string', () => edition((e) => ((e['offices'] as Json[])[0] = { title: 'President', holders: [3] })), '$.offices[0].holders[0]'],
    ['an impossible date', () => edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], date: '2099-02-30' })), '$.events[0].date'],
    ['a fractional amount', () => edition((e) => ((e['treasurer'] as Json)['depositsCents'] = 0.5)), '$.treasurer.depositsCents'],
    ['an extra field', () => edition((e) => (e['script'] = 'x')), '$.script'],
    ['an extra field in an event', () => edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], html: 'x' })), '$.events[0].html'],
    ['a ballot row with no name field', () => edition((e) => ((e['ballot'] as Json)['rows'] = [{ position: 'President' }])), '$.ballot.rows[0].name'],
    ['a string over the cap', () => edition((e) => ((e['edition'] as Json)['title'] = 'x'.repeat(100_001))), '$.edition.title'],
    ['too many events', () => edition((e) => (e['events'] = Array.from({ length: 20_001 }, () => (e['events'] as Json[])[0]))), '$.events'],
  ])('refuses %s, naming where and never what', (_name, make, where) => {
    let error: unknown;
    try {
      prepare(make());
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(RenderInputError);
    expect((error as Error).message).toBe(`issue-render input refused at ${where}`);
  });

  it('takes a missing treasurer, puzzle, ballot and masthead image as none', () => {
    const out = prepare(
      edition((e) => {
        e['treasurer'] = null;
        e['puzzle'] = null;
        e['ballot'] = null;
        (e['edition'] as Json)['mastheadImage'] = null;
      }),
    );
    expect(out.data['treasurer']).toBeNull();
    expect((out.data['edition'] as Json)['mastheadImage']).toBeNull();
  });

  it('rebuilds every tree through the site’s own normaliser: an unknown node becomes the placeholder', () => {
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree({ type: 'script', text: 'x' }))));
    expect((((out.data['pieces'] as Json[])[0] as Json)['tree'] as Json)['blocks']).toEqual([{ type: 'redacted' }]);
  });
});

describe('prepareIssue: the normalisation (item 1)', () => {
  it('removes controls and bidi controls from every printed string, and from alt text', () => {
    const out = prepare(
      edition((e) => {
        (e['offices'] as Json[])[0] = { title: 'Pres\u0007ident', holders: ['Quill\u202e Ambersmith'] };
        firstPiece(e)['tree'] = tree(para(text('a\u0000b\u2066c')), { type: 'image', fileId: PHOTO_ID, alt: 'blue\u202e square' });
      }),
    );
    expect((out.data['offices'] as Json[])[0]).toEqual({ title: 'President', holders: ['Quill Ambersmith'] });
    const blocks = (((out.data['pieces'] as Json[])[0] as Json)['tree'] as Json)['blocks'] as Json[];
    expect(((blocks[0] as Json)['children'] as Json[])[0]).toMatchObject({ text: 'abc' });
    expect(blocks[1]).toMatchObject({ alt: 'blue square' });
  });
});

describe('prepareIssue: glyphs no shipped font has (item 10)', () => {
  it('prints a visible marker for each, and names them in a glyph-missing warning', () => {
    const out = prepare(edition((e) => ((e['offices'] as Json[])[0] = { title: 'President', holders: ['Kanji \u6f22 \u4e2d, owl \u{1f989}'] })));
    expect((out.data['offices'] as Json[])[0]).toEqual({ title: 'President', holders: ['Kanji [U+6F22] [U+4E2D], owl \u{1f989}'] });
    expect(out.warnings).toEqual([{ code: 'glyph-missing', count: 2, detail: 'U+4E2D U+6F22' }]);
  });

  it('counts each character once however often it appears, and lists at most 20', () => {
    const many = Array.from({ length: 30 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text(`${many}${many}`))))));
    expect(out.warnings[0]?.count).toBe(30);
    expect(out.warnings[0]?.detail?.split(' ')).toHaveLength(21);
    expect(out.warnings[0]?.detail).toMatch(/ \.\.\.$/);
  });

  it('forPrint: normalises, then marks what no font draws', () => {
    expect(forPrint(coverage, 'a\u202e\u6f22b\ufeff')).toBe('a[U+6F22]b');
  });

  it('forPrint: marks a cluster from its first missing character on, dropping its joiners and variation selectors', () => {
    const typed = '\u{1f469}\u200d\u{1f467} \u2764\ufe0f \u4e2d\u0301 e\u0301 a\u200db \u{1f989}\u0301 \u4e2d\u200d\u6f22';
    expect(forPrint(coverage, typed)).toBe('\u{1f469}\u200d\u{1f467} \u2764\ufe0f [U+4E2D][U+0301] e\u0301 a\u200db [U+1F989][U+0301] [U+4E2D][U+6F22]');
  });
});

describe('prepareIssue: images (item 3)', () => {
  it.each([
    ['a parent path', '../issue.json'],
    ['an absolute path', '/etc/passwd'],
    ['an id that is not a uuid', 'logo'],
    ['a uuid it was not given', '11111111-2222-4333-8444-555555555555'],
  ])('draws nothing for %s and warns image-refused', (_name, fileId) => {
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text('before')), { type: 'image', fileId, alt: 'x' }, para(text('after'))))));
    const blocks = (((out.data['pieces'] as Json[])[0] as Json)['tree'] as Json)['blocks'] as Json[];
    expect(blocks.map((b) => b['type'])).toEqual(['paragraph', 'paragraph']);
    expect(out.warnings).toEqual([{ code: 'image-refused', count: 1 }]);
  });

  it('refuses an image that is not a PNG (an SVG), one under a non-uuid id, and one over the size cap; a masthead naming one draws nothing', () => {
    const svg = { id: PHOTO_ID, bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>') };
    const odd = { id: '../x', bytes: solidPng(1, 1, [0, 0, 0]) };
    const huge = { id: MASTHEAD_ID, bytes: Buffer.concat([solidPng(1, 1, [0, 0, 0]), Buffer.alloc(8 * 1024 * 1024)]) };
    const out = prepare(syntheticEdition(), [svg, odd, huge]);
    expect(out.data['images']).toEqual([]);
    expect(out.images.size).toBe(0);
    expect((out.data['edition'] as Json)['mastheadImage']).toBeNull();
    expect(out.warnings).toEqual([{ code: 'image-refused', count: 2 }]);
  });

  it('refuses more than 64 images', () => {
    const many = Array.from({ length: 65 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, bytes: solidPng(1, 1, [0, 0, 0]) }));
    expect(() => prepare(syntheticEdition(), many)).toThrow('issue-render input refused at images');
  });
});

describe('prepareIssue: long words (item 11)', () => {
  it('warns long-word for each word over LONG_WORD characters; the template breaks it, so nothing is lost', () => {
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text(`short ${'x'.repeat(LONG_WORD + 1)} and ${'y'.repeat(2000)}`))))));
    expect(out.warnings).toEqual([{ code: 'long-word', count: 2 }]);
    expect(prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text('x'.repeat(LONG_WORD))))))).warnings).toEqual([]);
  });
});

describe('prepareIssue: links and urls', () => {
  it('keeps an event url only when it is https, so the template links nothing else', () => {
    const out = prepare(edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], url: 'file:///etc/passwd' })));
    expect((out.data['events'] as Json[])[0]).toMatchObject({ url: '' });
  });
});
