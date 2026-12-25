// NEWS-RENDER R0: what the renderer accepts (issue-render/1, R0's fields), and what it hands the template.
import { describe, expect, it } from 'vitest';
import { MASTHEAD_ID, PHOTO_ID, images, para, solidPng, syntheticEdition, text, tree } from '../../test/render/fixture.js';
import { loadCoverage } from './fonts.js';
import { LONG_WORD, MAX_QUOTE_DEPTH, RenderInputError, RenderLimitError, forPrint, prepareIssue } from './prepare.js';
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

describe('prepareIssue: its time counts inside the render\u2019s 20 s (S1)', () => {
  const withHolder = (holder: string): Json => edition((e) => ((e['offices'] as Json[])[0] = { title: 'President', holders: [holder] }));

  it('stops with RenderLimitError once the clock passes the deadline, and not before', () => {
    let t = 0;
    const clock = () => (t += 1);
    expect(() => prepareIssue(withHolder('x'.repeat(20_000)), { coverage, images: images(), deadline: 1_000_000, now: clock })).not.toThrow();
    expect(t).toBeGreaterThan(0);
    t = 0;
    expect(() => prepareIssue(withHolder('x'.repeat(20_000)), { coverage, images: images(), deadline: 1, now: clock })).toThrow(RenderLimitError);
  });

  it('looks at the clock inside one long string too, every few thousand characters', () => {
    let reads = 0;
    expect(() => prepareIssue(withHolder('\u0780'.repeat(100_000)), { coverage, images: images(), deadline: 1_000_000, now: () => (reads++, 0) })).not.toThrow();
    expect(reads).toBeGreaterThanOrEqual(20);
  });

  it('prints text composed (NFC): Typst can double a cluster of a letter and two marks it draws glyph by glyph', () => {
    expect(forPrint(coverage, 'Vi\u0065\u0302\u0323t a\u0302\u0323')).toBe('Vi\u1ec7t \u1ead');
  });

  it('builds a long marked string whole: 50,000 characters no font draws become 50,000 markers', () => {
    expect(forPrint(coverage, '\u0780'.repeat(50_000))).toBe('[U+0780]'.repeat(50_000));
  });
});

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
    ['an unknown section (R3a)', () => edition((e) => (firstPiece(e)['section'] = 'sidebar')), '$.pieces[0].section'],
    ['the back for a piece (R3a: standing boxes only)', () => edition((e) => (firstPiece(e)['section'] = 'back')), '$.pieces[0].section'],
    ['a piece with no position (R3a)', () => edition((e) => delete firstPiece(e)['position']), '$.pieces[0].position'],
    ['a position 0 (R3a)', () => edition((e) => (firstPiece(e)['position'] = 0)), '$.pieces[0].position'],
    ['a position past 9999 (R3a)', () => edition((e) => (firstPiece(e)['position'] = 10_000)), '$.pieces[0].position'],
    ['an unknown size (R3a)', () => edition((e) => (firstPiece(e)['size'] = 'huge')), '$.pieces[0].size'],
    ['a standing box in the front section (R3a)', () => edition((e) => ((e['standing'] as Json[])[0] = { ...(e['standing'] as Json[])[0], section: 'front' })), '$.standing[0].section'],
    ['a standing box with a title (R3a)', () => edition((e) => ((e['standing'] as Json[])[0] = { ...(e['standing'] as Json[])[0], title: 'x' })), '$.standing[0].title'],
    ['a treasurer table with no section (R3a)', () => edition((e) => delete (e['treasurer'] as Json)['section']), '$.treasurer.section'],
    ['a negative membership count (R3a)', () => edition((e) => ((e['membership'] as Json)['exited'] = -1)), '$.membership.exited'],
    ['a membership note (R3a, S12: none)', () => edition((e) => ((e['membership'] as Json)['note'] = 'x')), '$.membership.note'],
    ['the treasurer table in a public input (R3a, D5)', () => edition((e) => {
      e['audience'] = 'public';
      e['membership'] = null;
    }), '$.treasurer'],
    ['the membership table in a public input (R3a, D5)', () => edition((e) => {
      e['audience'] = 'public';
      e['treasurer'] = null;
    }), '$.membership'],
    ['an outline flag that is not a boolean (R1)', () => edition((e) => (firstPiece(e)['outline'] = 'yes')), '$.pieces[0].outline'],
    ['a holder that is not a string', () => edition((e) => ((e['offices'] as Json[])[0] = { title: 'President', holders: [3] })), '$.offices[0].holders[0]'],
    ['an impossible date', () => edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], date: '2099-02-30' })), '$.events[0].date'],
    ['a fractional amount', () => edition((e) => ((e['treasurer'] as Json)['depositsCents'] = 0.5)), '$.treasurer.depositsCents'],
    ['an extra field', () => edition((e) => (e['script'] = 'x')), '$.script'],
    ['an extra field with a 2,100-character name: only its first 64 are named (N4)', () => edition((e) => (e['K'.repeat(2100)] = 1)), `$.${'K'.repeat(64)}`],
    ['a tree nested 200,000 deep, before the tree normaliser sees it (N5)', () => edition((e) => {
      let deep: unknown = [];
      for (let i = 0; i < 200_000; i++) deep = [deep];
      firstPiece(e)['tree'] = { blocks: deep };
    }), '$.pieces[0].tree'],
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

  it('takes a piece as an outline (R1: minutes) only when it says so', () => {
    const out = prepare(edition((e) => (firstPiece(e)['outline'] = true)));
    expect((out.data['pieces'] as Json[]).map((p) => p['outline'])).toEqual([true, false, false, false]);
  });

  it('takes a missing treasurer, membership, puzzle, ballot and masthead image as none', () => {
    const out = prepare(
      edition((e) => {
        e['treasurer'] = null;
        delete e['membership'];
        e['puzzle'] = null;
        e['ballot'] = null;
        (e['edition'] as Json)['mastheadImage'] = null;
      }),
    );
    expect(out.data['treasurer']).toBeNull();
    expect(out.data['membership']).toBeNull();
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
    expect(forPrint(coverage, typed)).toBe('\u{1f469}\u200d\u{1f467} \u2764\ufe0f [U+4E2D][U+0301] \u00e9 a\u200db [U+1F989][U+0301] [U+4E2D][U+6F22]');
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

describe('prepareIssue: a picture is drawn only where its owning piece names it (R5a, A14 PIC-PER-PIECE)', () => {
  const pictureOf = (fileId: string): Json => ({ type: 'image', fileId, alt: 'A made-up picture' });
  const drawn = (out: ReturnType<typeof prepare>, at: 'pieces' | 'standing', index: number): string[] =>
    ((((out.data[at] as Json[])[index] as Json)['tree'] as Json)['blocks'] as Json[]).filter((b) => b['type'] === 'image').map((b) => b['fileId'] as string);

  it('draws a given picture in the piece that lists it, and refuses it in a piece that names it without owning it', () => {
    const out = prepare(
      edition((e) => {
        const pieces = e['pieces'] as Json[];
        (pieces[1] as Json)['tree'] = tree(para(text('Borrowing the report’s photo:')), pictureOf(PHOTO_ID));
        (pieces[2] as Json)['pictures'] = [MASTHEAD_ID];
        (pieces[2] as Json)['tree'] = tree(pictureOf(PHOTO_ID), pictureOf(MASTHEAD_ID));
      }),
    );
    expect(drawn(out, 'pieces', 0)).toEqual([PHOTO_ID]);
    expect(drawn(out, 'pieces', 1)).toEqual([]);
    expect(drawn(out, 'pieces', 2)).toEqual([MASTHEAD_ID]);
    expect(out.warnings).toEqual([{ code: 'image-refused', count: 2 }]);
  });

  it('draws nothing for a piece that lists no pictures, or lists one it was not given', () => {
    const out = prepare(
      edition((e) => {
        delete firstPiece(e)['pictures'];
        ((e['pieces'] as Json[])[1] as Json)['pictures'] = ['11111111-2222-4333-8444-555555555555'];
        ((e['pieces'] as Json[])[1] as Json)['tree'] = tree(pictureOf('11111111-2222-4333-8444-555555555555'));
      }),
    );
    expect(drawn(out, 'pieces', 0)).toEqual([]);
    expect(drawn(out, 'pieces', 1)).toEqual([]);
    expect(out.warnings).toEqual([{ code: 'image-refused', count: 2 }]);
  });

  it('keeps the rule on the standing pages and the puzzle', () => {
    const out = prepare(
      edition((e) => {
        e['standing'] = [
          { section: 'cover', position: 1, size: 'normal', tree: tree(pictureOf(PHOTO_ID)) },
          { section: 'back', position: 1, size: 'normal', tree: tree(pictureOf(PHOTO_ID)), pictures: [PHOTO_ID] },
        ];
        e['puzzle'] = { tree: tree(pictureOf(PHOTO_ID)) };
      }),
    );
    expect(drawn(out, 'standing', 0)).toEqual([]);
    expect(drawn(out, 'standing', 1)).toEqual([PHOTO_ID]);
    expect((((out.data['puzzle'] as Json)['tree'] as Json)['blocks'] as Json[]).length).toBe(0);
    expect(out.warnings).toEqual([{ code: 'image-refused', count: 2 }]);
  });

  it.each([
    ['not a list', 'x', '$.pieces[0].pictures'],
    ['an id that is not a uuid', ['../issue.json'], '$.pieces[0].pictures[0]'],
    ['more than 64', Array.from({ length: 65 }, () => PHOTO_ID), '$.pieces[0].pictures'],
  ])('refuses pictures that are %s', (_why, pictures, where) => {
    expect(() => prepare(edition((e) => (firstPiece(e)['pictures'] = pictures)))).toThrow(`issue-render input refused at ${where}`);
  });
});

describe('prepareIssue: a proof before the volume and issue are set (R5a, A12)', () => {
  it('takes a null volume and issue number, and still refuses 0', () => {
    const out = prepare(edition((e) => Object.assign(e['edition'] as Json, { volume: null, issueNumber: null })));
    expect(out.data['edition']).toMatchObject({ volume: null, issueNumber: null });
    expect(() => prepare(edition((e) => ((e['edition'] as Json)['volume'] = 0)))).toThrow('issue-render input refused at $.edition.volume');
    expect(() => prepare(edition((e) => ((e['edition'] as Json)['issueNumber'] = 0)))).toThrow('issue-render input refused at $.edition.issueNumber');
  });
});

describe('prepareIssue: long words (item 11)', () => {
  it('warns long-word for each word over LONG_WORD characters; the template breaks it, so nothing is lost', () => {
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text(`short ${'x'.repeat(LONG_WORD + 1)} and ${'y'.repeat(2000)}`))))));
    expect(out.warnings).toEqual([{ code: 'long-word', count: 2 }]);
    expect(prepare(edition((e) => (firstPiece(e)['tree'] = tree(para(text('x'.repeat(LONG_WORD))))))).warnings).toEqual([]);
  });
});

describe('prepareIssue: the titles set as headings keep their stored caps (S4)', () => {
  const cases: Array<[string, number, (e: Json, v: string) => void, string]> = [
    ['the masthead', 120, (e, v) => ((e['edition'] as Json)['masthead'] = v), '$.edition.masthead'],
    ['the edition title', 120, (e, v) => ((e['edition'] as Json)['title'] = v), '$.edition.title'],
    ['a piece title', 200, (e, v) => (firstPiece(e)['title'] = v), '$.pieces[0].title'],
    ['the ballot title', 200, (e, v) => ((e['ballot'] as Json)['title'] = v), '$.ballot.title'],
  ];
  it.each(cases)('%s: %i characters print, one more is refused as input', (_name, cap, set, at) => {
    expect(() => prepare(edition((e) => set(e, 'x'.repeat(cap))))).not.toThrow();
    expect(() => prepare(edition((e) => set(e, 'x'.repeat(cap + 1))))).toThrow(new RenderInputError(at));
  });
  // The site's CHECKs count characters (Postgres length(): code points), so an emoji is one, not its two UTF-16 units.
  it.each(cases)('%s: counts characters as the database does: %i emoji print, one more is refused', (_name, cap, set, at) => {
    const emoji = '\u{1F600}';
    expect(() => prepare(edition((e) => set(e, emoji.repeat(cap))))).not.toThrow();
    expect(() => prepare(edition((e) => set(e, emoji.repeat(cap + 1))))).toThrow(new RenderInputError(at));
    expect(() => prepare(edition((e) => set(e, `${emoji.repeat(cap - 1)}xx`)))).toThrow(new RenderInputError(at));
  });
  it('refuses a title of millions of characters without counting them one by one', () => {
    expect(() => prepare(edition((e) => (firstPiece(e)['title'] = 'x'.repeat(3_000_000))))).toThrow(new RenderInputError('$.pieces[0].title'));
  });
});

describe('prepareIssue: nested quotes (S3)', () => {
  const nest = (n: number): Json => {
    let b: Json = para(text('DEEPQ'));
    for (let i = 0; i < n; i++) b = { type: 'quote', children: [b] };
    return b;
  };
  const depthOf = (b: Json): number => (b['type'] === 'quote' ? 1 + depthOf((b['children'] as Json[])[0] as Json) : 0);
  const first = (out: ReturnType<typeof prepare>) => ((((out.data['pieces'] as Json[])[0] as Json)['tree'] as Json)['blocks'] as Json[])[0] as Json;

  it('keeps quotes nested up to MAX_QUOTE_DEPTH (12) as they are', () => {
    expect(MAX_QUOTE_DEPTH).toBe(12);
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(nest(12)))));
    expect(depthOf(first(out))).toBe(12);
    expect(out.warnings).toEqual([]);
  });

  it('flattens the quotes past it into their parent, keeping the text, with a quote-depth warning', () => {
    // 23 quotes and the paragraph inside: the tree normaliser's MAX_DEPTH, 24.
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(nest(23)))));
    expect(depthOf(first(out))).toBe(12);
    expect(JSON.stringify(first(out))).toContain('DEEPQ');
    expect(out.warnings).toEqual([{ code: 'quote-depth', count: 11 }]);
  });
});

describe('prepareIssue: links and urls', () => {
  const withUrl = (url: string) => prepare(edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], url })));
  const eventOf = (out: ReturnType<typeof prepare>) => (out.data['events'] as Json[])[0] as Json;

  it('keeps an event url only when it is https, so the template links and prints nothing else', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'mailto:a@example.org', ' https://a.example/', 'https://', '']) {
      expect(eventOf(withUrl(url)), url).toMatchObject({ url: '', urlText: '' });
    }
  });

  it('prints an event url through forPrint, and links its percent-encoded form (S2): the ja.wikipedia case renders', () => {
    const out = withUrl('https://ja.wikipedia.org/wiki/\u6f22\u5b57');
    expect(eventOf(out)).toMatchObject({ url: 'https://ja.wikipedia.org/wiki/%E6%BC%A2%E5%AD%97', urlText: 'https://ja.wikipedia.org/wiki/[U+6F22][U+5B57]' });
    expect(out.warnings).toEqual([{ code: 'glyph-missing', count: 2, detail: 'U+5B57 U+6F22' }]);
  });

  it('never puts a control, a bidi character or non-ASCII in a link target, nor a control or bidi override in its text', () => {
    const out = withUrl('https://a.example/\u0001x\u202ey\u00e9');
    expect(eventOf(out)).toMatchObject({ url: 'https://a.example/%01x%E2%80%AEy%C3%A9', urlText: 'https://a.example/xy\u00e9' });
    const idn = withUrl('https://\u4f8b\u3048.jp/');
    expect(eventOf(idn)['url']).toBe('https://xn--r8jz45g.jp/');
  });

  it("prints a link to the group's earlier site as its words and the address, and an event's address there only when no place is named", () => {
    const old = 'https://nwflorida.us/news';
    const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para({ type: 'link', href: old, children: [text('here')] })))));
    const printed = JSON.stringify(out.data['pieces']);
    expect(printed).toContain(` (${old})`);
    expect(printed).not.toContain('"href"');
    const at = (place: Json) => eventOf(prepare(edition((e) => ((e['events'] as Json[])[0] = { ...(e['events'] as Json[])[0], url: old, venue: '', location: '', ...place }))));
    expect(at({})).toMatchObject({ url: '', urlText: old });
    expect(at({ venue: 'Example Cafe' })).toMatchObject({ url: '', urlText: '' });
    expect(at({ location: 'Walton' })).toMatchObject({ url: '', urlText: '' });
  });

  it('links a tree link to its percent-encoded form, or to nothing', () => {
    const linked = (href: string) => {
      const out = prepare(edition((e) => (firstPiece(e)['tree'] = tree(para({ type: 'link', href, children: [text('here')] })))));
      return ((((out.data['pieces'] as Json[])[0] as Json)['tree'] as Json)['blocks'] as Json[])[0] as Json;
    };
    expect((linked('https://a.example/\u00e9\u202e')['children'] as Json[])[0]).toMatchObject({ type: 'link', href: 'https://a.example/%C3%A9%E2%80%AE' });
    expect((linked('mailto:a@example.org?body=%0A')['children'] as Json[])[0]).toMatchObject({ type: 'link', href: 'mailto:a@example.org?body=%0A' });
    expect((linked('https://[x/')['children'] as Json[])[0]).toMatchObject({ type: 'link', href: '' });
  });
});
