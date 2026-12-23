// LOAD-OLD: an nwfl-issue/3 bundle that names what it replaces (approval.replaces): the full issue in place
// of one for members only. The same address holds the new item, the old one is set aside for good, and a
// refused run writes nothing. On a migrated database with the real API, PDF engine and index; every person
// here is made up.
import { ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLACED } from '../../src/content/replaced.js';
import type { LoadResult, Mark } from '../../src/load/load.js';
import { MEMBER, OFFICER, as } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { linesPdf } from '../pdf/fixtures.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, type V3Options, mailLink, sha256, webLink } from './bundle.js';
import { type IssueDb, issueDb } from './issue-db.js';

const ADMIN = as('admin-token');
const MISSING = '[not_found] file not found';
const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');
const SHARED = [`Game night host: ${NAME}`, `Rides: call ${PHONE} by Friday.`, `Potluck at ${ADDRESS} on Sunday.`, `Write to ${EMAIL} to join.`, KEPT];
const PUBLIC = (label: string) => linesPdf([`Pensa Mensa ${label}`, ...SHARED]);
const MEMBERS = (label: string) => linesPdf([`Pensa Mensa ${label}`, ...SHARED, MEMBERS_ONLY]);
const OTHER_MARK: Mark = { quote: 'Tamsin Oakhollow', category: 'member_name' };

describe.skipIf(!live)('replacing an older issue', () => {
  let db: IssueDb;
  let made = 0;

  beforeAll(async () => {
    db = await issueDb('nwfl_old_replace');
  }, 60_000);
  afterAll(() => db?.close());

  interface Loaded {
    period: string;
    slug: string;
    /** The bundle as loaded, and its result. */
    options: V3Options & { publicPdf: Uint8Array; membersPdf: Uint8Array };
    first: LoadResult;
    /** approval.replaces for it, as live: its files by sha256. */
    named: { state: string; public?: string; members: string };
  }
  /** An issue loaded under a month of its own. */
  const issue = async (more: V3Options = {}): Promise<Loaded> => {
    const n = made++;
    const period = `${1970 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
    const options = { period, publicPdf: await PUBLIC(period), membersPdf: await MEMBERS(period), ...more };
    const first = await db.apply(options);
    return {
      period,
      slug: `pensa-mensa-${period}`,
      options,
      first,
      named: { state: 'live', ...(more.audience === 'members' ? {} : { public: hex(options.publicPdf) }), members: hex(options.membersPdf) },
    };
  };
  const told = async (call: Promise<unknown>): Promise<string> =>
    call.then(
      () => 'done',
      (error: unknown) => ConnectError.from(error).message,
    );
  const found = async (query: string, who = {}): Promise<number> => (await db.search(query, who)).hits.length;

  describe('one for members only, with the full issue', () => {
    let at: Loaded;
    let full: V3Options;
    let result: LoadResult;
    let window: Record<string, string[]>;
    // Below the text: a link over a withheld passage is left out of a copy.
    const links = { public: [webLink(20, 'https://example.org/games'), mailLink(21)], members: [webLink(22, 'https://example.org/games')] };

    beforeAll(async () => {
      at = await issue({ audience: 'members', membersPdf: await linesPdf([...SHARED, 'Quokka evening.', MEMBERS_ONLY]) });
      await db.work();
      expect([await found('Quokka'), await found('Quokka', MEMBER)]).toEqual([0, 1]);
      full = { ...at.options, audience: 'everyone', publicPdf: await linesPdf([...SHARED, 'Quokka evening.']), links, reference: 'ARCHIVE-2', replaces: at.named };
      result = await db.apply(full);
      window = { old: await db.answers(at.first.membersFileId), public: await db.answers(result.publicFileId), members: await db.answers(result.membersFileId) };
      await db.work();
    }, 90_000);

    it('holds the same address, open to everyone, and sets the members item aside', async () => {
      expect(result).toMatchObject({ status: 'replaced', replacedItemId: at.first.itemId, gone: {}, notInPublic: {} });
      expect(await db.item(result.itemId)).toEqual({ slug: at.slug, state: 'published' });
      expect(await db.item(at.first.itemId)).toEqual({ slug: `${at.slug}-replaced-${at.first.itemId}`, state: 'withdrawn' });
      const before = await db.version(at.first.itemId);
      const after = await db.version(result.itemId);
      expect(after).toMatchObject({ title: before.title, summary: before.summary, visibility: 'public' });
      expect(after.approval_reason).toContain(`, replaces the live issue: no public file, members sha256 ${at.named.members}, marks gone from public: none, marks not in public: none`);
      for (const who of [{}, MEMBER, OFFICER]) expect((await db.content.getPublishedItem({ slug: at.slug }, who)).item?.id).toBe(result.itemId);
    });

    it('serves no old file, and no new one before its copy is made', () => {
      expect(window).toEqual({ old: [MISSING, MISSING, MISSING], public: ['not ready', 'not ready', 'a PDF'], members: [MISSING, 'not ready', 'a PDF'] });
    });

    it('is found by everyone once, the public in the public copy, a member in the members copy', async () => {
      expect([await found('Quokka'), await found('Quokka', MEMBER)]).toEqual([1, 1]);
      expect(await db.indexed(at.first.itemId)).toEqual([0, 0, 0, 0]);
      expect(await found('board meets')).toBe(0);
      expect(await found('board meets', MEMBER)).toBe(1);
      const text = await db.textOf(result.publicFileId);
      for (const quote of [PHONE, ADDRESS, EMAIL, MEMBERS_ONLY]) expect(text).not.toContain(quote);
    });

    it("has its links, each for its own file's readers", async () => {
      const target = async (n: 0 | 1, file: 'public' | 'members', who = {}) => told(db.content.getLinkTarget({ linkId: links[file][n]!.id }, who));
      expect(await target(0, 'public')).toBe('done');
      expect(await target(1, 'public')).toBe('done');
      expect(await target(0, 'members')).toBe('[not_found] link not found');
      expect(await target(0, 'members', MEMBER)).toBe('done');
    });

    it('never named the members item to the public, and does not now', async () => {
      expect(await told(db.content.getPublishedItem({ slug: at.first.itemId }, {}))).toBe('[not_found] item not found');
      expect(await told(db.content.getPublishedItem({ slug: `${at.slug}-replaced-${at.first.itemId}` }, {}))).toBe('[not_found] item not found');
      expect(await told(db.content.restore({ itemId: at.first.itemId }, ADMIN))).toBe(`[failed_precondition] ${REPLACED}`);
    });

    it('is unchanged when run again; the members bundle is refused, so nothing goes back', async () => {
      const before = await db.snapshot();
      expect(await db.apply(full)).toMatchObject({ status: 'unchanged', itemId: result.itemId });
      expect(await db.snapshot()).toEqual(before);
      await db.refused(at.options, /already loaded, and its files, marks or state differ/);
    });
  });

  describe('refused, with nothing written', () => {
    let at: Loaded;
    let full: V3Options;
    beforeAll(async () => {
      at = await issue({ audience: 'members', volume: 9, marks: [...MARKS] });
      full = { ...at.options, audience: 'everyone', replaces: at.named };
    });

    it('an issue that is not loaded, or that the loader did not write', async () => {
      await db.refused({ ...full, period: '1960-01' }, /pensa-mensa-1960-01 is not loaded: there is nothing to replace/);
      await db.api.pool.query(`INSERT INTO content_item (slug, kind, office_id) VALUES ('pensa-mensa-1960-02', 'document', (SELECT id FROM office WHERE slug = 'editor'))`);
      await db.refused({ ...full, period: '1960-02' }, /was not written by the loader/);
    });

    it('a file named that is not the live one, or a public file named where there is none', async () => {
      await db.refused({ ...full, replaces: { ...at.named, members: 'a'.repeat(64) } }, /approval\.replaces\.members is not the sha256 of .*'s members original/);
      await db.refused({ ...full, replaces: { ...at.named, public: 'a'.repeat(64) } }, /approval\.replaces\.public is not the sha256 of .*'s public original/);
    });

    it('a public file not named where there is one', async () => {
      const both = await issue();
      await db.refused({ ...both.options, publicPdf: await PUBLIC('new'), replaces: { state: 'live', members: both.named.members } }, /has a public original, and approval\.replaces\.public does not name it/);
    });

    it('another title, number or office', async () => {
      for (const other of [{ months: 2 }, { volume: 8 }, { volume: undefined }, { office: 'publications' }]) await db.refused({ ...full, ...other }, /the bundle's office, months, volume or number is not .*'s: only its files are replaced/);
    });

    it('a mark of the live issue missing from the bundle, and one that is in neither file', async () => {
      await db.refused({ ...full, marks: MARKS.slice(1) }, /1 of .*active marks are not in the bundle/);
      await db.refused({ ...full, marks: [...MARKS, OTHER_MARK] }, /marks\[4\]: the quote is not in the text layer of any/);
    });

    it('a mark the public must not see that the new public file does not hold, unless it is counted', async () => {
      const cut = { ...full, publicPdf: await linesPdf(['Pensa Mensa, cut', ...SHARED.filter((line) => !line.includes(PHONE))]) };
      await db.refused(cut, /marks not in the public file: approved none, found member_phone 1$/);
      await db.refused({ ...cut, notInPublic: { member_phone: 2 } }, /approved member_phone 2, found member_phone 1$/);
      await db.refused({ ...cut, notInPublic: { member_phone: 1 }, goneMarks: { member_name: 1 } }, /marks gone from the public file: approved member_name 1, found none$/);
      expect(await db.apply({ ...cut, notInPublic: { member_phone: 1 } })).toMatchObject({ status: 'replaced', notInPublic: { member_phone: 1 } });
    });

    it('a public copy that is not the approved one', async () => {
      const other = await issue({ audience: 'members' });
      await db.refused({ ...other.options, audience: 'everyone', replaces: other.named, publicInputHash: 'b'.repeat(64) }, /inputs are not the approved ones/);
    });

    it('members only in place of a live issue the public has: that is an officer\'s step', async () => {
      const both = await issue();
      await db.refused({ ...both.options, audience: 'members', replaces: both.named }, /is open to the public: only an officer takes it down/);
    });

    it('an issue an officer edited, or is editing', async () => {
      const edited = await issue({ audience: 'members' });
      const { itemId } = edited.first;
      await db.content.saveDraft({ itemId, title: 'Corrected', summary: '', visibility: 2, bodyMarkup: '' }, ADMIN);
      await db.refused({ ...edited.options, audience: 'everyone', replaces: edited.named }, /edited after loading/);
    });
  });
});
