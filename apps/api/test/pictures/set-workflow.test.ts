// A picture set through the workflow every piece takes (content/workflow.ts), over the api's own calls:
//   CLOSED   until the release opens the sets there is no new one, and one that is there is read, not sent.
//   READY    what is missing is said in sentences, picture by picture; never the newsletter, an edition or email.
//   HASH     a form of its own over every fact; worked out again at Approve, so nothing changed behind it gets through.
//   CARRY    an edited set and a restored one keep their pictures, but a removed one.
//   LISTS    a published set is still in no list, search or issue.
// Every person and text is made up.
import { type Client, Code } from '@connectrpc/connect';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ContentKind, ContentService, ItemState, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { PROBLEM_WORDS } from '../../src/pictures/set.js';
import { type Api, MEMBER, OFFICER, as, dump, insertId, startApi } from '../helpers/api.js';
import { enterPicture, openSets, storedPicture } from '../helpers/picture-sets.js';
import { MIGRATOR, MIGRATOR_PW, live, url, urlFor, withClient } from '../helpers/pg.js';

const PUB = as('pub-token');
const TREASURER = as('treasurer-token');
const WEBMASTER = as('webmaster-token');
const WEBSITE = { website: true, newsletter: false, email: false };

describe.skipIf(!live)('a picture set in the workflow', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let office: string;
  let edition: string;
  let n = 0;

  const make = async (count = 2, facts: Record<string, unknown> = {}): Promise<{ item: string; pictures: string[] }> => {
    n += 1;
    const { item } = await content.createItem({ kind: ContentKind.PICTURE_SET, officeId: office, slug: `set-${n}`, title: `Zebrafish lunch ${n}` }, PUB);
    const pictures: string[] = [];
    for (let at = 1; at <= count; at += 1) {
      const id = await storedPicture(api.pool, item!.id);
      await enterPicture(api.pool, item!.id, id, at, facts);
      pictures.push(id);
    }
    return { item: item!.id, pictures };
  };
  const ready = async (item: string): Promise<Uint8Array> => (await content.markReady({ itemId: item, targets: WEBSITE }, PUB)).item!.working!.contentHash;
  const publish = async (item: string): Promise<void> => {
    const contentHash = await ready(item);
    await content.approve({ itemId: item, contentHash }, TREASURER);
    await content.publish({ itemId: item, contentHash, republishWithdrawn: true }, WEBMASTER);
  };
  const shown = async (item: string): Promise<string[]> =>
    (
      await api.pool.query<{ id: string }>(
        `SELECT e.picture_id AS id FROM content_item i JOIN picture_entry e ON e.version_id = i.live_version_id WHERE i.id = $1 AND picture_servable(e.picture_id, 'public') ORDER BY e.position`,
        [item],
      )
    ).rows.map((row) => row.id);
  /** A change behind the api's back, with the database's own freeze off. */
  const past = async (sql: string, values: unknown[]): Promise<void> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    await withClient(target.toString(), async (root) => {
      await root.query(`SET session_replication_role = replica`);
      await root.query(sql, values);
    });
  };

  beforeAll(async () => {
    api = await startApi('nwfl_set_flow');
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'elected') RETURNING id`);
    edition = await insertId(api.pool, `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2036-01', 'Made-up issue', 'regular', '2036-01-01', '2036-02-28', 'collecting') RETURNING id`);
    // An office event with an address nobody has checked: it holds up an article of the office, and no picture set.
    await api.pool.query(`INSERT INTO event_occurrence (title, starts_at, status, visibility, url, owner_office_id) VALUES ('Made-up talk', '2026-11-05T18:00:00Z', 'scheduled', 'public', 'https://site.example/talk', $1)`, [office]);
  });
  beforeEach(() => openSets(api.db));
  afterAll(async () => {
    await api?.close();
  });

  describe('CLOSED', () => {
    it('refuses a new set, with nothing written; one that is there is still read, and withdrawn', async () => {
      const [{ item }, live] = [await make(), await make()];
      await publish(live.item);
      const newId = randomUUID();
      const again = { kind: ContentKind.PICTURE_SET, officeId: office, slug: 'made-while-open', title: 'Made while open', newId };
      await content.createItem(again, PUB);
      const written = async () => (await api.pool.query<Record<string, string>>(`SELECT (SELECT count(*) FROM content_item) AS items, (SELECT count(*) FROM content_version) AS versions, (SELECT count(*) FROM audit_event) AS audits`)).rows;
      await openSets(api.db, false);
      const before = await written();
      for (const more of [{}, { newId: randomUUID() }]) {
        await expect(content.createItem({ kind: ContentKind.PICTURE_SET, officeId: office, slug: 'made-while-closed', title: 'Too early', ...more }, PUB)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'Picture sets are not open yet.' });
      }
      expect(await written()).toEqual(before);
      // Whoever may not write for the office is told that, as ever; a form sent twice is told what it made; other pieces go on.
      await expect(content.createItem({ kind: ContentKind.PICTURE_SET, officeId: office, slug: 'not-theirs', title: 'x' }, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect((await content.createItem(again, PUB)).already).toBe(true);
      await expect(content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'an-article', title: 'An article' }, PUB)).resolves.toBeDefined();
      expect((await content.getWorkingItem({ itemId: item }, PUB)).item).toMatchObject({ id: item, state: ItemState.DRAFT });
      expect((await content.withdraw({ itemId: live.item }, PUB)).item!.state).toBe(ItemState.WITHDRAWN);
      await openSets(api.db);
      await expect(make()).resolves.toBeDefined();
    });

    it('waits for a closing that is under way, and then refuses', async () => {
      const outcome = await withClient(urlFor(MIGRATOR, MIGRATOR_PW, api.db), async (owner) => {
        await owner.query('BEGIN');
        await owner.query(`SELECT picture_sets_open(false, 'system:made-up-release', NULL)`);
        const made = make().then(() => 'made', (error: { rawMessage: string }) => error.rawMessage);
        expect(await Promise.race([made, new Promise((resolve) => setTimeout(resolve, 200, 'waits'))])).toBe('waits');
        await owner.query('COMMIT');
        return made;
      });
      expect(outcome).toBe('Picture sets are not open yet.');
    });

    it('says why a set that is there cannot be sent, approved or published now', async () => {
      const [fresh, sent, cleared] = [await make(), await make(), await make()];
      const sentHash = await ready(sent.item);
      const clearedHash = await ready(cleared.item);
      await content.approve({ itemId: cleared.item, contentHash: clearedHash }, TREASURER);
      await openSets(api.db, false);
      const closed = { code: Code.FailedPrecondition, rawMessage: 'Picture sets are not open yet. The set is kept as it is.' };
      await expect(ready(fresh.item)).rejects.toMatchObject(closed);
      await expect(content.approve({ itemId: sent.item, contentHash: sentHash }, TREASURER)).rejects.toMatchObject(closed);
      await expect(content.publish({ itemId: cleared.item, contentHash: clearedHash }, WEBMASTER)).rejects.toMatchObject(closed);
      await expect(content.sendBack({ itemId: sent.item, note: 'Later, please.' }, TREASURER)).resolves.toBeDefined();
    });
  });

  describe('READY', () => {
    it('says what is missing in sentences, by the picture it is missing from, in their order', async () => {
      const { item } = await make(1);
      await enterPicture(api.pool, item, await storedPicture(api.pool, item), 2, { alt_text: null, people: 'not_sure' });
      await enterPicture(api.pool, item, await storedPicture(api.pool, item), 3, { child: 'yes' });
      await expect(ready(item)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: `Picture 2: ${PROBLEM_WORDS['alt_text_missing']} Picture 2: ${PROBLEM_WORDS['people_not_sure']} Picture 3: ${PROBLEM_WORDS['child_shown']}`,
      });
      const empty = await make(0);
      await expect(ready(empty.item)).rejects.toMatchObject({ rawMessage: PROBLEM_WORDS['no_pictures'] });
    });

    it('has a sentence for every problem the database can name', async () => {
      const { rows } = await api.pool.query<{ src: string }>(`SELECT string_agg(prosrc, ' ') AS src FROM pg_proc WHERE proname IN ('picture_set_problems', 'picture_rule_refuses')`);
      const named = [...rows[0]!.src.matchAll(/(?:\('|SELECT (?:NULL::uuid, |e\.picture_id, )?')([a-z_]+)'/g)].map((m) => m[1]!);
      expect(named.length).toBeGreaterThan(20);
      expect([...new Set(named)].sort()).toEqual(Object.keys(PROBLEM_WORDS).sort());
      for (const words of Object.values(PROBLEM_WORDS)) expect(words).toMatch(/^[A-Z].*\.$/);
    });

    it('goes to the website only: by itself when nothing is said, and refused when more is asked', async () => {
      const { item } = await make();
      for (const asked of [{ targets: { ...WEBSITE, newsletter: true } }, { targets: { ...WEBSITE, email: true } }, { editionId: edition }, { printAsIs: true }]) {
        await expect(content.markReady({ itemId: item, ...asked }, PUB), JSON.stringify(asked)).rejects.toMatchObject({ code: Code.InvalidArgument });
      }
      const { item: sent } = await content.markReady({ itemId: item }, PUB);
      expect(sent?.working?.targets).toMatchObject(WEBSITE);
      const contentHash = sent!.working!.contentHash;
      await expect(content.approve({ itemId: item, contentHash, targets: { ...WEBSITE, newsletter: true } }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.approve({ itemId: item, contentHash, editionId: edition }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.approve({ itemId: item, contentHash }, TREASURER)).resolves.toBeDefined();
    });

    it('has no text, byline or officers-only form of its own', async () => {
      const save = { itemId: (await make()).item, title: 'Zebrafish lunch', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' };
      await expect(content.saveDraft({ ...save, bodyMarkup: 'Some text.' }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.saveDraft({ ...save, visibility: ItemVisibility.OFFICERS }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.saveDraft(save, PUB)).resolves.toBeDefined();
      await expect(content.createItem({ kind: ContentKind.PICTURE_SET, officeId: office, slug: 'by-someone', title: 'x', onBehalfOf: 'Pat Example' }, PUB)).rejects.toMatchObject({ code: Code.InvalidArgument });
    });
  });

  describe('HASH', () => {
    const recorded = async (item: string): Promise<string> =>
      (await api.pool.query<{ h: string }>(`SELECT encode(v.content_hash, 'hex') AS h FROM content_item i JOIN content_version v ON v.id = i.working_version_id WHERE i.id = $1`, [item])).rows[0]!.h;

    it('is the same for the same set, and a new one after an edit', async () => {
      const { item, pictures } = await make();
      const first = Buffer.from(await ready(item)).toString('hex');
      await content.sendBack({ itemId: item, note: 'Again.' }, TREASURER);
      expect(Buffer.from(await ready(item)).toString('hex')).toBe(first);
      await content.sendBack({ itemId: item, note: 'Again.' }, TREASURER);
      await api.pool.query(`UPDATE picture_entry SET crop = 'left' WHERE picture_id = $1`, [pictures[0]]);
      expect(Buffer.from(await ready(item)).toString('hex')).not.toBe(first);
    });

    it('covers every column of an entry, every place and every copy: changed behind the freeze, Approve refuses', async () => {
      const series = await insertId(api.pool, `INSERT INTO event_series (slug, title, category, recurrence, area, starts_on) VALUES ('made-up-lunch', 'Made-up lunch', 'lunch', 'FREQ=MONTHLY;BYDAY=2FR', 'elsewhere', '2026-01-09') RETURNING id`);
      const changes: Record<string, unknown> = {
        position: 9, caption: 'Another caption', alt_text: 'Another description of it', taken_month: '2026-09-01', series_id: series, people: 'all_agreed', consent_how: 'by_email', consent_on: '2026-10-06',
        consent_office_id: office, names_in_text: 'first_names_agreed', child: 'yes', taken_at_home: 'yes', private_details: 'some', rights: 'agreed', credit: 'Pat Example', crop: 'top', audience: 'members',
      };
      const { rows } = await api.pool.query<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'picture_entry' AND column_name NOT IN ('version_id', 'picture_id', 'item_id') ORDER BY 1`);
      expect(rows.map((row) => row.c)).toEqual(Object.keys(changes).sort());
      const behind: Array<[string, string, unknown[]]> = [
        ...Object.entries(changes).map(([column, value]): [string, string, unknown[]] => [column, `UPDATE picture_entry SET ${column} = $2 WHERE picture_id = $1`, [value]]),
        ['place', `INSERT INTO picture_place (version_id, picture_id, place) SELECT version_id, picture_id, $2 FROM picture_entry WHERE picture_id = $1`, ['home']],
        ['place taken', `DELETE FROM picture_place WHERE picture_id = $1 AND $2 = 'x'`, ['x']],
        ['copy', `UPDATE picture_rendition SET sha256 = $2 WHERE picture_id = $1 AND rendition = 'webp_512'`, [Buffer.alloc(32, 7)]],
        ['picture taken out', `DELETE FROM picture_entry WHERE picture_id = $1 AND $2 = 'x'`, ['x']],
      ];
      for (const [what, sql, values] of behind) {
        const { item, pictures } = await make(2);
        if (what === 'place taken') await api.pool.query(`INSERT INTO picture_place (version_id, picture_id, place) SELECT version_id, picture_id, 'join' FROM picture_entry WHERE picture_id = $1`, [pictures[0]]);
        const contentHash = await ready(item);
        await past(sql, [pictures[0], ...values]);
        await expect(content.approve({ itemId: item, contentHash }, TREASURER), what).rejects.toMatchObject({ code: Code.Aborted });
        expect(await recorded(item), what).toBe(Buffer.from(contentHash).toString('hex'));
      }
    });

    it('leaves the hash of every other kind as it was', async () => {
      const { item } = await content.createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'plain-article', title: 'Plain article' }, PUB);
      const sent = await content.markReady({ itemId: item!.id, targets: WEBSITE }, PUB);
      expect(sent.item?.working?.contentHash).toHaveLength(32);
      // The office's unchecked event link holds an article up, as before; a set is not held by it.
      await expect(content.approve({ itemId: item!.id, contentHash: sent.item!.working!.contentHash }, TREASURER)).rejects.toMatchObject({ code: Code.FailedPrecondition });
    });
  });

  describe('CARRY', () => {
    it('a set edited after publishing, and one taken down and restored, still show their pictures; a removed one stays removed', async () => {
      const { item, pictures } = await make(3);
      const [a, b, c] = pictures as [string, string, string];
      await publish(item);
      expect(await shown(item)).toEqual([a, b, c]);
      await content.saveDraft({ itemId: item, title: 'Zebrafish lunch, again', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, PUB);
      expect(await shown(item)).toEqual([a, b, c]);
      await publish(item);
      expect(await shown(item)).toEqual([a, b, c]);

      await api.pool.query(`SELECT picture_take_down($1, 'asked', 'sub-admin', ARRAY['nwfl-admin'], NULL)`, [b]);
      expect(await shown(item)).toEqual([a, c]);
      await content.withdraw({ itemId: item }, PUB);
      expect(await shown(item)).toEqual([]);
      const restored = await content.restore({ itemId: item }, PUB);
      expect(restored.item?.state).toBe(ItemState.WITHDRAWN);
      await publish(item);
      expect(await shown(item)).toEqual([a, c]);
    });

    it('lets the Admin edit it for the office, and leaves nothing behind when the carry is refused', async () => {
      const { item } = await make(1);
      await publish(item);
      const save = { itemId: item, title: 'Zebrafish', summary: '', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' };
      await expect(content.saveDraft(save, TREASURER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect((await api.pool.query(`SELECT 1 FROM content_version WHERE item_id = $1`, [item])).rowCount).toBe(1);
      await expect(content.saveDraft(save, as('admin-token'))).resolves.toBeDefined();
      expect((await api.pool.query(`SELECT 1 FROM content_item i JOIN picture_entry e ON e.version_id = i.working_version_id WHERE i.id = $1`, [item])).rowCount).toBe(1);
    });
  });

  describe('LISTS', () => {
    it('a published set is in the officers\' queue, and in no list, search, index or page', async () => {
      const { item } = await make(1);
      await publish(item);
      expect(dump(await content.listWorkingItems({ states: [ItemState.PUBLISHED] }, OFFICER))).toContain(item);
      expect((await content.getWorkingItem({ itemId: item }, OFFICER)).item?.kind).toBe(ContentKind.PICTURE_SET);
      for (const reader of [{}, MEMBER, OFFICER]) {
        expect(dump(await content.listPublishedItems({}, reader))).not.toContain(item);
        expect(dump(await content.listPublishedItems({ kind: ContentKind.PICTURE_SET }, reader))).not.toContain(item);
        await expect(content.getPublishedItem({ slug: item }, reader)).rejects.toMatchObject({ code: Code.NotFound });
        expect((await api.client(SearchService).search({ query: 'zebrafish' }, reader)).hits).toEqual([]);
      }
      expect((await api.pool.query(`SELECT 1 FROM search_item_public UNION ALL SELECT 1 FROM search_item_members`)).rowCount).toBe(0);
    });
  });
});
