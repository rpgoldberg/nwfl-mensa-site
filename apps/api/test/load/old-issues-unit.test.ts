// LOAD-OLD: the nwfl-issue/3 bundle, for the older issues, and what it says that /1 and /2 do not.
// Every rule here needs no database. Every person here is made up.
import { describe, expect, it } from 'vitest';
import { EXTRAS, issueContract } from '../../src/load/issue.js';
import { LoadError, NOTHING_CUT, NOTHING_TO_MARK, parseBundle } from '../../src/load/load.js';
import { LINKS, type V3Options, bundleJson, membersPdf, v3Json } from './bundle.js';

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
    expect(refusal(withIn(full, '', { audience: 'members' }))).toBe('approval: unknown field publicInputHash');
    expect(refusal(withIn(members, 'pdfs', { public: (full['pdfs'] as Json)['public'] }))).toBe('pdfs: unknown field public');
    expect(refusal(withIn(members, '', { audience: 'everyone' }))).toMatch(/^approval\.publicInputHash must be/);
    expect(refusal(withIn(full, 'pdfs', { public: undefined }))).toBe('pdfs.public must be a PDF in base64');
    // Links are approved for two files, and come with the full issue.
    expect(refusal(withIn(members, '', { links: { public: [], members: [] } }))).toBe('the bundle: unknown field links');
  });

  it('takes one PDF as both files only when the approval says that nothing was cut', async () => {
    const same = await membersPdf('same');
    const both = { publicPdf: same, membersPdf: same };
    expect(NOTHING_CUT).toBe('the public PDF is the whole issue: nothing was cut from it');
    expect(refusal(await v3Json(both))).toBe(`the bundle's public PDF is the members PDF: approval.nothingCut must say "${NOTHING_CUT}"`);
    expect(refusal(await v3Json({ ...both, nothingCut: true }))).toMatch(/^the bundle's public PDF is the members PDF/);
    expect(parseBundle(await v3Json({ ...both, nothingCut: NOTHING_CUT })).audience).toBe('everyone');
    expect(refusal(await v3Json({ nothingCut: NOTHING_CUT }))).toBe('approval.nothingCut says nothing was cut from the public PDF, and it is not the members PDF');
    expect(refusal(await v3Json({ audience: 'members', nothingCut: NOTHING_CUT }))).toBe('approval: unknown field nothingCut');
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

  it('refuses the counts without it, and it without the count of marks gone', async () => {
    expect(refusal(withIn(await v3Json({ replaces: NAMED }), 'approval', { replaces: undefined }))).toBe('approval: unknown field goneMarks');
    expect(refusal(withIn(await v3Json({ replaces: NAMED }), 'approval', { goneMarks: undefined }))).toBe('approval.goneMarks must be a JSON object');
    expect(refusal(await v3Json({ notInPublic: {} }))).toBe('approval: unknown field notInPublic');
  });
});
