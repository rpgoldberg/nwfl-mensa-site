// ARCH-SCALE: the officers' lists with 201 newsletter issues and 199 other pieces published, over real gRPC against a
// real Postgres.
//   1. ListWorkingItems reads its items together: the number of statements does not grow with the number of items, and
//      each item is what GetWorkingItem gives.
//   2. Its two lists: the news (everything but the loaded issues) and the issues by their own date, in pages; an issue
//      the loader replaced is in neither; any other issue can still be found, and taken down.
//   3. ListPublishedItems by issue date: the current issue is first, however many older ones were loaded after it.
// Made-up people and text only.
import { toJson } from '@bufbuild/protobuf';
import { type Client, Code } from '@connectrpc/connect';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ContentItemSchema,
  ContentKind,
  ContentService,
  type ContentItem,
  ItemState,
  ItemVisibility,
  PublishedItemOrder,
  WorkingItemList,
} from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { monthly, superuser } from '../helpers/archive.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

const PUB = as('pub-token');
const TREASURER = as('treasurer-token');
const ADMIN = as('admin-token');
const WEBMASTER = as('webmaster-token');
const ISSUES = 201;
const NEWS = 199;
const EVERY = { states: [ItemState.PUBLISHED, ItemState.WITHDRAWN] };

describe.skipIf(!live)('the officers\' lists, with 400 pieces published', () => {
  let api: Api;
  let owner: pg.Client;
  let content: Client<typeof ContentService>;
  const offices: Record<string, string> = {};
  /** Oldest issue first. */
  const issues: Array<{ itemId: string; title: string }> = [];
  let sent = 0;
  let n = 0;

  const statements = async <T>(run: () => Promise<T>): Promise<{ result: T; count: number }> => {
    sent = 0;
    const result = await run();
    return { result, count: sent };
  };
  const audited = (rows: ReadonlyArray<{ itemId: string; versionId: string; at: string }>, action: string, actor = 'system:issue-loader', kind = 'system'): Promise<unknown> =>
    owner.query(
      `INSERT INTO audit_event (at, actor_kind, actor_sub, action, subject_kind, subject_id, item_id, version_id)
       SELECT t.at, $5, $4, $3, CASE WHEN $3 = 'withdraw' THEN 'content_item' ELSE 'content_version' END, CASE WHEN $3 = 'withdraw' THEN t.item ELSE t.version END::text, t.item, t.version
         FROM jsonb_to_recordset($1::jsonb) AS t (item uuid, version uuid, at timestamptz) WHERE $2`,
      [JSON.stringify(rows.map((row) => ({ item: row.itemId, version: row.versionId, at: row.at }))), true, action, actor, kind],
    );
  const ids = (items: readonly ContentItem[]): string[] => items.map((item) => item.id);
  const titles = (items: readonly ContentItem[]): string[] => items.map((item) => (item.live ?? item.working)?.title ?? '');
  const draft = async (options = PUB, office = 'publications'): Promise<string> => {
    const item = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: offices[office] as string, slug: `scale-item-${(n += 1)}`, title: 'Fall picnic' }, options)).item as ContentItem;
    await content.saveDraft({ itemId: item.id, title: 'Fall picnic', summary: 'Saturday', visibility: ItemVisibility.PUBLIC, bodyMarkup: 'Noon at the pier.' }, options);
    return item.id;
  };
  /** Every page of a list, one after another. */
  const all = async (list: WorkingItemList, pageSize: number, who = PUB): Promise<ContentItem[]> => {
    const out: ContentItem[] = [];
    for (let page = 1; ; page++) {
      const { items, total } = await content.listWorkingItems({ list, pageSize, page }, who);
      out.push(...items);
      if (items.length === 0 || out.length >= total) return out;
    }
  };

  beforeAll(async () => {
    api = await startApi('nwfl_officer_lists');
    api.pool.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      (client as { query: unknown }).query = (...args: unknown[]) => (sent++, query(...args));
    });
    owner = await superuser(api);
    content = api.client(ContentService);
    for (const [slug, title, active] of [['publications', 'Publications Officer', true], ['treasurer', 'Treasurer', true], ['webmaster', 'Webmaster', true], ['historian', 'Historian', false]] as const) {
      offices[slug] = await insertId(api.pool, `INSERT INTO office (slug, title, kind, active) VALUES ($1, $2, 'appointed', $3) RETURNING id`, [slug, title, active]);
    }
    const made: Array<{ itemId: string; versionId: string; at: string }> = [];
    // The newest issue was loaded first, the older ones after it, the oldest last.
    for (let k = ISSUES - 1; k >= 0; k--) {
      const at = new Date(Date.parse('2026-12-01T12:00:00Z') - k * 60_000).toISOString();
      const { slug, title } = monthly(k);
      const issue = await publishItem(api.pool, {
        slug, kind: 'document', officeId: offices['publications'] as string, title, summary: 'Volume 1, Number 1', body: { blocks: [] }, approvedAt: at,
        files: [{ objectKey: `${slug}.pdf`, audience: 'public' }, { objectKey: `${slug}-members.pdf`, audience: 'members' }],
      });
      issues.unshift({ itemId: issue.itemId, title });
      made.push({ ...issue, at });
    }
    for (let k = 0; k < NEWS; k++) {
      const at = new Date(Date.parse('2026-01-01T12:00:00Z') + k * 3_600_000).toISOString();
      const office = k % 50 === 1 ? 'treasurer' : k === 0 ? 'historian' : 'publications';
      made.push({ ...(await publishItem(api.pool, { slug: `scale-news-${k}`, officeId: offices[office] as string, title: `News ${k}`, body: { blocks: [paragraph(text(`News ${k}: call 850-555-0100.`))] }, approvedAt: at })), at });
    }
    await audited(made, 'create');
    await audited(made, 'approve');
    await owner.query('ANALYZE');
  }, 300_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('1. read together', () => {
    it('reads all 400 published pieces in a number of statements that does not grow with them, inside the site\'s time limit', async () => {
      const started = performance.now();
      const { result, count } = await statements(() => content.listWorkingItems(EVERY, PUB));
      expect(result.items).toHaveLength(ISSUES + NEWS);
      expect(performance.now() - started).toBeLessThan(3000);
      expect(count).toBeLessThanOrEqual(30);
    });

    it('gives each item as GetWorkingItem gives it: drafts, sent back, ready, approved, published, changed and taken down', async () => {
      const writing = await draft();
      const back = await draft();
      await content.markReady({ itemId: back }, PUB);
      await content.sendBack({ itemId: back, note: 'Which pier?' }, TREASURER);
      const ready = await draft(TREASURER, 'treasurer');
      await content.markReady({ itemId: ready }, TREASURER);
      const cleared = await draft();
      const hash = (await content.markReady({ itemId: cleared }, PUB)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId: cleared, contentHash: hash }, TREASURER);
      const changing = await draft();
      const live_ = (await content.markReady({ itemId: changing }, PUB)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId: changing, contentHash: live_ }, TREASURER);
      await content.publish({ itemId: changing, contentHash: live_ }, WEBMASTER);
      await content.saveDraft({ itemId: changing, title: 'Fall picnic, moved', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: 'Noon at the park.' }, PUB);
      const down = await draft();
      const gone = (await content.markReady({ itemId: down }, PUB)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId: down, contentHash: gone }, TREASURER);
      await content.publish({ itemId: down, contentHash: gone }, WEBMASTER);
      await content.withdraw({ itemId: down }, PUB);
      // A mark on one item changes what officers are given of it, and of no other.
      const marked = (await content.listWorkingItems({ ...EVERY, officeId: offices['treasurer'] as string }, PUB)).items[0]!.id;
      await owner.query(`SELECT redaction_mark_add('content_item', $1, 'body', '850-555-0100', 'member_address', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [marked]);
      const sample = [writing, back, ready, cleared, changing, down, marked, issues[0]!.itemId, issues.at(-1)!.itemId];
      for (const who of [PUB, TREASURER, WEBMASTER]) {
        const listed = [...(await content.listWorkingItems({}, who)).items, ...(await content.listWorkingItems(EVERY, who)).items];
        for (const id of sample) {
          const [inList, alone] = [listed.find((item) => item.id === id), (await content.getWorkingItem({ itemId: id }, who)).item];
          expect(JSON.stringify(toJson(ContentItemSchema, inList!)), id).toBe(JSON.stringify(toJson(ContentItemSchema, alone!)));
        }
      }
      const listed = (await content.listWorkingItems({}, PUB)).items;
      expect(listed.find((item) => item.id === back)?.working?.sendBackNote).toBe('Which pier?');
      expect(listed.find((item) => item.id === writing)?.working).toMatchObject({ sendBackNote: '', callerEdited: true });
      expect(listed.find((item) => item.id === ready)?.working?.callerEdited).toBe(false);
      expect(listed.find((item) => item.id === cleared)?.working?.approvedAsLabel).toBe('Treasurer');
      for (const id of [writing, back, ready, cleared]) await owner.query(`UPDATE content_item SET updated_at = now() WHERE id = $1`, [id]);
    });
  });

  describe('2. the two lists', () => {
    it('lists the issues by their own date, newest first, in pages that hold each one once', async () => {
      const first = await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 50 }, PUB);
      expect(first).toMatchObject({ total: ISSUES, list: WorkingItemList.ISSUES });
      expect(titles(first.items)).toEqual([...issues].reverse().slice(0, 50).map((issue) => issue.title));
      const every = await all(WorkingItemList.ISSUES, 50);
      expect(ids(every)).toEqual([...issues].reverse().map((issue) => issue.itemId));
      // Page 0 is page 1, and a page past the last is empty and still says how many there are.
      expect(ids((await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 50, page: 1 }, PUB)).items)).toEqual(ids(first.items));
      const past = await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 50, page: 9 }, PUB);
      expect(past).toMatchObject({ items: [], total: ISSUES });
    });

    it('lists the news without the issues, being written, published and taken down together, newest change first, each once', async () => {
      const writing = await draft();
      const every = await all(WorkingItemList.NEWS, 25);
      expect(every[0]?.id).toBe(writing);
      expect(new Set(ids(every)).size).toBe(every.length);
      expect(every.length).toBeGreaterThan(NEWS);
      const loaded = new Set(issues.map((issue) => issue.itemId));
      expect(every.filter((item) => loaded.has(item.id))).toEqual([]);
      const changed = every.map((item) => Number(item.lastChangedAt?.seconds ?? 0n));
      expect(changed).toEqual([...changed].sort((a, b) => b - a));
      const states = new Set(every.map((item) => item.state));
      for (const state of [ItemState.DRAFT, ItemState.READY, ItemState.PUBLISHED, ItemState.WITHDRAWN]) expect(states).toContain(state);
    });

    it('shows an issue in the news as well while a change to it is being written, and in the issues still', async () => {
      const { itemId, title } = issues[20]!;
      await content.saveDraft({ itemId, title, summary: 'Corrected', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, PUB);
      expect(ids((await content.listWorkingItems({ list: WorkingItemList.NEWS, pageSize: 25 }, PUB)).items)).toContain(itemId);
      expect(ids(await all(WorkingItemList.ISSUES, 100))).toContain(itemId);
    });

    it('lets an officer find the oldest issue and take it down; it stays in the list, as taken down', async () => {
      const oldest = issues[0]!;
      const last = await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 50, page: Math.ceil(ISSUES / 50) }, PUB);
      const found = last.items.at(-1)!;
      expect(found.id).toBe(oldest.itemId);
      await content.withdraw({ itemId: found.id }, PUB);
      const after = (await all(WorkingItemList.ISSUES, 50)).at(-1)!;
      expect(after).toMatchObject({ id: oldest.itemId, state: ItemState.WITHDRAWN });
    });

    it('leaves out an issue the loader replaced, and nothing an officer withdrew', async () => {
      const replaced = issues[5]!;
      const version = (await owner.query<{ v: string }>(`SELECT live_version_id AS v FROM content_item WHERE id = $1`, [replaced.itemId])).rows[0]!.v;
      await owner.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now(), slug = slug || '-replaced-' || id WHERE id = $1`, [replaced.itemId]);
      // Withdrawn by a person, whatever name they carry: still listed.
      await audited([{ itemId: replaced.itemId, versionId: version, at: '2026-12-02T12:00:00Z' }], 'withdraw', 'system:issue-loader', 'user');
      expect(ids(await all(WorkingItemList.ISSUES, 100))).toContain(replaced.itemId);
      await audited([{ itemId: replaced.itemId, versionId: version, at: '2026-12-02T12:00:00Z' }], 'withdraw');
      const answer = await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 100 }, PUB);
      expect(answer.total).toBe(ISSUES - 1);
      expect(ids(await all(WorkingItemList.ISSUES, 100))).not.toContain(replaced.itemId);
      expect(ids(await all(WorkingItemList.NEWS, 100))).not.toContain(replaced.itemId);
      // The read the site made before there were lists is as it was.
      expect(ids((await content.listWorkingItems(EVERY, PUB)).items)).toContain(replaced.itemId);
    });

    it('never shows a replaced issue in the news: no step gives it a change to write, and with one all the same it is still left out', async () => {
      const replaced = issues[5]!;
      for (const step of [
        () => content.saveDraft({ itemId: replaced.itemId, title: replaced.title, summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: 'x' }, PUB),
        () => content.restore({ itemId: replaced.itemId }, PUB),
      ]) {
        await expect(step()).rejects.toMatchObject({ code: Code.FailedPrecondition });
      }
      const working = await insertId(
        api.pool,
        `INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id) SELECT i.id, 2, 'A change', 'sub-author', i.office_id FROM content_item i WHERE i.id = $1 RETURNING id`,
        [replaced.itemId],
      );
      // An issue with a change being written is in the news (above): by hand, as no step does it.
      await owner.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [replaced.itemId, working]);
      try {
        for (const list of [WorkingItemList.NEWS, WorkingItemList.ISSUES]) expect(ids(await all(list, 100))).not.toContain(replaced.itemId);
        // The control: it is there to be left out.
        expect(ids((await content.listWorkingItems({}, PUB)).items)).toContain(replaced.itemId);
      } finally {
        await owner.query(`UPDATE content_item SET working_version_id = NULL WHERE id = $1`, [replaced.itemId]);
      }
    });

    it('lists, with `mine`, only what the caller may write for: their offices\', or every active office\'s for the Admin', async () => {
      const officesOf = async (who: typeof PUB): Promise<Set<string>> => {
        const seen = new Set<string>();
        for (const list of [WorkingItemList.NEWS, WorkingItemList.ISSUES]) for (const item of (await content.listWorkingItems({ list, mine: true }, who)).items) seen.add(item.officeId);
        return seen;
      };
      expect(await officesOf(PUB)).toEqual(new Set([offices['publications']]));
      expect(await officesOf(TREASURER)).toEqual(new Set([offices['treasurer']]));
      expect(await officesOf(WEBMASTER)).toEqual(new Set());
      expect(await officesOf(ADMIN)).toEqual(new Set([offices['publications'], offices['treasurer']]));
      const treasurer = await content.listWorkingItems({ list: WorkingItemList.NEWS, mine: true, pageSize: 2 }, TREASURER);
      expect(treasurer.items).toHaveLength(2);
      expect(treasurer.total).toBeGreaterThan(2);
    });

    it('gives at most a hundred a page, and refuses a page or a size below zero', async () => {
      expect((await content.listWorkingItems({ list: WorkingItemList.ISSUES, pageSize: 5000 }, PUB)).items).toHaveLength(100);
      for (const bad of [{ pageSize: -1 }, { pageSize: 10, page: -1 }]) {
        await expect(content.listWorkingItems({ list: WorkingItemList.ISSUES, ...bad }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      }
      await expect(content.listWorkingItems({ list: 9 as WorkingItemList }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
    });

    it('says nothing of lists to a request that names none', async () => {
      expect(await content.listWorkingItems({}, PUB)).toMatchObject({ total: 0, list: WorkingItemList.UNSPECIFIED });
    });
  });

  describe('3. the published issues by their own date', () => {
    const DOCUMENTS = { kind: ContentKind.DOCUMENT, pageSize: 50 };

    it('puts the current issue first, though 200 older ones were loaded after it; by publication it is not on the first page', async () => {
      const current = issues.at(-1)!;
      expect(ids((await content.listPublishedItems(DOCUMENTS)).items)).not.toContain(current.itemId);
      for (const who of [{}, PUB]) {
        const { items } = await content.listPublishedItems({ ...DOCUMENTS, order: PublishedItemOrder.ISSUE_DATE }, who);
        expect(titles(items).slice(0, 3)).toEqual([...issues].reverse().slice(0, 3).map((issue) => issue.title));
      }
    });

    it('goes through every issue once by its page tokens, then the other documents, the latest published first', async () => {
      for (const [k, at] of [[1, '2030-01-01T12:00:00Z'], [2, '2031-01-01T12:00:00Z']] as const) {
        await publishItem(api.pool, { slug: `bylaws-${k}`, kind: 'document', officeId: offices['publications'] as string, title: `Bylaws ${k}`, body: { blocks: [] }, approvedAt: at });
      }
      const seen: string[] = [];
      let pageToken = '';
      do {
        const answer = await content.listPublishedItems({ ...DOCUMENTS, order: PublishedItemOrder.ISSUE_DATE, pageToken });
        seen.push(...titles(answer.items));
        pageToken = answer.nextPageToken;
      } while (pageToken !== '');
      expect(seen.slice(-2)).toEqual(['Bylaws 2', 'Bylaws 1']);
      const down = new Set([issues[0]!.title, issues[5]!.title]);
      expect(seen.slice(0, -2)).toEqual([...issues].reverse().map((issue) => issue.title).filter((title) => !down.has(title)));
    });

    it('refuses one order\'s page token in the other, and an order it does not know', async () => {
      const byDate = (await content.listPublishedItems({ ...DOCUMENTS, order: PublishedItemOrder.ISSUE_DATE })).nextPageToken;
      const byTime = (await content.listPublishedItems(DOCUMENTS)).nextPageToken;
      await expect(content.listPublishedItems({ ...DOCUMENTS, pageToken: byDate })).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.listPublishedItems({ ...DOCUMENTS, order: PublishedItemOrder.ISSUE_DATE, pageToken: byTime })).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.listPublishedItems({ ...DOCUMENTS, order: 9 as PublishedItemOrder })).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
  });

  // A reader below the officers (the Webmaster or the Admin without the officers' group) reads through the public's or the
  // members' lens, which may leave a marked item out. What is left out is in no count, and leaves no gap in a page.
  describe('4. the counts and the pages rest on what this reader is given', () => {
    const LONE_WEBMASTER = as('lone-webmaster-token');
    const LONE_ADMIN = as('lone-admin-token');
    const { NEWS: news, ISSUES: loaded, UNSPECIFIED: neither } = WorkingItemList;
    let treasurers: string[];
    let hidden: string[];

    const wholeMark = (itemId: string): Promise<unknown> =>
      owner.query(`SELECT redaction_mark_add('content_item', $1, NULL, NULL, 'member_address', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [itemId]);
    /** Every page of a request, page by page: each must be full but the last. */
    const paged = async (request: Record<string, unknown>, pageSize: number, who: typeof PUB): Promise<{ sizes: number[]; found: string[]; totals: number[] }> => {
      const [sizes, found, totals]: [number[], string[], number[]] = [[], [], []];
      for (let page = 1; ; page++) {
        const answer = await content.listWorkingItems({ ...request, pageSize, page }, who);
        totals.push(answer.total);
        if (answer.items.length === 0) return { sizes, found, totals };
        sizes.push(answer.items.length);
        found.push(...ids(answer.items));
      }
    };

    beforeAll(async () => {
      treasurers = ids((await content.listWorkingItems({ list: news, officeId: offices['treasurer'] as string }, PUB)).items);
      expect(treasurers.length).toBeGreaterThanOrEqual(4);
      const issue = ids((await content.listWorkingItems({ list: loaded, pageSize: 3 }, PUB)).items);
      // The first and the third of the Treasurer's, and the second newest issue: a gap at a page's start and in its middle.
      hidden = [treasurers[0], treasurers[2], issue[1]] as string[];
      for (const id of hidden) await wholeMark(id);
      // A passage the item does not hold (an earlier version did): hidden too, as the lens cannot say what it covers.
      const drifted = treasurers[3] as string;
      await owner.query(`SELECT redaction_mark_add('content_item', $1, 'body', 'no such passage', 'member_address', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [drifted]);
      hidden.push(drifted);
    });

    it('counts none of an office whose every item is withheld from the reader', async () => {
      const only = await draft(PUB);
      await owner.query(`UPDATE content_item SET office_id = $2 WHERE id = $1`, [only, offices['webmaster']]);
      await wholeMark(only);
      const request = { list: news, officeId: offices['webmaster'] as string };
      expect(await content.listWorkingItems(request, PUB)).toMatchObject({ items: [{ id: only }], total: 1 });
      for (const paging of [{}, { pageSize: 10 }]) expect(await content.listWorkingItems({ ...request, ...paging }, LONE_WEBMASTER)).toMatchObject({ items: [], total: 0 });
      await owner.query(`UPDATE content_item SET office_id = $2 WHERE id = $1`, [only, offices['publications']]);
    });

    it.each([
      ['the news of one office', () => ({ list: news, officeId: offices['treasurer'] as string }), 2],
      ['the issues', () => ({ list: loaded }), 50],
      ['the news the Admin may write', () => ({ list: news, mine: true }), 50],
      ['published items of one office, in a list', () => ({ list: news, officeId: offices['treasurer'] as string, states: [ItemState.PUBLISHED] }), 2],
      ['published items, in neither list', () => ({ list: neither, officeId: offices['treasurer'] as string, states: [ItemState.PUBLISHED] }), 2],
    ] as const)('leaves no gap and no odd number: %s', async (_what, request, pageSize) => {
      for (const who of [LONE_ADMIN, ADMIN]) {
        const whole = ids((await content.listWorkingItems(request(), who)).items);
        const { sizes, found, totals } = await paged(request(), pageSize, who);
        expect(found).toEqual(whole);
        expect(sizes.slice(0, -1).every((size) => size === pageSize)).toBe(true);
        // In neither list there is no count at all.
        const total = (request()).list === neither ? 0 : whole.length;
        expect(new Set(totals)).toEqual(new Set([total]));
        expect((await content.listWorkingItems(request(), who)).total).toBe(total);
        // The control: the same marks take the items from the one reader, and leave them to the officer.
        expect(hidden.some((id) => whole.includes(id)), String(who === ADMIN)).toBe(who === ADMIN);
      }
    });

    // Two reasons at once, on both sides of a page border: marks, for one reader, and a kind this api does not know (as
    // after a step back from a release that brought one), for everyone.
    it('leaves out the items of a kind it does not know beside the marked ones, over a page border', async () => {
      const officeId = offices['webmaster'] as string;
      const made: string[] = [];
      for (let n = 0; n < 8; n++) made.push(await draft(PUB));
      const request = { list: news, officeId };
      try {
        await owner.query(`ALTER TABLE content_item DROP CONSTRAINT content_item_kind_check`);
        await owner.query(`UPDATE content_item SET office_id = $2 WHERE id = ANY($1::uuid[])`, [made, officeId]);
        const order = ids((await content.listWorkingItems(request, ADMIN)).items);
        expect(order).toHaveLength(8);
        // The 1st, 4th and 7th are of the other kind; the 2nd and the 5th are marked. Pages of 2.
        const unknown = [order[0], order[3], order[6]] as string[];
        const marked = [order[1], order[4]] as string[];
        await owner.query(`UPDATE content_item SET kind = 'made_up_kind' WHERE id = ANY($1::uuid[])`, [unknown]);
        for (const id of marked) await wholeMark(id);
        const known = order.filter((id) => !unknown.includes(id));
        expect(await paged(request, 2, ADMIN)).toEqual({ sizes: [2, 2, 1], found: known, totals: [5, 5, 5, 5] });
        expect(await paged(request, 2, LONE_ADMIN)).toEqual({ sizes: [2, 1], found: known.filter((id) => !marked.includes(id)), totals: [3, 3, 3] });
        await expect(content.getWorkingItem({ itemId: unknown[0] as string }, ADMIN)).rejects.toMatchObject({ code: Code.NotFound });
      } finally {
        await owner.query(`UPDATE content_item SET kind = 'article', office_id = $2 WHERE id = ANY($1::uuid[])`, [made, offices['publications']]);
      }
    });
  });
});
