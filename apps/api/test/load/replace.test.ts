// A bundle that names the files of the live issue it replaces (approval.replaces), on a
// migrated database, with the real API, PDF engine and search index. The old item is set aside for
// good and the issue is loaded again at its slug, in one transaction; every refusal and every
// failure part way leaves the old issue live, untouched and served. Every person here is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { REPLACED } from '../../src/content/replaced.js';
import type { Db } from '../../src/db/pool.js';
import { ContentService, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { ledgerAsOf, verifyLedger } from '../../src/ledger/ledger.js';
import type { IssueLinks } from '../../src/load/links.js';
import { LOADER, LoadError, type LoadResult, type Mark, applyBundle, marksSha256, parseBundle, runLoad } from '../../src/load/load.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { redactPdf } from '../../src/pdf/redact.js';
import { drain } from '../../src/pdf/regenerate.js';
import { indexFile } from '../../src/search/pages.js';
import { type Api, MEMBER, OFFICER, as, insertId, startApi } from '../helpers/api.js';
import { APP, APP_PW, live, url, urlFor } from '../helpers/pg.js';
import { tlsPg } from '../helpers/tls-pg.js';
import { extractAll } from '../pdf/extract.js';
import { linesPdf } from '../pdf/fixtures.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, cutsHash, linesCut, issueJson, mailLink, publicInputHash, repeated, sha256, stdinOf, webLink } from './bundle.js';

const ADMIN = as('admin-token');
const WEBMASTER = as('webmaster-token');
/** In both PDFs from the start, marked only by the replacing bundle. */
const PHONE_2 = '850-555-0177';
/** In a section the new public PDF leaves out; the members PDF keeps it. */
const NAME_2 = 'Tamsin Oakhollow';
const FIRST: Mark[] = [...MARKS, { quote: NAME_2, category: 'member_name' }];
const ALL: Mark[] = [...FIRST, { quote: PHONE_2, category: 'member_phone' }];
const SHARED = [`Game night host: ${NAME}`, `Rides: call ${PHONE} by Friday.`, `Potluck at ${ADDRESS} on Sunday.`, `Write to ${EMAIL} to join.`, `Carpool: ${PHONE_2}.`, KEPT];
const MINUTES = `Minutes taken by ${NAME_2}.`;
const REFUSED = { code: Code.FailedPrecondition, message: `[failed_precondition] ${REPLACED}` };
const MISSING = '[not_found] file not found';

const oldPublic = (label: string) => linesPdf([`Pensa Mensa ${label}`, ...SHARED, MINUTES]);
const newPublic = (label: string) => linesPdf([`Pensa Mensa ${label}`, ...SHARED]);
const membersOf = (label: string) => linesPdf([`Pensa Mensa ${label}`, ...SHARED, MINUTES, MEMBERS_ONLY]);
const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');

type Options = NonNullable<Parameters<typeof issueJson>[0]>;
interface Issue {
  period: string;
  slug: string;
  first: LoadResult;
  /** The first bundle's options, and those of the bundle that replaces its files. */
  before: Options;
  after: Options;
}

describe.skipIf(!live)("replacing a loaded issue's files", () => {
  let api: Api;
  let database: string;
  let owner: pg.Client;
  let made = 0;

  /** The lines the new public file leaves out of the members PDF. */
  const CUT = [MINUTES, MEMBERS_ONLY];
  const apply = async (options: Options, db: Db = api.pool): Promise<LoadResult> => applyBundle(db, parseBundle(await issueJson(options)));
  /** An issue loaded under a period of its own, and the bundle that replaces it. */
  const issue = async (more: { before?: Options; after?: Options } = {}): Promise<Issue> => {
    const n = made++;
    const period = `${2000 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
    const before: Options = { period, publicPdf: await oldPublic(period), membersPdf: await membersOf(period), marks: FIRST, ...more.before };
    const first = await apply(before);
    const after: Options = { ...before, publicPdf: await newPublic(period), marks: ALL, reference: 'REDO', cutLines: CUT, revises: hex(before.publicPdf as Uint8Array), goneMarks: { member_name: 1 }, ...more.after };
    return { period, slug: `pensa-mensa-${period}`, first, before, after };
  };
  /** The worker: every queued copy made by the real engine, and its text indexed. */
  const work = () => drain(api.worker, { redact: redactPdf, index: (fileId) => indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) }) });
  const bytesOf = async (fileId: string, options = {}): Promise<Buffer | string> => {
    const chunks: Buffer[] = [];
    try {
      for await (const m of api.client(ContentService).readFile({ fileId }, options)) {
        if (m.part.case === 'notReady') return 'not ready';
        if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
      }
    } catch (error) {
      return ConnectError.from(error).message;
    }
    return Buffer.concat(chunks);
  };
  const answer = async (fileId: string, options = {}): Promise<string> => {
    const got = await bytesOf(fileId, options);
    return typeof got === 'string' ? got : 'a PDF';
  };
  /** What the public, a member and an officer are told for a file. */
  const answers = async (fileId: string) => [await answer(fileId), await answer(fileId, MEMBER), await answer(fileId, OFFICER)];
  /** Every row a load, a withdrawal or a mark writes, and each item's own state: equal before and after a run that changed nothing. */
  const snapshot = async () => {
    const tables = ['content_item', 'content_version', 'content_version_editor', 'stored_file', 'pdf_original', 'redaction_mark', 'redaction_mark_anchor', 'audit_event', 'publication_ledger', 'pdf_regen', 'pdf_link', 'pdf_link_status'];
    const out: Record<string, unknown> = {};
    for (const table of tables) out[table] = (await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;
    out['items'] = (await api.pool.query(`SELECT id, slug, state, live_version_id, working_version_id, withdrawn_at, updated_at FROM content_item ORDER BY id`)).rows;
    return out;
  };
  const refused = async (options: Options, message: RegExp, db?: Db): Promise<void> => {
    const before = await snapshot();
    const error = await apply(options, db).then(
      (result) => new Error(`not refused: ${result.status}`),
      (caught: Error) => caught,
    );
    expect(error).toBeInstanceOf(LoadError);
    expect(error.message).toMatch(message);
    for (const mark of ALL) expect(error.message).not.toContain(mark.quote);
    expect(await snapshot()).toEqual(before);
  };
  const itemRow = async (id: string) => (await api.pool.query<{ slug: string; state: string }>(`SELECT slug, state FROM content_item WHERE id = $1`, [id])).rows[0]!;
  const failure = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => new Error('it went through'),
      (caught: unknown) => caught,
    );
    const e = ConnectError.from(error);
    return { code: e.code, message: e.message };
  };
  /** Page and item rows of the index, read from its tables. */
  const indexed = async (itemId: string) => {
    const out: Record<string, number> = {};
    for (const table of ['search_page_public', 'search_page_members', 'search_item_public', 'search_item_members']) {
      out[table] = (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE item_id = $1`, [itemId])).rows[0]!.n;
    }
    return out;
  };

  /** A migrated database of its own, with the API and its two offices. */
  const start = async (): Promise<void> => {
    api = await startApi('nwfl_replace');
    database = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
    owner = new pg.Client({ connectionString: urlFor('postgres', new URL(url as string).password, database) });
    await owner.connect();
    await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed') RETURNING id`);
    await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  };
  const stop = async (): Promise<void> => {
    await owner?.end();
    await api?.close();
  };
  beforeAll(start, 60_000);
  afterAll(stop);

  describe('one replacement', () => {
    let it1: Issue;
    let result: LoadResult;
    let window: Record<string, string[]>;
    let indexedBefore: Record<string, number>;
    let indexedInWindow: Record<string, number>;
    let queued: string[];
    let wasAt: Date;

    beforeAll(async () => {
      it1 = await issue();
      await work();
      indexedBefore = await indexed(it1.first.itemId);
      wasAt = (await api.pool.query<{ at: Date }>(`SELECT clock_timestamp() AS at`)).rows[0]!.at;
      await new Promise((resolve) => setTimeout(resolve, 5));
      result = await apply(it1.after);
      queued = (await api.pool.query<{ file_id: string }>(`SELECT file_id FROM pdf_regen`)).rows.map((row) => row.file_id);
      indexedInWindow = await indexed(it1.first.itemId);
      window = {
        oldPublic: await answers(it1.first.publicFileId),
        oldMembers: await answers(it1.first.membersFileId),
        newPublic: await answers(result.publicFileId),
        newMembers: await answers(result.membersFileId),
      };
      await work();
    }, 180_000);

    it('reports the new item, the one it replaced and the marks gone from the public file, by category', () => {
      expect(result).toMatchObject({ status: 'replaced', replacedItemId: it1.first.itemId, marks: ALL.length, gone: { member_name: 1 }, notInPublic: {} });
      expect(new Set([result.itemId, result.publicFileId, result.membersFileId, it1.first.itemId, it1.first.publicFileId, it1.first.membersFileId]).size).toBe(6);
    });

    it('holds the issue at its slug on the new item, with the same title and summary, and the old item withdrawn under its own slug', async () => {
      expect(await itemRow(result.itemId)).toEqual({ slug: it1.slug, state: 'published' });
      expect(await itemRow(it1.first.itemId)).toEqual({ slug: `${it1.slug}-replaced-${it1.first.itemId}`, state: 'withdrawn' });
      const { rows } = await api.pool.query(
        `SELECT v.n, v.title, v.summary, v.visibility, v.created_by_sub, v.acting_office_id, v.target_website, v.target_newsletter, v.target_email FROM content_item i JOIN content_version v ON v.id = i.live_version_id
          WHERE i.id = ANY($1) ORDER BY i.state`,
        [[result.itemId, it1.first.itemId]],
      );
      expect(rows[0]).toEqual(rows[1]);
    });

    it('names what it replaced in the approval reason, with every hash approved', async () => {
      const { rows } = await api.pool.query<{ approval_reason: string; approval_kind: string }>(
        `SELECT approval_reason, approval_kind FROM content_version WHERE item_id = $1`,
        [result.itemId],
      );
      const pub = it1.after.publicPdf as Uint8Array;
      expect(rows).toEqual([
        {
          approval_kind: 'self_breakglass',
          approval_reason:
            `Issue loader, approved as REDO for everyone: Pensa Mensa, January-February 2000 (Volume 30, Number 5), posted as editor: marks sha256 ${marksSha256(ALL)}, public inputHash ${publicInputHash(pub, ALL)}, members sha256 ${hex(it1.after.membersPdf as Uint8Array)}` +
            `, cuts sha256 ${cutsHash(await linesCut(it1.after.membersPdf as Uint8Array, CUT))} (ranges of words 2, pictures 0, pictures painted over 0, pages with no word 0), captions 0, replaces the live issue: public sha256 ${hex(it1.before.publicPdf as Uint8Array)}, ` +
            `members sha256 ${hex(it1.before.membersPdf as Uint8Array)}, marks gone from public: member_name 1, marks not in public: none`,
        },
      ]);
    });

    it('audits the withdrawal as the loader, naming the new item by its id, then the load, and no quote anywhere', async () => {
      const rows = async (id: string) =>
        (await api.pool.query<{ action: string; actor_kind: string; actor_sub: string; payload: Record<string, unknown> }>(`SELECT action, actor_kind, actor_sub, payload FROM audit_event WHERE item_id = $1 ORDER BY id`, [id])).rows;
      expect((await rows(it1.first.itemId)).at(-1)).toEqual({ action: 'withdraw', actor_kind: 'system', actor_sub: LOADER, payload: { slug: it1.slug, replaced_by: result.itemId } });
      expect((await rows(result.itemId)).map((row) => row.action)).toEqual(['create', 'file_added', 'file_added', 'ready', 'approve_self', 'publish']);
      const all = (await api.pool.query<{ t: string }>(`SELECT string_agg(a::text, '\n') AS t FROM audit_event a`)).rows[0]!.t;
      for (const mark of ALL) expect(all).not.toContain(mark.quote);
    });

    it('keeps every mark on the old item, and has them all on the new one, each found in the new members file', async () => {
      const marks = async (id: string) => (await api.pool.query<Mark & { status: string }>(`SELECT quote, category, status FROM redaction_mark WHERE content_item_id = $1 ORDER BY quote`, [id])).rows;
      const sorted = (list: Mark[]) => [...list].sort((a, b) => (a.quote < b.quote ? -1 : 1)).map((mark) => ({ ...mark, status: 'active' }));
      expect(await marks(it1.first.itemId)).toEqual(sorted(FIRST));
      expect(await marks(result.itemId)).toEqual(sorted(ALL));
    });

    it('serves, until the worker has made the new copies, no file of the old item to anyone, and no copy yet of the new', () => {
      expect(window).toEqual({
        oldPublic: [MISSING, MISSING, MISSING],
        oldMembers: [MISSING, MISSING, MISSING],
        newPublic: ['not ready', 'not ready', 'a PDF'],
        newMembers: [MISSING, 'not ready', 'a PDF'],
      });
      expect(queued).toEqual(expect.arrayContaining([result.publicFileId, result.membersFileId]));
    });

    it('then serves the new copies: every contact withheld from the public, the home address from members, and still nothing of the old', async () => {
      const text = async (fileId: string, options = {}) => extractAll((await bytesOf(fileId, options)) as Buffer);
      const forPublic = await text(result.publicFileId);
      for (const quote of [PHONE, PHONE_2, ADDRESS, EMAIL, NAME_2, MEMBERS_ONLY]) expect(forPublic).not.toContain(quote);
      for (const shown of [NAME, KEPT]) expect(forPublic).toContain(shown);
      const forMembers = await text(result.membersFileId, MEMBER);
      expect(forMembers).not.toContain(ADDRESS);
      for (const shown of [NAME, NAME_2, PHONE, PHONE_2, EMAIL, MEMBERS_ONLY, KEPT]) expect(forMembers).toContain(shown);
      expect(await answer(result.membersFileId)).toBe(MISSING);
      for (const id of [it1.first.publicFileId, it1.first.membersFileId]) expect(await answers(id)).toEqual([MISSING, MISSING, MISSING]);
    }, 60_000);

    it('lists the new item once and the old one nowhere; the old id says only that an item was withdrawn, and when', async () => {
      const content = api.client(ContentService);
      for (const who of [{}, MEMBER, OFFICER]) {
        const ids = (await content.listPublishedItems({ pageSize: 50 }, who)).items.map((item) => item.id);
        expect(ids.filter((id) => id === result.itemId || id === it1.first.itemId)).toEqual([result.itemId]);
        expect((await content.getPublishedItem({ slug: it1.slug }, who)).item?.id).toBe(result.itemId);
        const old = (await content.getPublishedItem({ slug: it1.first.itemId }, who)).item!;
        // No title, summary, body or file: `live` is not there at all.
        expect(old.live).toBeUndefined();
        expect(old.withdrawnAt).toBeDefined();
        expect(old.slug).toBe(`${it1.slug}-replaced-${it1.first.itemId}`);
      }
    });

    it("drops the old item's rows from the index at once, for both audiences, and has the new item's after the worker", async () => {
      expect(indexedBefore).toEqual({ search_page_public: 1, search_page_members: 2, search_item_public: 1, search_item_members: 1 });
      const none = { search_page_public: 0, search_page_members: 0, search_item_public: 0, search_item_members: 0 };
      expect(indexedInWindow).toEqual(none);
      expect(await indexed(it1.first.itemId)).toEqual(none);
      expect(await indexed(result.itemId)).toEqual(indexedBefore);
      const found = await api.client(SearchService).search({ query: 'Everyone is welcome' }, MEMBER);
      expect(JSON.stringify(found, (_key, value: unknown) => (typeof value === 'bigint' ? String(value) : value))).not.toContain(it1.first.itemId);
    });

    it('keeps the ledger whole, and the old item as it was then still renders to its row, under the slug it had', async () => {
      expect(await verifyLedger(api.pool)).toMatchObject({ intact: true });
      const version = (await api.pool.query<{ v: string }>(`SELECT live_version_id AS v FROM content_item WHERE id = $1`, [it1.first.itemId])).rows[0]!.v;
      for (const audience of ['public', 'members', 'officers'] as const) {
        expect(await ledgerAsOf(api.pool, 'content_version', version, audience, wasAt), audience).toMatchObject({ matches: true, detail: '' });
        expect(await ledgerAsOf(api.pool, 'content_version', version, audience, new Date()), audience).toMatchObject({ matches: true, detail: '' });
      }
    });

    it('answers false for a live item whose slug was changed, even with a withdrawal row of the loader for it', async () => {
      const at = await issue();
      const version = (await api.pool.query<{ v: string }>(`SELECT live_version_id AS v FROM content_item WHERE id = $1`, [at.first.itemId])).rows[0]!.v;
      await api.pool.query(
        `INSERT INTO audit_event (actor_kind, actor_sub, action, subject_kind, subject_id, item_id, payload) VALUES ('system', $1, 'withdraw', 'content_item', $2::uuid::text, $2::uuid, $3)`,
        [LOADER, at.first.itemId, { slug: at.slug }],
      );
      await api.pool.query(`UPDATE content_item SET slug = 'changed-by-hand' WHERE id = $1`, [at.first.itemId]);
      expect(await ledgerAsOf(api.pool, 'content_version', version, 'public', new Date())).toMatchObject({ matches: false });
    });

    it('is unchanged when run again, and the earlier bundle is refused: nothing is rolled back (LR-5)', async () => {
      const before = await snapshot();
      const again = await apply(it1.after);
      expect(again).toEqual(repeated(result));
      expect(await snapshot()).toEqual(before);
      await refused(it1.before, /already loaded, and its files, marks or state differ/);
      // The new public file under another approval, or as a first load, is refused as well.
      await refused({ ...it1.after, reference: 'OTHER' }, /replaces\.public is not the sha256 of .*public original/);
      await refused({ ...it1.after, revises: undefined, goneMarks: undefined }, /already loaded under another approval/);
    });

    it('never comes back: restore, save, mark ready, approve and publish refuse it, by the audit row and not the slug', async () => {
      const content = api.client(ContentService);
      const itemId = it1.first.itemId;
      const refuses = async () => {
        expect(await failure(content.restore({ itemId }, ADMIN))).toEqual(REFUSED);
        expect(await failure(content.saveDraft({ itemId, title: 'Back again', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, ADMIN))).toEqual(REFUSED);
        expect(await failure(content.markReady({ itemId, targets: { website: true, newsletter: false, email: false } }, ADMIN))).toEqual(REFUSED);
      };
      await refuses();
      await api.pool.query(`UPDATE content_item SET slug = 'an-ordinary-slug' WHERE id = $1`, [itemId]);
      await refuses();
      // The app role cannot take the record away.
      expect(await failure(api.pool.query(`DELETE FROM audit_event WHERE item_id = $1`, [itemId]))).toMatchObject({ message: expect.stringContaining('permission denied') as string });
      expect(await failure(api.pool.query(`UPDATE audit_event SET actor_sub = 'x' WHERE item_id = $1`, [itemId]))).toMatchObject({ message: expect.stringContaining('permission denied') as string });
      await api.pool.query(`UPDATE content_item SET slug = $2 WHERE id = $1`, [itemId, `${it1.slug}-replaced-${itemId}`]);

      // Even a version waiting for approval, which no step can make, goes no further.
      const versionId = await insertId(
        api.pool,
        `INSERT INTO content_version (item_id, n, title, visibility, created_by_sub, acting_office_id, target_website, target_newsletter, target_email) VALUES ('${itemId}', 2, 'Back again', 'public', 'sub-someone', (SELECT id FROM office WHERE slug = 'editor'), true, false, false) RETURNING id`,
      );
      await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [itemId, versionId]);
      const hash = Buffer.alloc(32, 7);
      await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [versionId, hash]);
      expect(await failure(content.approve({ itemId, contentHash: hash }, WEBMASTER))).toEqual(REFUSED);
      await api.pool.query(
        `UPDATE content_version SET status = 'cleared', approved_at = now(), approved_by_sub = 'sub-other', approval_kind = 'normal', public_ast = '{"blocks":[]}' WHERE id = $1`,
        [versionId],
      );
      expect(await failure(content.publish({ itemId, contentHash: hash, republishWithdrawn: true }, WEBMASTER))).toEqual(REFUSED);
      expect((await itemRow(itemId)).state).toBe('withdrawn');
    });

    it('leaves an ordinary withdrawn issue as it was: an officer restores it', async () => {
      const plain = await issue();
      const content = api.client(ContentService);
      await content.withdraw({ itemId: plain.first.itemId }, WEBMASTER);
      expect((await content.restore({ itemId: plain.first.itemId }, ADMIN)).item?.working?.id).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  it('replaces an issue twice: each bundle names the one before it, and each old item keeps a slug of its own', async () => {
    const it2 = await issue();
    const second = await apply(it2.after);
    const third: Options = { ...it2.after, publicPdf: await linesPdf([`Pensa Mensa ${it2.period}`, ...SHARED.slice(0, -1)]), cutLines: [KEPT, ...CUT], reference: 'REDO-2', revises: hex(it2.after.publicPdf as Uint8Array), goneMarks: {} };
    // Naming the first file, no longer live, is refused.
    await refused({ ...third, revises: hex(it2.before.publicPdf as Uint8Array) }, /not the sha256 of .*public original/);
    const last = await apply(third);
    expect(last).toMatchObject({ status: 'replaced', replacedItemId: second.itemId, gone: {} });
    expect(await itemRow(last.itemId)).toEqual({ slug: it2.slug, state: 'published' });
    for (const id of [it2.first.itemId, second.itemId]) expect(await itemRow(id)).toEqual({ slug: `${it2.slug}-replaced-${id}`, state: 'withdrawn' });
    expect((await apply(third)).status).toBe('unchanged');
    await refused(it2.after, /this bundle was loaded before/);
    await refused(it2.before, /already loaded/);
  }, 60_000);

  describe('refused, with nothing written and the live issue as it was', () => {
    it('an issue that is not loaded', async () => {
      await refused({ period: '1990-01', revises: 'a'.repeat(64), goneMarks: {} }, /pensa-mensa-1990-01 is not loaded/);
    });

    it("an item the loader did not write", async () => {
      await api.pool.query(`INSERT INTO content_item (slug, kind, office_id) VALUES ('pensa-mensa-1990-03', 'document', (SELECT id FROM office WHERE slug = 'editor'))`);
      await refused({ period: '1990-03', revises: 'a'.repeat(64), goneMarks: {} }, /was not written by the loader/);
    });

    it('a wrong public file, the members file named as the public one, another members PDF, another office, volume or number', async () => {
      const at = await issue();
      await refused({ ...at.after, revises: 'a'.repeat(64) }, /not the sha256 of .*public original/);
      await refused({ ...at.after, revises: hex(at.before.membersPdf as Uint8Array) }, /not the sha256 of .*public original/);
      await refused({ ...at.after, oldMembers: await membersOf('swapped') }, /replaces\.members is not the sha256 of .*members original/);
      await refused({ ...at.after, office: 'publications' }, /office, months, volume or number/);
      await refused({ ...at.after, volume: 31 }, /office, months, volume or number/);
      await refused({ ...at.after, number: 6 }, /office, months, volume or number/);
      await refused({ ...at.after, publicInputHash: 'b'.repeat(64) }, /inputs are not the approved ones/);
    }, 60_000);

    it('a live mark missing from the bundle, in another category, or of a kind the loader does not write', async () => {
      const at = await issue();
      await refused({ ...at.after, marks: ALL.slice(1) }, /1 of .*active marks are not in the bundle/);
      await refused({ ...at.after, marks: ALL.map((mark) => (mark.quote === PHONE ? { ...mark, category: 'officer_contact' } : mark)) }, /1 of .*active marks/);
      const add = (field: string | null, quote: string | null) =>
        api.pool.query(`SELECT redaction_mark_add('content_item', $1, $2, $3, 'member_name', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [at.first.itemId, field, quote]);
      await add('summary', 'Volume 30');
      await refused(at.after, /1 of .*active marks/);
      await add(null, null);
      await refused(at.after, /2 of .*active marks/);
    }, 60_000);

    it("an officer's mark on the summary, though the bundle marks the same words", async () => {
      const at = await issue();
      await api.pool.query(`SELECT redaction_mark_add('content_item', $1, 'summary', $2, 'member_phone', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [at.first.itemId, PHONE_2]);
      await refused(at.after, /1 of .*active marks are not in the bundle/);
    });

    it('a count of marks gone from the public file other than the approved one, saying both', async () => {
      const at = await issue();
      await refused({ ...at.after, goneMarks: {} }, /marks gone from the public file: approved none, found member_name 1$/);
      await refused({ ...at.after, goneMarks: { member_name: 2, member_phone: 0 } }, /approved member_name 2, found member_name 1$/);
      await refused({ ...at.after, goneMarks: { member_name: 1, member_email: 1 } }, /approved member_email 1, member_name 1, found member_name 1$/);
      await refused({ ...at.after, goneMarks: { member_address: 1 } }, /approved member_address 1, found member_name 1$/);
    });

    it('an added mark the policy withholds and the new public file does not hold, unless it was counted', async () => {
      const at = await issue();
      const publicPdf = await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED.filter((line) => !line.includes(PHONE_2))]);
      const after = { ...at.after, publicPdf, cutLines: [SHARED[4]!, ...CUT] };
      await refused(after, /marks not in the public file: approved none, found member_phone 1$/);
      await refused({ ...after, notInPublic: { member_phone: 2 } }, /approved member_phone 2, found member_phone 1$/);
      await refused({ ...at.after, notInPublic: { member_phone: 1 } }, /approved member_phone 1, found none$/);
      expect(await apply({ ...after, notInPublic: { member_phone: 1 } })).toMatchObject({ status: 'replaced', gone: { member_name: 1 }, notInPublic: { member_phone: 1 } });
    });

    it('a withheld passage no longer read in the new public file, though the members file still has it', async () => {
      const at = await issue();
      const publicPdf = await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED.filter((line) => !line.includes(PHONE))]);
      await refused({ ...at.after, publicPdf, cutLines: [SHARED[1]!, ...CUT] }, /marks\[1\]: the public policy withholds it .* the new one's text layer does not/);
    });

    it('a mark in neither file, and one only the new public file holds', async () => {
      const at = await issue();
      await refused({ ...at.after, marks: [...ALL, { quote: 'Ysolde Pemberton', category: 'member_name' }] }, /marks\[6\]: the quote is not in the text layer of any/);
      const publicPdf = await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED, 'Also ask Ysolde Pemberton.']);
      const membersPdf = await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED, MINUTES, 'Also ask Pemberton, Ysolde.', MEMBERS_ONLY]);
      await refused({ ...at.after, publicPdf }, /page 1 of the public PDF has 4 words that/);
      await refused({ ...at.after, publicPdf, membersPdf, oldMembers: at.before.membersPdf, marks: [...ALL, { quote: 'Ysolde Pemberton', category: 'member_name' }] }, /marks\[6\]: the quote is not in the text layer of the members PDF/);
    });

    it('an issue with an edit waiting, one an officer edited, and one withdrawn', async () => {
      const content = api.client(ContentService);
      const edited = await issue();
      const { itemId } = edited.first;
      await content.saveDraft({ itemId, title: 'Corrected', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, ADMIN);
      await refused(edited.after, /edited after loading/);
      const hash = (await content.markReady({ itemId, targets: { website: true, newsletter: false, email: false } }, ADMIN)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId, contentHash: hash }, WEBMASTER);
      await refused(edited.after, /edited after loading/);
      const gone = await issue();
      await content.withdraw({ itemId: gone.first.itemId }, WEBMASTER);
      await refused(gone.after, /is withdrawn, and approval\.replaces\.state says live/);
    });
  });

  it('replaces an issue with a withheld mark that only ever was in the members file', async () => {
    const marks: Mark[] = [...FIRST, { quote: '850-555-0123', category: 'member_phone' }];
    const membersPdf = await linesPdf([...SHARED, MINUTES, 'Late: 850-555-0123', MEMBERS_ONLY]);
    const at = await issue({ before: { marks, membersPdf, publicPdf: await linesPdf([...SHARED, MINUTES]), cutLines: ['Late: 850-555-0123', MEMBERS_ONLY], notInPublic: { member_phone: 1 } }, after: { publicPdf: await linesPdf(SHARED), cutLines: ['Late: 850-555-0123', ...CUT], marks: [...marks, ALL.at(-1) as Mark] } });
    expect(await apply(at.after)).toMatchObject({ status: 'replaced', gone: { member_name: 1 }, notInPublic: { member_phone: 1 } });
  });

  describe('approved links', () => {
    let n = 100;
    const links = (): IssueLinks => ({ public: [webLink(++n, 'https://example.org/games'), mailLink(++n)], members: [webLink(++n, 'https://example.org/games')] });
    const linked = (value: IssueLinks): Options => ({ links: value });

    it('refuses a bundle that would lose them, for either file', async () => {
      const at = await issue({ before: linked(links()) });
      await refused({ ...at.after, links: undefined }, /live public file has approved links/);
      await refused({ ...at.after, ...linked({ ...links(), public: [] }) }, /live public file has approved links/);
      await refused({ ...at.after, ...linked({ ...links(), members: [] }) }, /live members file has approved links/);
    });

    it("attaches the bundle's own, approved for the new files, and refuses one that was turned off", async () => {
      const first = links();
      const at = await issue({ before: linked(first) });
      await api.pool.query(`SELECT pdf_link_disable($1, 'parked', 'svc-nwfl-linkcheck', NULL)`, [first.public[1]!.id]);
      await refused({ ...at.after, ...linked(links()) }, /links\.public\[1\]: this link was turned off/);
      // By its place in the list as approved: a link left out before it counts.
      const more = links();
      await refused({ ...at.after, ...linked({ ...more, public: [webLink(++n, 'https://www.nwflorida.us/games'), ...more.public] }) }, /links\.public\[2\]: this link was turned off/);
      const next = links();
      const fresh = { ...next, public: next.public.slice(0, 1) };
      const result = await apply({ ...at.after, ...linked(fresh) });
      const { rows } = await api.pool.query<{ id: string }>(`SELECT id FROM pdf_link WHERE file_id = ANY($1) ORDER BY id`, [[result.publicFileId, result.membersFileId]]);
      expect(rows.map((row) => row.id)).toEqual([...fresh.public, ...fresh.members].map((link) => link.id).sort());
    });
  });

  describe('a failure part way', () => {
    /** The app's pool, whose connections fail at the first statement `at` matches: once it has run, or in its place. */
    const failing = (at: RegExp, instead = false): { db: Db; hit: () => number } => {
      let hits = 0;
      const db = {
        query: api.pool.query.bind(api.pool),
        connect: async () => {
          const client = await api.pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              if (!at.test(text)) return client.query(text, values);
              hits++;
              if (!instead) await client.query(text, values);
              throw new Error('injected');
            },
            release: (destroy?: boolean) => client.release(destroy),
          };
        },
      };
      return { db: db, hit: () => hits };
    };

    it('anchors the marks, the long part, before it holds the ledger: another writer is not kept waiting', async () => {
      const at = await issue();
      const tried: string[] = [];
      const db = {
        query: api.pool.query.bind(api.pool),
        connect: async () => {
          const client = await api.pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              if (/pdf_original_put|pdf_original_read/.test(text)) {
                tried.push(
                  await owner.query(`SELECT 1 FROM publication_ledger_head FOR UPDATE NOWAIT`).then(
                    () => 'free',
                    (error: Error) => error.message,
                  ),
                );
              }
              return client.query(text, values);
            },
            release: (destroy?: boolean) => client.release(destroy),
          };
        },
      };
      expect((await apply(at.after, db)).status).toBe('replaced');
      expect(tried).toEqual(['free', 'free', 'free']);
    });

    it.each([
      ['after the slug change', /UPDATE content_item SET slug/, false],
      ['after the withdrawal', /UPDATE content_item SET state = 'withdrawn'/, false],
      ['after the withdrawal is audited', /INSERT INTO audit_event/, false],
      ['once the new item is there', /INSERT INTO content_item/, false],
      ['after an original is stored', /pdf_original_put/, false],
      ['after a mark is added', /redaction_mark_add_file/, false],
      ['after publishing', /status = 'approved', published_at/, false],
      ['at the commit', /^COMMIT/, true],
    ] as const)('%s leaves the old issue live, at its slug, with its copies served', async (_label, at, instead) => {
      const it3 = await issue();
      await work();
      const copies = async () => [await bytesOf(it3.first.publicFileId), await bytesOf(it3.first.membersFileId, MEMBER)].map((copy) => (typeof copy === 'string' ? copy : hex(copy)));
      const served = await copies();
      for (const sha of served) expect(sha).toMatch(/^[0-9a-f]{64}$/);
      const pages = await indexed(it3.first.itemId);
      const before = await snapshot();
      const { db, hit } = failing(at, instead);
      await expect(apply(it3.after, db)).rejects.toThrow('injected');
      expect(hit()).toBe(1);
      expect(await snapshot()).toEqual(before);
      expect(await itemRow(it3.first.itemId)).toEqual({ slug: it3.slug, state: 'published' });
      expect(await copies()).toEqual(served);
      expect(await indexed(it3.first.itemId)).toEqual(pages);
      // And the same bundle goes through afterwards.
      expect((await apply(it3.after)).status).toBe('replaced');
    }, 60_000);
  });

  describe('two runs at once', () => {
    it('the same bundle twice: one replaces, the other finds it unchanged', async () => {
      for (let round = 0; round < 3; round++) {
        const at = await issue();
        const runs = await Promise.all([apply(at.after), apply(at.after)]);
        expect(runs.map((run) => run.status).sort()).toEqual(['replaced', 'unchanged']);
        expect(runs[0].itemId).toBe(runs[1].itemId);
        expect((await api.pool.query(`SELECT 1 FROM content_item WHERE slug LIKE $1`, [`${at.slug}%`])).rowCount).toBe(2);
      }
    }, 60_000);

    it('two different replacements of one file: one wins, the other is refused', async () => {
      const at = await issue();
      const other: Options = { ...at.after, publicPdf: await linesPdf([`Pensa Mensa ${at.period}`, ...SHARED.slice(0, -1)]), cutLines: [KEPT, ...CUT] };
      const runs = await Promise.allSettled([apply(at.after), apply(other)]);
      expect(runs.map((run) => run.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = runs.find((run) => run.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(LoadError);
      expect((lost.reason as Error).message).toMatch(/not the sha256 of .*public original/);
      expect((await api.pool.query(`SELECT 1 FROM content_item WHERE slug LIKE $1`, [`${at.slug}%`])).rowCount).toBe(2);
    });

    it('an officer taking the issue down first: the run waits, then is refused', async () => {
      const at = await issue();
      const holder = await api.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [at.first.itemId]);
        const run = apply(at.after).then(
          () => 'went through',
          (error: Error) => error.message,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        await holder.query('COMMIT');
        expect(await run).toMatch(/is withdrawn, and approval\.replaces\.state says live/);
      } finally {
        holder.release();
      }
    });
  });

  it('prints ids and counts only: the new item, the old one, and the marks gone by category', async () => {
    const at = await issue();
    // The database behind TLS, as a production program needs it (db/pool.ts).
    const server = await tlsPg(url as string);
    onTestFinished(() => server.close());
    const env = server.production(urlFor(APP, APP_PW, database));
    const lines: string[] = [];
    const json = JSON.stringify(await issueJson(at.after));
    expect(await runLoad(['-'], env, stdinOf(json), (line) => lines.push(line))).toBe(0);
    expect(await runLoad(['-'], env, stdinOf(json), (line) => lines.push(line))).toBe(0);
    const id = '[0-9a-f-]{36}';
    expect(lines[0]).toMatch(new RegExp(`^replaced: item ${id}, public file ${id}, members file ${id}, 6 marks, in place of item ${at.first.itemId}, marks gone from the public file: member_name 1, marks not in it: none, cuts: ranges of words 2, pictures 0, pictures painted over 0, pages with no word 0$`));
    expect(lines[1]).toMatch(new RegExp(`^unchanged: item ${id}, public file ${id}, members file ${id}, 6 marks$`));
  });

  // Last, on a new database: a policy change makes every copy in it again.
  describe('when the public policy withholds names', () => {
    let shown: Issue;
    let replaced: LoadResult;

    beforeAll(async () => {
      await stop();
      await start();
      shown = await issue();
      replaced = await apply(shown.after);
      await api.pool.query(`SELECT redaction_propose('nwflorida', 'public', 'member_name', 'redact', 'sub-officer', ARRAY['nwfl-officers'], NULL)`);
    }, 60_000);

    it('refuses a replacement whose public file no longer reads a marked name: read from the policy as it stands', async () => {
      const at = await issue({ before: { publicInputHash: await nameHash(FIRST, 'old') } });
      await refused({ ...at.after, publicInputHash: await nameHash(ALL, 'new') }, /marks\[4\]: the public policy withholds it/);
    });

    it('an issue replaced while names were shown stays listed, and its public copy withholds the names it holds', async () => {
      await work();
      const listed = (await api.client(ContentService).listPublishedItems({ pageSize: 50 }, {})).items.some((item) => item.id === replaced.itemId);
      const text = await extractAll((await bytesOf(replaced.publicFileId)) as Buffer);
      expect(listed).toBe(true);
      for (const quote of [NAME, NAME_2]) expect(text).not.toContain(quote);
      expect(text).toContain(KEPT);
    }, 60_000);

    /** The public input hash of the next issue's file while names are withheld too: as the officer_contact category, which the public redacts and members see. */
    async function nameHash(marks: Mark[], which: 'old' | 'new'): Promise<string> {
      const n = which === 'old' ? made : made - 1;
      const period = `${2000 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
      return publicInputHash(await (which === 'old' ? oldPublic : newPublic)(period), marks.map((mark) => (mark.category === 'member_name' ? { ...mark, category: 'officer_contact' } : mark)));
    }
  });
});
