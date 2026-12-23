// A kind of piece this api does not know (event pictures): it is on no list, no page, no search, no issue and no
// officers' screen, so an api rolled back past the release that brought a kind says nothing of its pieces, not even a
// title. Two kinds are tried: 'picture_set', which the database already has, and 'poem', which stands for any later
// one (the database's own list of kinds is lifted here to let it in).
//   LISTS     published items, one item by its address, a file's name, the search and its index, the ledger.
//   NEWSLETTER every way into an issue, open and frozen, for the Editor and the newsletter agent.
//   OFFICERS  the queue, an item and every step on it, for a kind the api cannot show an officer; the link checker.
//             (The api knows a picture set there: test/pictures/set-workflow.test.ts.)
//   LOADER    the issue loader never touches one.
//   REVIEWED  each file that reads content items is named here, so a new reader is looked at.
// Beside each stands an article in the same place, which IS found: a read that finds nothing for anyone cannot pass.
// Every text is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow, PENDING, UNPLACED } from '../../src/content/editions.js';
import { KINDS } from '../../src/content/enums.js';
import { servableFile } from '../../src/content/files.js';
import { openPlaces } from '../../src/content/layout.js';
import { awaitingVerdicts } from '../../src/content/link-check.js';
import { LISTED_KINDS } from '../../src/content/readable.js';
import { inTransaction } from '../../src/db/tx.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService, ItemState, ItemVisibility, WorkingItemList } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { recordAll, recordItems } from '../../src/ledger/ledger.js';
import { LOADER, applyBundle, parseBundle } from '../../src/load/load.js';
import { PINNABLE, editionItems, proofItems } from '../../src/newsletter/export.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { backfillItems } from '../../src/search/backfill.js';
import { type Api, MEMBER, NOW, OFFICER, as, dump, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { MIGRATOR, MIGRATOR_PW, live, url, urlFor } from '../helpers/pg.js';
import { issueJson } from '../load/bundle.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

describe('the kinds this api knows', () => {
  it('lists seven kinds, by name: a new one is shown only once it is added on purpose', () => {
    expect([...LISTED_KINDS]).toEqual(['article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page']);
    for (const kind of LISTED_KINDS) expect(Object.keys(KINDS)).toContain(kind);
  });

  it('REVIEWED: every file that reads content items or their live version, each looked at for kinds it does not know', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? (entry.name === 'gen' ? [] : files(path.join(dir, entry.name))) : [path.join(dir, entry.name)]));
    const readers = files(SRC)
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && /\b(FROM|JOIN)\s+content_item\b/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file));
    expect(readers.sort()).toEqual([
      'content/editions.ts', // the pieces waiting for an issue: listed kinds
      'content/files.ts', // a file by its published piece: readable()
      'content/layout-preferences.ts', // the kind and office of pieces already in an issue's proof
      'content/layout.ts', // the pieces picked for an issue: listed kinds; the pages: kind 'page'; the rest by officerItem
      'content/link-check.ts', // the addresses waiting for the link checker: listed kinds
      'content/link-gate.ts', // an item's office, once loadItem has let it through
      'content/service.ts', // every published read: readable()
      'content/workflow.ts', // loadItem and officerItem refuse a kind they do not know
      'db/new-id.ts', // whether the caller made a thing with this id; the item itself then comes from officerItem
      'ledger/ledger.ts', // ids only; what each audience is given comes from service.ts's query
      'load/load.ts', // refuses any item that is not a document it loaded itself
      'newsletter/export.ts', // the pieces of an issue: listed kinds
      'pictures/reader.ts', // picture sets alone, through their pictures; readers by picture_servable
      'redaction/marks.ts', // an item's office alone, to see who may mark it; every kind can be marked
      'search/backfill.ts', // ids only, re-recorded through the ledger
      'search/sql.ts', // readable()
    ]);
  });
});

describe.skipIf(!live).each(['picture_set', 'poem'])('a published %s, which is not on the list', (kind) => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let item: string;
  let version: string;
  let waiting: string;
  let openEdition: string;
  let frozenEdition: string;
  let file: string;
  const WORD = 'zebrafish';
  const CONTROL = 'marigold';

  /** Written with the triggers off: the state another release, or a mistake, could leave. */
  const past = async (sql: string, values: unknown[] = []): Promise<void> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    const root = new pg.Client({ connectionString: target.toString() });
    await root.connect();
    try {
      await root.query(`SET session_replication_role = replica`);
      await root.query(sql, values);
    } finally {
      await root.end();
    }
  };
  const editionRow = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0]!;
  const edition = (slug: string): Promise<string> =>
    insertId(api.pool, `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ($1, 'Made-up issue', 'regular', '2036-01-01', '2036-02-28', 'collecting') RETURNING id`, [slug]);
  const refused = async (call: Promise<unknown>): Promise<string> => {
    try {
      await call;
      return 'ok';
    } catch (error) {
      return Code[ConnectError.from(error).code];
    }
  };

  beforeAll(async () => {
    api = await startApi('nwfl_unknown_kind');
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, api.db) });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    openEdition = await edition('2036-01');
    frozenEdition = await edition('2036-03');
    // Both are published as articles for the open issue, with a file; one then becomes the unknown kind.
    const piece = (word: string) =>
      publishItem(api.pool, {
        slug: `${word}-lunch`,
        officeId: office,
        title: `${word} lunch`,
        summary: `A ${word} summary`,
        body: { blocks: [paragraph(text(`The ${word} text.`))] },
        editionId: openEdition,
        files: [{ objectKey: `${word}-file`, audience: 'public', bytes: randomBytes(9) }],
      });
    const alien = await piece(WORD);
    const article = await piece(CONTROL);
    [item, version] = [alien.itemId, alien.versionId];
    file = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1`, [version])).rows[0]!.id;
    // Each also has a version waiting for approval for the same issue, with a link in it.
    const link = JSON.stringify({ blocks: [paragraph({ type: 'link', href: 'https://site.example/made-up', children: [text('a link')] })] });
    for (const id of [item, article.itemId]) {
      const next = await insertId(
        api.pool,
        `INSERT INTO content_version (item_id, n, title, body_ast, created_by_sub, acting_office_id, edition_id) SELECT item_id, 2, title || ' again', $3, 'sub-pub', $2, edition_id FROM content_version WHERE item_id = $1 RETURNING id`,
        [id, office, link],
      );
      await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [id, next]);
      await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [next, randomBytes(32)]);
      if (id === item) waiting = next;
    }
    // Recorded and indexed first, as an api that knew the kind would leave them.
    await recordItems(api.pool, [item, article.itemId]);
    await owner.query(`ALTER TABLE content_item DROP CONSTRAINT content_item_kind_check`);
    await past(`UPDATE content_item SET kind = $2 WHERE id = $1`, [item, kind]);
    // Pinned in an issue that is frozen, placed in the open one, and printed in every issue.
    for (const [at, id] of [item, article.itemId].entries()) {
      await past(`INSERT INTO edition_item (edition_id, item_id, version_id) SELECT $1, id, live_version_id FROM content_item WHERE id = $2`, [frozenEdition, id]);
      await past(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', $2)`, [id, at + 1]);
    }
    await past(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [frozenEdition]);
  }, 120_000);
  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  const WHO = { everyone: {}, 'a member': MEMBER, 'an officer': OFFICER };

  it('LISTS: is in no list of published items, and at no address', async () => {
    const content = api.client(ContentService);
    for (const [who, reader] of Object.entries(WHO)) {
      const list = dump(await content.listPublishedItems({}, reader));
      expect(list, who).toContain(CONTROL);
      expect(list, who).not.toContain(WORD);
      expect(list, who).not.toContain(item);
      for (const address of [`${WORD}-lunch`, item]) expect(await refused(content.getPublishedItem({ slug: address }, reader)), who).toBe('NotFound');
      expect(await refused(content.getPublishedItem({ slug: `${CONTROL}-lunch` }, reader)), who).toBe('ok');
    }
    // Nor while it is taken down, when an article answers that it was.
    await past(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [item]);
    try {
      expect(await refused(content.getPublishedItem({ slug: item }, OFFICER))).toBe('NotFound');
    } finally {
      await past(`UPDATE content_item SET state = 'published', withdrawn_at = NULL WHERE id = $1`, [item]);
    }
  });

  it('LISTS: is not found by the search, even with its row still in the index; recorded again, nobody is given it and the row goes', async () => {
    const search = api.client(SearchService);
    const indexed = async (): Promise<string[]> =>
      (await owner.query<{ title: string }>(`SELECT title FROM search_item_public UNION ALL SELECT title FROM search_item_members ORDER BY 1`)).rows.map((row) => row.title);
    const given = async (): Promise<boolean[]> =>
      (await owner.query<{ given: boolean }>(`SELECT output_sha256 IS NOT NULL AS given FROM publication_ledger WHERE subject_id = $1 AND current_to IS NULL ORDER BY audience`, [version])).rows.map((row) => row.given);
    const find = async (when: string): Promise<void> => {
      for (const [who, reader] of Object.entries(WHO)) {
        expect((await search.search({ query: CONTROL }, reader)).hits.length, `${when}: ${who}`).toBeGreaterThan(0);
        expect((await search.search({ query: WORD }, reader)).hits, `${when}: ${who}`).toEqual([]);
      }
    };
    expect(await indexed()).toEqual([`${CONTROL} lunch`, `${CONTROL} lunch`, `${WORD} lunch`, `${WORD} lunch`]);
    expect(await given()).toEqual([true, true, true]);
    await find('as left');
    await backfillItems(api.pool);
    await find('after a start');
    await recordAll(api.pool);
    await find('recorded again');
    expect(await indexed()).toEqual([`${CONTROL} lunch`, `${CONTROL} lunch`]);
    expect(await given()).toEqual([false, false, false]);
  });

  it('LISTS: gives out no file of it', async () => {
    for (const audience of ['public', 'members', 'officers'] as const) expect(await servableFile(api.pool, file, audience), audience).toBeNull();
    const other = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE object_key = $1`, [`${CONTROL}-file`])).rows[0]!.id;
    expect(await servableFile(api.pool, other, 'public')).toEqual({ title: `${CONTROL} lunch` });
  });

  it('NEWSLETTER: is in no issue, open or frozen, by any way in', async () => {
    const ids = (rows: { item_id: string }[]): string[] => rows.map((row) => row.item_id);
    const [open, frozen] = [await editionRow(openEdition), await editionRow(frozenEdition)];
    for (const [what, rows] of Object.entries({ live: await editionItems(api.pool, open), proof: await proofItems(api.pool, open), frozenNow: await editionItems(api.pool, frozen), asFrozen: await editionItems(api.pool, open, true) })) {
      expect(ids(rows), what).not.toContain(item);
      expect(rows.length, what).toBe(1);
    }
    for (const id of [openEdition, frozenEdition]) expect((await api.pool.query<{ item: string }>(`SELECT i.id AS item ${PINNABLE}`, [id])).rows).toHaveLength(1);
    // Only by its standing place: the same, with the piece itself in no issue.
    await past(`UPDATE content_version SET edition_id = NULL WHERE item_id = $1`, [item]);
    try {
      expect(ids(await proofItems(api.pool, open))).not.toContain(item);
      const issue = dump(await api.client(ContentService).getEditionIssue({ editionId: openEdition, audience: Audience.MEMBERS }, as('editor-token')));
      expect(issue).toContain(CONTROL);
      expect(issue).not.toContain(WORD);
    } finally {
      await past(`UPDATE content_version SET edition_id = $2 WHERE item_id = $1`, [item, openEdition]);
    }
  });

  it("NEWSLETTER: is not among the pieces the Editor's screens offer, by the lists themselves: waiting for the issue, picked for it, or in none", async () => {
    // Asked directly: officerItem leaves the piece out as well, but only until a release teaches it the kind.
    const ids = async (sql: string, values: unknown[]): Promise<string[]> => (await api.pool.query<{ id: string }>(sql, values)).rows.map((row) => row.id);
    const picked = async (): Promise<string[]> => (await inTransaction(api.pool, (client) => openPlaces(client, openEdition))).picked.map((row) => row.item_id);
    for (const [what, list] of Object.entries({ waiting: await ids(PENDING, [openEdition]), picked: await picked() })) {
      expect(list, what).toHaveLength(1);
      expect(list, what).not.toContain(item);
    }
    await past(`UPDATE content_version SET edition_id = NULL`);
    try {
      const unplaced = await ids(UNPLACED, []);
      expect(unplaced).toHaveLength(1);
      expect(unplaced).not.toContain(item);
    } finally {
      await past(`UPDATE content_version SET edition_id = $1`, [openEdition]);
    }
  });

  it("NEWSLETTER: is named in no answer to the Editor or the newsletter agent", async () => {
    const content = api.client(ContentService);
    const newsletter = api.client(NewsletterService);
    const [EDITOR, AGENT] = [as('editor-token'), as('agent-token')];
    const answers: Record<string, unknown> = {
      issue: await content.getEditionIssue({ editionId: openEdition, audience: Audience.MEMBERS }, EDITOR),
      publicIssue: await content.getEditionIssue({ editionId: openEdition, audience: Audience.PUBLIC }, EDITOR),
      layout: await content.getEditionLayout({ editionId: openEdition }, EDITOR),
      items: await newsletter.listEditionItems({ editionId: openEdition }, AGENT),
      frozenItems: await newsletter.listEditionItems({ editionId: frozenEdition }, AGENT),
      exported: await newsletter.exportEdition({ editionId: openEdition, audience: Audience.MEMBERS }, AGENT),
    };
    for (const [what, answer] of Object.entries(answers)) {
      expect(dump(answer), what).toContain(CONTROL);
      expect(dump(answer), what).not.toContain(WORD);
    }
  });

  it.skipIf(Object.hasOwn(KINDS, kind))('OFFICERS: is in no queue, and no step can be taken on it: an approver would not see what they approve', async () => {
    const content = api.client(ContentService);
    const ADMIN = as('admin-token');
    for (const states of [[], [ItemState.PUBLISHED]]) {
      const queue = dump(await content.listWorkingItems({ states }, OFFICER));
      expect(queue).toContain(CONTROL);
      expect(queue).not.toContain(WORD);
    }
    // The list with its pages and its total: it neither counts it nor leaves a gap where it would be.
    const all = await content.listWorkingItems({ list: WorkingItemList.NEWS }, OFFICER);
    expect(dump(all)).toContain(CONTROL);
    expect(dump(all)).not.toContain(WORD);
    expect(all.total).toBe(all.items.length);
    for (let page = 1; page <= all.total; page += 1) expect((await content.listWorkingItems({ list: WorkingItemList.NEWS, pageSize: 1, page }, OFFICER)).items, `page ${page}`).toHaveLength(1);
    const contentHash = (await api.pool.query<{ h: Buffer }>(`SELECT content_hash AS h FROM content_version WHERE id = $1`, [waiting])).rows[0]!.h;
    const steps: Record<string, () => Promise<unknown>> = {
      get: () => content.getWorkingItem({ itemId: item }, OFFICER),
      preview: () => content.previewWorkingItem({ itemId: item }, OFFICER),
      history: () => content.listItemHistory({ itemId: item }, OFFICER),
      links: () => content.getItemLinks({ itemId: item }, OFFICER),
      save: () => content.saveDraft({ itemId: item, title: 'x', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, ADMIN),
      ready: () => content.markReady({ itemId: item }, ADMIN),
      approve: () => content.approve({ itemId: item, contentHash }, OFFICER),
      sendBack: () => content.sendBack({ itemId: item, note: 'x' }, OFFICER),
      publish: () => content.publish({ itemId: item, contentHash }, ADMIN),
      withdraw: () => content.withdraw({ itemId: item }, ADMIN),
      restore: () => content.restore({ itemId: item }, ADMIN),
    };
    for (const [step, call] of Object.entries(steps)) expect(await refused(call()), step).toBe('NotFound');
    expect((await api.pool.query(`SELECT status FROM content_version WHERE id = $1`, [waiting])).rows).toEqual([{ status: 'ready' }]);
  });

  it('OFFICERS: gives the link checker none of its addresses', async () => {
    const waitingIn = async () => [...(await inTransaction(api.pool, (client) => awaitingVerdicts(client, { logger: createStructuredLogger({ sink: () => {} }), now: () => NOW }))).values()].flat();
    const items = await waitingIn();
    expect(items).toHaveLength(1);
    expect(items).not.toContain(item);
  });

  it('LOADER: is never touched by the issue loader, even at its own address and as if it had written it', async () => {
    const before = (await owner.query(`SELECT * FROM content_item WHERE id = $1`, [item])).rows[0] as { slug: string };
    await past(`UPDATE content_item SET slug = 'pensa-mensa-2026-10' WHERE id = $1`, [item]);
    await past(`UPDATE content_version SET created_by_sub = $2 WHERE item_id = $1`, [item, LOADER]);
    try {
      await expect(applyBundle(api.pool, parseBundle(await issueJson()))).rejects.toThrow('was not written by the loader: it is never touched');
    } finally {
      await past(`UPDATE content_item SET slug = $2 WHERE id = $1`, [item, before.slug]);
    }
    expect((await owner.query(`SELECT * FROM content_item WHERE id = $1`, [item])).rows[0]).toEqual(before);
  });
});
