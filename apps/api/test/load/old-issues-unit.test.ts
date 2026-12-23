// The nwfl-issue/3 bundle, for the older issues, and what it says that /1 and /2 do not.
// Every rule here needs no database. Every person here is made up.
import { describe, expect, it } from 'vitest';
import { EXTRAS, issueContract } from '../../src/load/issue.js';
import { LoadError, NOTHING_CUT, NOTHING_TO_MARK, parseBundle } from '../../src/load/load.js';
import { type CutJson, LINKS, type V3Options, bundleJson, cutsHash, v3Json } from './bundle.js';

type Json = Record<string, unknown>;

/** The bundle's JSON with fields of one of its objects set, or taken out with undefined. */
function withIn(json: Json, at: string, fields: Json): Json {
  const copy = structuredClone(json);
  const target = at === '' ? copy : (copy[at] as Json);
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) delete target[key];
    else target[key] = value;
  }
  return copy;
}

const refusal = (json: Json): string => {
  try {
    parseBundle(json);
  } catch (error) {
    expect(error).toBeInstanceOf(LoadError);
    return (error as Error).message;
  }
  return 'not refused';
};

describe('the format nwfl-issue/3', () => {
  it('is read, with links or without them', async () => {
    expect(parseBundle(await v3Json())).toMatchObject({ format: 'nwfl-issue/3', issue: { period: '2015-03' }, office: 'editor' });
    expect(parseBundle(await v3Json()).links).toBeUndefined();
    expect(parseBundle(await v3Json({ links: LINKS })).links).toEqual(LINKS);
  });

  it('refuses links without their hash, and a hash without links', async () => {
    const json = await v3Json({ links: LINKS });
    expect(refusal(withIn(json, 'approval', { linksSha256: undefined }))).toMatch(/approval\.linksSha256 must be/);
    expect(refusal(withIn(json, '', { links: undefined }))).toBe('approval: unknown field linksSha256');
  });

  it('refuses the replacing fields of the earlier formats, which name one file only', async () => {
    const json = await v3Json();
    expect(refusal(withIn(json, 'approval', { revises: 'a'.repeat(64) }))).toBe('approval: unknown field revises');
  });

  it('leaves the earlier formats as they were: neither takes a field of this one', async () => {
    for (const format of ['nwfl-issue/1', 'nwfl-issue/2'] as const) {
      const json = await bundleJson({ format });
      expect(parseBundle(json).format).toBe(format);
      expect(refusal(withIn(json, '', { audience: 'members' }))).toBe('the bundle: unknown field audience');
      expect(refusal(withIn(json, 'issue', { months: 1 }))).toBe('issue: unknown field months');
      expect(refusal(withIn(json, 'approval', { nothingToMark: 'x' }))).toBe('approval: unknown field nothingToMark');
      expect(refusal(withIn(json, 'approval', { replaces: {} }))).toBe('approval: unknown field replaces');
    }
  });
});

describe('the period, volume, number and extras of an older issue', () => {
  const contract = async (options: V3Options) => issueContract(parseBundle(await v3Json(options)).issue);

  it('names a monthly issue by its one month, a two-month one as the earlier formats do', async () => {
    expect(await contract({ period: '2015-03' })).toEqual({ slug: 'pensa-mensa-2015-03', title: 'Pensa Mensa, March 2015', summary: '' });
    expect((await contract({ period: '2015-12' })).title).toBe('Pensa Mensa, December 2015');
    expect(await contract({ period: '2026-10', months: 2, volume: 30, number: 5 })).toEqual(issueContract({ period: '2026-10', volume: 30, number: 5 }));
    expect((await contract({ period: '2016-12', months: 2 })).title).toBe('Pensa Mensa, December 2016-January 2017');
  });

  it('gives the volume and the number as printed, each only where the issue has it', async () => {
    expect((await contract({ volume: 19, number: 3 })).summary).toBe('Volume 19, Number 3');
    expect((await contract({ volume: 19 })).summary).toBe('Volume 19');
    // A wrong number is shown as it was printed.
    expect((await contract({ number: 137 })).summary).toBe('Number 137');
  });

  it("gives a month's extras a title and an address of their own, which start as the month's issue does", async () => {
    expect(await contract({ extra: { kind: 'flyer' } })).toEqual({ slug: 'pensa-mensa-2015-03-flyer', title: 'Pensa Mensa, March 2015: Flyer', summary: '' });
    expect(await contract({ extra: { kind: 'flyer', n: 2 } })).toMatchObject({ slug: 'pensa-mensa-2015-03-flyer-2', title: 'Pensa Mensa, March 2015: Flyer 2' });
    expect(await contract({ months: 2, extra: { kind: 'special-edition' } })).toMatchObject({ slug: 'pensa-mensa-2015-03-special-edition', title: 'Pensa Mensa, March-April 2015: Special edition' });
    const slugs = new Set<string>();
    for (const kind of Object.keys(EXTRAS)) {
      const { slug } = await contract({ extra: { kind } });
      expect(slug).toMatch(/^pensa-mensa-2015-03-[a-z]+(-[a-z]+)*$/);
      slugs.add(slug);
    }
    expect(slugs.size).toBe(Object.keys(EXTRAS).length);
  });

  it.each([
    ['no months', { months: undefined }, 'issue.months must be a whole number from 1 to 2'],
    ['three months', { months: 3 }, 'issue.months must be a whole number from 1 to 2'],
    ['months in words', { months: '1' }, 'issue.months must be a whole number from 1 to 2'],
    ['a month that is not one', { period: '2015-13' }, 'issue.period must be the first month, YYYY-MM'],
    ['a volume of 0', { volume: 0 }, 'issue.volume must be a whole number from 1 to 999'],
    ['a null number', { number: null }, 'issue.number must be a whole number from 1 to 999'],
    ['a title', { title: 'Free text' }, 'issue: unknown field title'],
    ['an extra in words', { extra: 'flyer' }, 'issue.extra must be a JSON object'],
    ['an extra of no known kind', { extra: { kind: 'Pat at home' } }, /^issue\.extra\.kind must be one of calendar, /],
    ['an extra named like an own key of every object', { extra: { kind: 'constructor' } }, /^issue\.extra\.kind must be one of /],
    ['an extra with a title', { extra: { kind: 'flyer', title: 'x' } }, 'issue.extra: unknown field title'],
    ['a first extra that is counted, so an extra has one address', { extra: { kind: 'flyer', n: 1 } }, 'issue.extra.n must be a whole number from 2 to 9'],
    ['a tenth extra', { extra: { kind: 'flyer', n: 10 } }, 'issue.extra.n must be a whole number from 2 to 9'],
  ])('refuses %s', async (_label, fields, message) => {
    const said = refusal(withIn(await v3Json(), 'issue', fields));
    if (typeof message === 'string') expect(said).toBe(message);
    else expect(said).toMatch(message);
  });
});

describe('a bundle with nothing to mark', () => {
  it('is taken only when the approval says so in these words, and only with no marks', async () => {
    expect(NOTHING_TO_MARK).toBe('every page was read and nothing needs a mark');
    expect(parseBundle(await v3Json({ marks: [], nothingToMark: NOTHING_TO_MARK })).marks).toEqual([]);
    expect(refusal(await v3Json({ marks: [] }))).toBe(`the bundle has no marks: approval.nothingToMark must say "${NOTHING_TO_MARK}"`);
    for (const said of [true, '', null, 'nothing to mark', `${NOTHING_TO_MARK}.`]) expect(refusal(await v3Json({ marks: [], nothingToMark: said }))).toMatch(/^the bundle has no marks: approval\.nothingToMark must say /);
    expect(refusal(await v3Json({ nothingToMark: NOTHING_TO_MARK }))).toBe('approval.nothingToMark says there is nothing to mark, and the bundle has 4 marks');
  });

  it('still needs a list of marks, and its hash approved', async () => {
    const json = await v3Json({ marks: [], nothingToMark: NOTHING_TO_MARK });
    expect(refusal(withIn(json, '', { marks: undefined }))).toBe('marks must be a list');
    expect(refusal(withIn(json, 'approval', { marksSha256: 'a'.repeat(64) }))).toMatch(/^the marks are not the approved ones/);
  });

  it('is refused in the earlier formats, as ever', async () => {
    const json = await bundleJson({ marks: [] });
    expect(refusal(json)).toBe('the bundle has no marks: a public file is never loaded without them');
    expect(refusal(withIn(json, 'approval', { nothingToMark: NOTHING_TO_MARK }))).toBe('approval: unknown field nothingToMark');
  });
});

describe('an issue for members only', () => {
  it('has the members PDF alone, and says who it is for', async () => {
    const json = await v3Json({ audience: 'members' });
    const bundle = parseBundle(json);
    expect(bundle.audience).toBe('members');
    expect(bundle.pdfs.public).toBeUndefined();
    expect(Object.keys(bundle.pdfs)).toEqual(['members']);
    expect(parseBundle(await v3Json()).audience).toBe('everyone');
    expect(parseBundle(await bundleJson()).audience).toBe('everyone');
  });

  it('is refused with anything for the public in it, so neither kind is loaded as the other', async () => {
    const full = await v3Json();
    const members = await v3Json({ audience: 'members' });
    expect(refusal(withIn(full, '', { audience: undefined }))).toBe('audience must be everyone or members');
    expect(refusal(withIn(full, '', { audience: 'public' }))).toBe('audience must be everyone or members');
    expect(refusal(withIn(full, '', { audience: 'members' }))).toBe('the bundle: unknown field cuts');
    expect(refusal(withIn(full, '', { audience: 'members', cuts: undefined }))).toBe('approval: unknown field publicInputHash');
    expect(refusal(withIn(members, 'pdfs', { public: (full['pdfs'] as Json)['public'] }))).toBe('pdfs: unknown field public');
    expect(refusal(withIn(members, '', { audience: 'everyone' }))).toMatch(/^approval\.publicInputHash must be/);
    expect(refusal(withIn(full, 'pdfs', { public: undefined }))).toBe('pdfs.public must be a PDF in base64');
    // Links are approved for two files, and come with the full issue.
    expect(refusal(withIn(members, '', { links: { public: [], members: [] } }))).toBe('the bundle: unknown field links');
  });
});

describe('a bundle that replaces an issue (approval.replaces)', () => {
  const NAMED = { state: 'live', public: 'a'.repeat(64), members: 'b'.repeat(64) };

  it('names the state and the files of what it replaces, with the counts of marks', async () => {
    expect(parseBundle(await v3Json({ replaces: NAMED })).approval).toMatchObject({ replaces: NAMED, goneMarks: {}, notInPublic: {} });
    expect(parseBundle(await v3Json({ replaces: { ...NAMED, state: 'withdrawn' } })).approval.replaces?.state).toBe('withdrawn');
    const membersOnly = { state: NAMED.state, members: NAMED.members };
    expect(parseBundle(await v3Json({ replaces: membersOnly, notInPublic: { member_phone: 2 } })).approval).toMatchObject({ replaces: membersOnly, notInPublic: { member_phone: 2 } });
  });

  it.each([
    ['a hash alone', 'a'.repeat(64), 'approval.replaces must be a JSON object'],
    ['no state', { ...NAMED, state: undefined }, 'approval.replaces.state must be live or withdrawn'],
    ['another state', { ...NAMED, state: 'draft' }, 'approval.replaces.state must be live or withdrawn'],
    ['no members file', { ...NAMED, members: undefined }, 'approval.replaces.members must be 64 lower-case hex digits'],
    ['a public file that is null', { ...NAMED, public: null }, 'approval.replaces.public must be 64 lower-case hex digits'],
    ['a slug', { ...NAMED, slug: 'x' }, 'approval.replaces: unknown field slug'],
  ])('refuses %s', async (_label, replaces, message) => {
    const said = refusal(withIn(await v3Json({ replaces: NAMED }), 'approval', { replaces }));
    if (typeof message === 'string') expect(said).toBe(message);
    else expect(said).toMatch(message);
  });

  it('refuses the count of marks gone without it, and it without that count', async () => {
    expect(refusal(withIn(await v3Json({ replaces: NAMED }), 'approval', { replaces: undefined }))).toBe('approval: unknown field goneMarks');
    expect(refusal(withIn(await v3Json({ replaces: NAMED }), 'approval', { goneMarks: undefined }))).toBe('approval.goneMarks must be a JSON object');
    expect(refusal(await v3Json({ audience: 'members', notInPublic: {} }))).toBe('approval: unknown field notInPublic');
    expect(parseBundle(await v3Json({ notInPublic: { member_phone: 1 } })).approval).toMatchObject({ notInPublic: { member_phone: 1 } });
  });
});

describe('the cuts of a public PDF', () => {
  const CUTS: CutJson[] = [
    { page: 9, noWords: true },
    { page: 5, picture: 0 },
    { page: 3, start: 57, words: 120 },
    { page: 3, start: 0, words: 4 },
  ];
  /** The value the README gives, for whoever writes a bundle. */
  const HASH = '49d718f8b5f19c3d76e19cc8644c8dd465bafd47ec772216d3f51cb2b37b8c05';

  it('are read by page and place, with the hash the README shows, in any order', async () => {
    const { cuts, approval } = parseBundle(await v3Json({ cuts: CUTS, cutsSha256: HASH, captions: 2 }));
    expect(cuts).toEqual(CUTS);
    expect(approval).toMatchObject({ cutsSha256: HASH, captions: 2 });
    expect(cutsHash([...CUTS].reverse())).toBe(HASH);
    expect(parseBundle(await v3Json({ cuts: [...CUTS].reverse(), cutsSha256: HASH })).approval).toMatchObject({ cutsSha256: HASH, captions: 0 });
  });

  it.each([
    ['a list that is none', { 0: CUTS[1] }, 'cuts must be a list'],
    ['an entry in words', ['page 3'], 'cuts[0] must be a JSON object'],
    ['page 0', [CUTS[2], { page: 0, start: 0, words: 1 }], 'cuts[1].page must be a whole number from 1 to 10000'],
    ['no start', [{ page: 3, words: 4 }], 'cuts[0].start must be a whole number from 0 to 1000000'],
    ['no word', [{ page: 3, start: 4, words: 0 }], 'cuts[0].words must be a whole number from 1 to 1000000'],
    ['the words themselves', [{ page: 3, start: 0, words: 4, quote: 'Zelda Plum' }], 'cuts[0]: unknown field quote'],
    ['a picture with no number', [{ page: 3, picture: true }], 'cuts[0].picture must be a whole number from 0 to 1000000'],
    ['painted areas that are no list', [{ page: 3, picture: 0, painted: true }], 'cuts[0].painted must be a list of 1 to 1000 areas'],
    ['no painted area', [{ page: 3, picture: 0, painted: [] }], 'cuts[0].painted must be a list of 1 to 1000 areas'],
    ['an area of three numbers', [{ page: 3, picture: 0, painted: [[0, 0, 5]] }], 'cuts[0].painted[0] must be four numbers: x0, y0, x1, y1'],
    ['an area in parts of a pixel', [{ page: 3, picture: 0, painted: [[0, 0, 5.5, 5]] }], 'cuts[0].painted[0] must be a whole number from 0 to 1000000'],
    ['an empty area', [{ page: 3, picture: 0, painted: [[0, 0, 5, 5], [5, 0, 5, 5]] }], 'cuts[0].painted[1] is empty'],
    ['a picture both cut and painted over', [{ page: 3, picture: 0 }, { page: 3, picture: 0, painted: [[0, 0, 5, 5]] }], 'cuts[1]: it overlaps another cut of page 3'],
    ['a page with no word that is not true', [{ page: 3, noWords: 1 }], 'cuts[0].noWords must be true'],
    ['a page with no word and a range', [{ page: 3, noWords: true, start: 0 }], 'cuts[0]: unknown field start'],
    ['ranges that overlap', [{ page: 3, start: 3, words: 2 }, { page: 3, start: 0, words: 4 }], 'cuts[0]: it overlaps another cut of page 3'],
    ['one range twice', [CUTS[3], CUTS[3]], 'cuts[1]: it overlaps another cut of page 3'],
    ['one picture twice', [CUTS[1], CUTS[1]], 'cuts[1]: it overlaps another cut of page 5'],
    ['noWords twice', [CUTS[0], CUTS[0]], 'cuts[1]: it overlaps another cut of page 9'],
    ['1001 cuts', Array.from({ length: 1001 }, (_v, n) => ({ page: 1, start: n, words: 1 })), 'a bundle holds at most 1000 cuts'],
  ])('refuses %s', async (_label, cuts, message) => {
    expect(refusal(withIn(await v3Json({ cuts: CUTS }), '', { cuts }))).toBe(message);
  });

  it('takes ranges side by side, and the same places on two pages', async () => {
    const cuts = [{ page: 3, start: 4, words: 2 }, { page: 3, start: 0, words: 4 }, { page: 4, start: 0, words: 4 }];
    expect(parseBundle(await v3Json({ cuts })).cuts).toEqual(cuts);
  });

  it('binds the painted areas in the hash too', async () => {
    const cuts = [{ page: 5, picture: 1, painted: [[40, 140, 540, 260]] }];
    const { approval } = parseBundle(await v3Json({ cuts }));
    expect(approval.cutsSha256).toBe(cutsHash(cuts));
    expect(cutsHash([{ page: 5, picture: 1, painted: [[40, 140, 540, 261]] }])).not.toBe(approval.cutsSha256);
  });

  it('refuses cuts other than the approved ones, naming their hash', async () => {
    expect(refusal(await v3Json({ cuts: CUTS, cutsSha256: 'a'.repeat(64) }))).toBe(`the cuts are not the approved ones: their sha256 is ${HASH}`);
    expect(refusal(withIn(await v3Json({ cuts: CUTS }), 'approval', { cutsSha256: undefined }))).toBe('approval.cutsSha256 must be 64 lower-case hex digits');
    expect(refusal(withIn(await v3Json({ cuts: CUTS }), 'approval', { captions: -1 }))).toBe('approval.captions must be a whole number from 0 to 10000');
  });

  it('are named, or the approval says that nothing was cut: one of the two, and in these words', async () => {
    const none = `the bundle says of nothing that it was cut: name the cuts, or approval.nothingCut must say "${NOTHING_CUT}"`;
    expect(NOTHING_CUT).toBe('the public PDF is the whole issue: nothing was cut from it');
    expect(refusal(await v3Json({ cuts: null }))).toBe(none);
    expect(refusal(await v3Json({ cuts: [{ page: 1, noWords: true }] }))).toBe(none);
    expect(refusal(await v3Json({ nothingCut: true }))).toBe(`approval.nothingCut must say "${NOTHING_CUT}"`);
    for (const cut of CUTS.slice(1)) expect(refusal(await v3Json({ cuts: [cut], nothingCut: NOTHING_CUT }))).toBe('approval.nothingCut says nothing was cut from the public PDF, and the bundle has cuts');
    expect(parseBundle(await v3Json({ cuts: CUTS.slice(0, 1), nothingCut: NOTHING_CUT })).approval.nothingCut).toBe(true);
    expect(refusal(await v3Json({ audience: 'members', nothingCut: NOTHING_CUT }))).toBe('approval: unknown field nothingCut');
    expect(refusal(await v3Json({ audience: 'members', cuts: CUTS }))).toBe('the bundle: unknown field cuts');
  });
});
