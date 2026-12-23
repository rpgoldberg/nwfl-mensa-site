// An nwfl-issue/3 bundle that names what it replaces (approval.replaces): the full issue in place
// of one for members only, the correction of an issue an officer took down, and another members PDF. The same address holds the new item, the old one is set aside for good, and a
// refused run writes nothing. On a migrated database with the real API, PDF engine and index; every person
// here is made up.
import { ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLACED } from '../../src/content/replaced.js';
import { RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { ledgerAsOf, verifyLedger } from '../../src/ledger/ledger.js';
import type { LoadResult, Mark } from '../../src/load/load.js';
import { MEMBER, OFFICER, as } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { linesPdf } from '../pdf/fixtures.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, type V3Options, bundleJson, mailLink, resaved, sha256, webLink } from './bundle.js';
import { type IssueDb, issueDb } from './issue-db.js';

const ADMIN = as('admin-token');
const WEBMASTER = as('webmaster-token');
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
      await db.refused({ ...both.options, publicPdf: resaved(both.options.publicPdf), replaces: { state: 'live', members: both.named.members } }, /has a public original, and approval\.replaces\.public does not name it/);
    });

    it('another title, number or office', async () => {
      for (const other of [{ months: 2 }, { volume: 8 }, { volume: undefined }, { office: 'publications' }]) await db.refused({ ...full, ...other }, /the bundle's office, months, volume or number is not .*'s: only its files are replaced/);
    });

    it('a mark of the live issue missing from the bundle, and one that is in neither file', async () => {
      await db.refused({ ...full, marks: MARKS.slice(1) }, /1 of .*active marks are not in the bundle/);
      await db.refused({ ...full, marks: [...MARKS, OTHER_MARK] }, /marks\[4\]: the quote is not in the text layer of any/);
    });

    it('a mark the public must not see that the new public file does not hold, unless it is counted', async () => {
      const cut = { ...full, cutLines: [SHARED[1]!, MEMBERS_ONLY], publicPdf: await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED.filter((line) => !line.includes(PHONE))]) };
      await db.refused(cut, /marks not in the public file: approved none, found member_phone 1$/);
      await db.refused({ ...cut, notInPublic: { member_phone: 2 } }, /approved member_phone 2, found member_phone 1$/);
      await db.refused({ ...cut, notInPublic: { member_phone: 1 }, goneMarks: { member_name: 1 } }, /marks gone from the public file: approved member_name 1, found none$/);
      expect(await db.apply({ ...cut, notInPublic: { member_phone: 1 } })).toMatchObject({ status: 'replaced', notInPublic: { member_phone: 1 } });
    });

    it('a name the public may read is not counted, as a phone number is', async () => {
      const other = await issue({ audience: 'members' });
      const cut = { ...other.options, audience: 'everyone' as const, replaces: other.named, cutLines: [SHARED[0]!, SHARED[1]!, MEMBERS_ONLY], publicPdf: await linesPdf([`Pensa Mensa ${other.period}`, ...SHARED.slice(2)]) };
      await db.refused(cut, /marks not in the public file: approved none, found member_phone 1$/);
      expect((await db.apply({ ...cut, notInPublic: { member_phone: 1 } })).status).toBe('replaced');
    });

    it('a public copy that is not the approved one', async () => {
      const other = await issue({ audience: 'members' });
      await db.refused({ ...other.options, audience: 'everyone', replaces: other.named, publicInputHash: 'b'.repeat(64) }, /inputs are not the approved ones/);
    });

    it('members only in place of a live issue the public has: that is a step for an officer', async () => {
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

  /** An officer takes the issue down; what a bundle then names. */
  const takeDown = async (at: Loaded, itemId = at.first.itemId) => {
    await db.content.withdraw({ itemId }, WEBMASTER);
    return { ...at.named, state: 'withdrawn' };
  };

  describe('one an officer took down, with its correction', () => {
    let at: Loaded;
    let correction: V3Options;
    let result: LoadResult;
    let liveAt: Date;
    let downAt: Date;
    let down: Record<string, string[]>;
    const now = async (): Promise<Date> => {
      const { rows } = await db.api.pool.query<{ at: Date }>(`SELECT clock_timestamp() AS at`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return rows[0]!.at;
    };

    beforeAll(async () => {
      // The files stay; the correction marks one more phone number.
      const late = '850-555-0199';
      const files = { publicPdf: await linesPdf([...SHARED, `Late rides: ${late}`]), membersPdf: await linesPdf([...SHARED, `Late rides: ${late}`, MEMBERS_ONLY]) };
      at = await issue(files);
      await db.work();
      expect(await db.textOf(at.first.publicFileId)).toContain(late);
      liveAt = await now();
      const replaces = await takeDown(at);
      downAt = await now();
      down = { public: await db.answers(at.first.publicFileId), members: await db.answers(at.first.membersFileId) };
      correction = { ...at.options, reference: 'CORRECT-1', marks: [...MARKS, { quote: late, category: 'member_phone' }], replaces };
      result = await db.apply(correction);
      await db.work();
      expect(await db.textOf(result.publicFileId)).not.toContain(late);
      expect(await db.textOf(result.publicFileId)).toContain(KEPT);
    }, 90_000);

    it('is published at the address the issue had, and the withdrawn item is set aside', async () => {
      expect(down).toEqual({ public: [MISSING, MISSING, MISSING], members: [MISSING, MISSING, MISSING] });
      expect(result).toMatchObject({ status: 'replaced', replacedItemId: at.first.itemId, marks: 5, gone: {}, notInPublic: {} });
      expect(await db.item(result.itemId)).toEqual({ slug: at.slug, state: 'published' });
      expect(await db.item(at.first.itemId)).toEqual({ slug: `${at.slug}-replaced-${at.first.itemId}`, state: 'withdrawn' });
      expect((await db.version(result.itemId)).approval_reason).toContain(`, replaces the withdrawn issue: public sha256 ${at.named.public}, members sha256 ${at.named.members}, `);
      expect(await db.indexed(at.first.itemId)).toEqual([0, 0, 0, 0]);
      expect((await db.indexed(result.itemId)).every((rows) => rows > 0)).toBe(true);
      for (const id of [at.first.publicFileId, at.first.membersFileId]) expect(await db.answers(id)).toEqual([MISSING, MISSING, MISSING]);
    });

    it('leaves the withdrawn one no way back: no step of an officer takes it', async () => {
      const { itemId } = at.first;
      const refusal = `[failed_precondition] ${REPLACED}`;
      expect(await told(db.content.restore({ itemId }, ADMIN))).toBe(refusal);
      expect(await told(db.content.saveDraft({ itemId, title: 'Back', summary: '', visibility: 1, bodyMarkup: '' }, ADMIN))).toBe(refusal);
      expect(await told(db.content.markReady({ itemId, targets: { website: true, newsletter: false, email: false } }, ADMIN))).toBe(refusal);
      expect(await told(db.content.publish({ itemId, contentHash: Buffer.alloc(32), republishWithdrawn: true }, WEBMASTER))).not.toBe('done');
      expect((await db.item(itemId)).state).toBe('withdrawn');
    });

    it("tells an officer what happened, in each item's history", async () => {
      const history = async (itemId: string) => (await db.content.listItemHistory({ itemId }, ADMIN)).entries.map(({ action, actorLabel, fromState, toState, note }) => ({ action, actorLabel, fromState, toState, note }));
      expect((await history(at.first.itemId)).slice(-2)).toEqual([
        { action: 'withdraw', actorLabel: 'Webmaster', fromState: 'published', toState: 'withdrawn', note: '' },
        { action: 'withdraw', actorLabel: 'System', fromState: 'withdrawn', toState: 'withdrawn', note: 'Replaced by a newer copy of this issue. It cannot be restored.' },
      ]);
      const approved = (await history(result.itemId)).find((entry) => entry.action === 'approve_self');
      expect(approved?.note).toMatch(/^Issue loader, approved as CORRECT-1 for everyone: .*, replaces the withdrawn issue: /);
      const { rows } = await db.api.pool.query(`SELECT payload FROM audit_event WHERE item_id = $1 AND actor_sub = 'system:issue-loader' AND action = 'withdraw'`, [at.first.itemId]);
      expect(rows).toEqual([{ payload: { slug: at.slug, replaced_by: result.itemId } }]);
    });

    it('keeps the ledger whole: what each reader was given while it was live, down, and set aside', async () => {
      expect(await verifyLedger(db.api.pool)).toMatchObject({ intact: true });
      const { id } = await db.version(at.first.itemId);
      for (const audience of ['public', 'members', 'officers'] as const) {
        for (const [when, time] of Object.entries({ liveAt, downAt, now: new Date() })) {
          expect(await ledgerAsOf(db.api.pool, 'content_version', id, audience, time), `${audience} ${when}`).toMatchObject({ matches: true, detail: '' });
        }
      }
    });

    it('is unchanged when run again; the first bundle is refused', async () => {
      const before = await db.snapshot();
      expect(await db.apply(correction)).toMatchObject({ status: 'unchanged', itemId: result.itemId });
      expect(await db.snapshot()).toEqual(before);
      await db.refused(at.options, /already loaded, and its files, marks or state differ/);
    });

    it('is refused once an officer took the correction down too: the same bundle never puts it back', async () => {
      await db.content.withdraw({ itemId: result.itemId }, WEBMASTER);
      await db.refused(correction, /this bundle was loaded before, and what it loaded was taken down or replaced since/);
      // A second correction names the same two files, and is another approval.
      const again = await db.apply({ ...correction, reference: 'CORRECT-2', marks: [...(correction.marks as Mark[]), { quote: KEPT, category: 'member_name' }] });
      expect(again).toMatchObject({ status: 'replaced', replacedItemId: result.itemId });
      await db.refused(correction, /this bundle was loaded before/);
      expect((await db.item(again.itemId)).slug).toBe(at.slug);
    });
  });

  it('corrects an issue of the earlier formats too, once an officer took it down', async () => {
    const period = '1960-10';
    const files = { publicPdf: await PUBLIC(period), membersPdf: await MEMBERS(period) };
    const first = await db.loadOld(await bundleJson({ period, ...files }));
    const named = { state: 'withdrawn', public: hex(files.publicPdf), members: hex(files.membersPdf) };
    await db.content.withdraw({ itemId: first.itemId }, WEBMASTER);
    const next: V3Options = { period, months: 2, volume: 30, number: 5, publicPdf: resaved(files.publicPdf), membersPdf: files.membersPdf, replaces: named };
    await db.refused({ ...next, months: 1 }, /office, months, volume or number is not/);
    expect(await db.apply(next)).toMatchObject({ status: 'replaced', replacedItemId: first.itemId });
  });

  it('corrects one for members only, and puts a full issue back for members first, for everyone later', async () => {
    const only = await issue({ audience: 'members' });
    const second = await db.apply({ ...only.options, reference: 'C-1', membersPdf: only.options.membersPdf, marks: [...MARKS, { quote: KEPT, category: 'member_name' }], replaces: await takeDown(only) });
    expect(second).toMatchObject({ status: 'replaced', publicFileId: '' });

    const both = await issue();
    const down = await takeDown(both);
    const forMembers = await db.apply({ ...both.options, audience: 'members', replaces: down });
    expect(forMembers).toMatchObject({ status: 'replaced', publicFileId: '', replacedItemId: both.first.itemId });
    expect(await told(db.content.getPublishedItem({ slug: both.slug }, {}))).toBe('[not_found] item not found');
    const later = await db.apply({ ...both.options, reference: 'C-2', replaces: { state: 'live', members: both.named.members } });
    expect(later).toMatchObject({ status: 'replaced', replacedItemId: forMembers.itemId });
    expect((await db.content.getPublishedItem({ slug: both.slug }, {})).item?.id).toBe(later.itemId);
  });

  describe('refused, with the withdrawn issue as it was', () => {
    it('a bundle made for the issue while it was live, and one made for a withdrawn issue that is live', async () => {
      const at = await issue();
      const next = { ...at.options, publicPdf: resaved(at.options.publicPdf) };
      await db.refused({ ...next, replaces: { ...at.named, state: 'withdrawn' } }, /is published, and approval\.replaces\.state says withdrawn/);
      await takeDown(at);
      await db.refused({ ...next, replaces: at.named }, /is withdrawn, and approval\.replaces\.state says live/);
    });

    it('a bundle that does not say what it replaces, or names other files', async () => {
      const at = await issue();
      const replaces = await takeDown(at);
      const next = { ...at.options, publicPdf: resaved(at.options.publicPdf) };
      await db.refused(next, /already loaded, and its files, marks or state differ/);
      await db.refused(at.options, /already loaded, and its files, marks or state differ/);
      await db.refused({ ...next, replaces: { ...replaces, public: 'a'.repeat(64) } }, /approval\.replaces\.public is not the sha256/);
      await db.refused({ ...next, replaces: { ...replaces, members: 'a'.repeat(64) } }, /approval\.replaces\.members is not the sha256/);
    });

    it('the same files with the same marks: putting it back as it was is a step for an officer', async () => {
      const at = await issue();
      await db.refused({ ...at.options, reference: 'SAME', replaces: await takeDown(at) }, /the bundle changes nothing of /);
    });

    it('one an officer restored to edit, or had edited', async () => {
      const at = await issue();
      const replaces = await takeDown(at);
      const next = { ...at.options, publicPdf: resaved(at.options.publicPdf), replaces };
      await db.content.restore({ itemId: at.first.itemId }, ADMIN);
      await db.refused(next, /edited after loading/);
    });

    it('a mark dropped, or one the public must not see that the corrected public file does not hold', async () => {
      const at = await issue();
      const replaces = await takeDown(at);
      await db.refused({ ...at.options, marks: MARKS.slice(1), replaces }, /1 of .*active marks are not in the bundle/);
      const cut = { ...at.options, cutLines: [SHARED[1]!, MEMBERS_ONLY], publicPdf: await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED.filter((line) => !line.includes(PHONE))]), replaces };
      await db.refused({ ...cut, goneMarks: { member_phone: 1 } }, /marks\[1\]: the public policy withholds it .* the new one's text layer does not/);
      // Two officers take the mark off the withdrawn issue; the bundle then marks it anew, and counts it as not in the public file.
      const { rows } = await db.api.pool.query<{ id: string }>(`SELECT id FROM redaction_mark WHERE content_item_id = $1 AND quote = $2`, [at.first.itemId, PHONE]);
      const marks = db.api.client(RedactionPolicyService);
      const removal = await marks.proposeMarkRemoval({ markId: rows[0]!.id }, OFFICER);
      await marks.approveMarkRemoval({ removalId: removal.removal!.removalId }, WEBMASTER);
      expect(await db.apply({ ...cut, notInPublic: { member_phone: 1 } })).toMatchObject({ status: 'replaced', notInPublic: { member_phone: 1 } });
    });
  });

  describe('a live one with another members PDF, approved by its hash', () => {
    let at: Loaded;
    let next: V3Options & { membersPdf: Uint8Array };
    let result: LoadResult;
    let publicCopy: Buffer | string;

    beforeAll(async () => {
      at = await issue();
      await db.work();
      publicCopy = await db.bytesOf(at.first.publicFileId);
      next = { ...at.options, reference: 'MEMBERS-2', membersPdf: await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED, MEMBERS_ONLY, 'Page 7, read again: walrus.']), cutLines: [MEMBERS_ONLY, 'Page 7, read again: walrus.'], replaces: at.named };
      result = await db.apply(next);
      await db.work();
    }, 60_000);

    it('gives members the new one, and the public the very copy it had', async () => {
      expect(result).toMatchObject({ status: 'replaced', replacedItemId: at.first.itemId, gone: {}, notInPublic: {} });
      expect(await db.textOf(result.membersFileId, MEMBER)).toContain('walrus');
      expect(await db.bytesOf(result.publicFileId)).toEqual(publicCopy);
      expect(await db.answers(at.first.membersFileId)).toEqual([MISSING, MISSING, MISSING]);
      expect([await found('walrus'), await found('walrus', MEMBER)]).toEqual([0, 1]);
    });

    it('names both members PDFs in its approval, by sha256', async () => {
      const { approval_reason: reason } = await db.version(result.itemId);
      expect(reason).toContain(`, members sha256 ${hex(next.membersPdf)}, cuts sha256 `);
      expect(reason).toContain(`, replaces the live issue: public sha256 ${at.named.public}, members sha256 ${at.named.members}, marks gone`);
    });

    it('is unchanged when run again, and never goes back by an earlier bundle, even once the first files are live again', async () => {
      expect((await db.apply(next)).status).toBe('unchanged');
      await db.refused(at.options, /already loaded, and its files, marks or state differ/);
      const back = await db.apply({ ...at.options, reference: 'BACK', replaces: { ...at.named, members: hex(next.membersPdf) } });
      expect(back.status).toBe('replaced');
      // The live files are the ones `next` names, but it was loaded once.
      await db.refused(next, /this bundle was loaded before/);
    });

    it('takes one for members only the same way', async () => {
      const only = await issue({ audience: 'members' });
      const membersPdf = await linesPdf([...SHARED, 'Second reading.']);
      expect(await db.apply({ ...only.options, membersPdf, replaces: only.named })).toMatchObject({ status: 'replaced', publicFileId: '', replacedItemId: only.first.itemId });
    });

    it('is refused with a hash that is not its own, before the database', async () => {
      const one = await issue();
      await db.refused({ ...one.options, membersPdf: await MEMBERS('other'), membersSha256: one.named.members, replaces: one.named }, /the members PDF is not the approved one/);
    });

    it('is refused when it names another members PDF than the live one, loses a marked passage, or changes nothing', async () => {
      const one = await issue();
      const membersPdf = resaved(one.options.membersPdf);
      await db.refused({ ...one.options, membersPdf, replaces: { ...one.named, members: hex(membersPdf) } }, /approval\.replaces\.members is not the sha256/);
      await db.refused({ ...one.options, membersPdf: await linesPdf([`Pensa Mensa ${one.period}`, `Game night host: Brask, Quillon`, ...SHARED.slice(1), MEMBERS_ONLY]), replaces: one.named }, /marks\[0\]: the quote is not in the text layer of the members PDF/);
      await db.refused({ ...one.options, reference: 'AGAIN', replaces: one.named }, /the bundle changes nothing of /);
    });
  });
});
