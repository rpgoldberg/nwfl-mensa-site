// PUBLISH-TRUTH: what the officers chose for a piece is what the site's reads give. A published piece whose
// "Website" box is not ticked is in no read the site makes, for anyone, whoever asks and however (P1); a
// members-only piece of a kind the site shows the public no teaser of is not named to the public (P3, P4); a piece
// taken down and put back keeps its files, with nothing readable that was not before (P8). The newsletter's reads
// and the officers' screens are unchanged. Everything goes through the real workflow. Every name is made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContentItem, ContentKind, ContentService, FileAudience, ItemState, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { ledgerAsOf, renderVersion, verifyLedger } from '../../src/ledger/ledger.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { drain } from '../../src/pdf/regenerate.js';
import { storeOriginal } from '../../src/pdf/store.js';
import { backfillItems } from '../../src/search/backfill.js';
import { indexFile } from '../../src/search/pages.js';
import { type Api, as, dump, insertId, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { pagesPdf } from '../search/synthetic.js';

const PUB = as('pub-token');
const TREASURER = as('treasurer-token');
const WEBMASTER = as('webmaster-token');
const EDITOR = as('editor-token');
const READERS = { anyone: {}, member: as('member-token'), officer: as('officer-token'), admin: as('admin-token'), author: PUB };
const STORER = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };

const WEB_ONLY = { website: true, newsletter: false, email: false };
const PRINT_ONLY = { website: false, newsletter: true, email: false };

interface Made {
  kind?: ContentKind;
  visibility?: ItemVisibility;
  targets?: { website: boolean; newsletter: boolean; email: boolean };
  editionId?: string;
  body?: string;
  files?: ReadonlyArray<{ audience: 'public' | 'members' | 'officers'; words: string; pages?: number }>;
}

describe.skipIf(!live)('PUBLISH-TRUTH: the site shows what the officers chose', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let publications: string;
  let edition: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_truth', { search: { perSecond: 100_000, burst: 100_000 } });
    content = api.client(ContentService);
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    edition = await insertId(
      api.pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2027-02', 'February 2027', 'regular', '2027-02-01', '2027-03-31', 'collecting') RETURNING id`,
    );
  }, 120_000);
  afterAll(async () => {
    await api?.close();
  });

  /** Ready, approved by the Treasurer and published by the Webmaster: the working version as it stands. */
  const send = async (itemId: string, made: Pick<Made, 'targets' | 'editionId'> = {}): Promise<ContentItem> => {
    const contentHash = (await content.markReady({ itemId, ...(made.targets ? { targets: made.targets } : {}), editionId: made.editionId ?? '' }, PUB)).item!.working!.contentHash;
    await content.approve({ itemId, contentHash }, TREASURER);
    return (await content.publish({ itemId, contentHash, republishWithdrawn: true }, WEBMASTER)).item as ContentItem;
  };
  const fileIds = async (versionId: string): Promise<Record<string, string>> =>
    Object.fromEntries((await api.pool.query<{ audience: string; id: string }>(`SELECT audience, id FROM stored_file WHERE version_id = $1`, [versionId])).rows.map((row) => [row.audience, row.id]));
  const publish = async (title: string, made: Made = {}): Promise<{ item: ContentItem; files: Record<string, string> }> => {
    const item = (await content.createItem({ kind: made.kind ?? ContentKind.ARTICLE, officeId: publications, slug: `truth-${++n}`, title }, PUB)).item!;
    await content.saveDraft({ itemId: item.id, title, summary: `${title} in short`, visibility: made.visibility ?? ItemVisibility.PUBLIC, bodyMarkup: made.body ?? `${title} in full.` }, PUB);
    for (const file of made.files ?? []) {
      const bytes = await pagesPdf(Array.from({ length: file.pages ?? 1 }, () => [file.words]));
      const id = await insertId(
        api.pool,
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, $3, 'application/pdf', $4, sha256($5), $6) RETURNING id`,
        [item.working!.id, `truth-${n}-${file.audience}`, `${file.audience}.pdf`, bytes.length, Buffer.from(bytes), file.audience],
      );
      await storeOriginal(api.pool, { fileId: id, bytes, ...STORER });
    }
    const done = await send(item.id, made);
    return { item: done, files: await fileIds(done.live!.id) };
  };
  const work = (): Promise<number> =>
    drain(api.worker, { index: (fileId) => indexFile(api.worker, fileId, { text: ({ copy, quotes }) => textReply({ kind: 'text', copy, quotes }) }) });

  /** What a read answers: the code it was refused with, or what it gave. */
  const answer = async <T>(run: () => Promise<T>): Promise<T | Code> => {
    try {
      return await run();
    } catch (error) {
      return ConnectError.from(error).code;
    }
  };
  const get = (slug: string, who = {}) => answer(async () => (await content.getPublishedItem({ slug }, who)).item as ContentItem);
  const file = (fileId: string, who = {}) =>
    answer(async () => {
      const parts: string[] = [];
      for await (const message of content.readFile({ fileId }, who)) parts.push(message.part.case ?? 'none');
      return parts[0];
    });
  const listed = async (kind: ContentKind, who = {}, pageSize = 50): Promise<ContentItem[]> => {
    const items: ContentItem[] = [];
    for (let pageToken = ''; ; ) {
      const page = await content.listPublishedItems({ kind, pageSize, pageToken }, who);
      items.push(...page.items);
      if (page.nextPageToken === '') return items;
      pageToken = page.nextPageToken;
    }
  };
  const find = async (query: string, who = {}) => (await api.client(SearchService).search({ query }, who)).hits;

  describe('P1: Website not ticked', () => {
    it('is in no read for anyone: not by slug, by id, in a list, in a search, nor its files', async () => {
      const shown = await publish('Quince supper', { targets: WEB_ONLY, files: [{ audience: 'public', words: 'quince marzipan' }] });
      const hidden = await publish('Quince printing', { targets: PRINT_ONLY, editionId: edition, files: [{ audience: 'public', words: 'quince nougat' }, { audience: 'members', words: 'quince truffle' }] });
      await work();
      for (const [name, who] of Object.entries(READERS)) {
        // The control: the same piece with the box ticked is in every one of them.
        expect(await get(shown.item.slug, who), name).toMatchObject({ id: shown.item.id });
        expect(await file(shown.files['public']!, who), name).toBe('head');
        expect((await find('quince', who)).map((hit) => hit.hit.case).sort(), name).toEqual(['issuePage', 'newsItem']);

        expect(await get(hidden.item.slug, who), name).toBe(Code.NotFound);
        expect(await get(hidden.item.id, who), name).toBe(Code.NotFound);
        for (const id of Object.values(hidden.files)) expect(await file(id, who), name).toBe(Code.NotFound);
        const list = await listed(ContentKind.ARTICLE, who);
        expect(list.map((item) => item.id), name).toContain(shown.item.id);
        expect(dump(list), name).not.toContain('Quince printing');
        expect(dump(await find('quince', who)), name).not.toMatch(/printing|nougat|truffle/i);
        for (const word of ['nougat', 'truffle']) expect(await find(word, who), name).toEqual([]);
      }
    });

    it('is still on the officers’ screens, in the edition as read by the Editor, and counted for its pins', async () => {
      const { item } = await publish('Damson printing', { targets: PRINT_ONLY, editionId: edition });
      expect((await content.getWorkingItem({ itemId: item.id }, PUB)).item).toMatchObject({ state: ItemState.PUBLISHED, live: { title: 'Damson printing', targets: { website: false, newsletter: true } } });
      const publishedOnes = (await content.listWorkingItems({ states: [ItemState.PUBLISHED] }, TREASURER)).items;
      expect(publishedOnes.map((one) => one.id)).toContain(item.id);
      const issue = await content.getEditionIssue({ editionId: edition, audience: 2 }, EDITOR);
      expect(issue.items.map((one) => one.itemId)).toContain(item.id);
      expect(issue.contentJson).toContain('Damson printing in full.');
    });

    it('does not let a newsletter-only PDF crowd a readable one out of the search: the statement leaves it out (S1)', async () => {
      // 300 matching pages (the index's cap for a file) fill the statement's window of 300 rows; without the rule in the
      // statement the live check after it leaves those out, and the public would get no hit at all.
      const big = await publish('Quartz almanac', { targets: PRINT_ONLY, editionId: edition, files: [{ audience: 'public', words: Array(8).fill('zircon').join(' '), pages: 300 }] });
      const shown = await publish('Quartz supper', { targets: WEB_ONLY, files: [{ audience: 'public', words: 'A zircon was found.' }] });
      await work();
      const files = (await find('zircon')).flatMap((hit) => (hit.hit.case === 'issuePage' ? [hit.hit.value.fileId] : []));
      expect(files).toContain(shown.files['public']);
      expect(files).not.toContain(big.files['public']);
    }, 300_000);

    it('shows a piece sent for approval with no choice made', async () => {
      const { item } = await publish('Medlar evening');
      expect(await get(item.slug)).toMatchObject({ id: item.id, live: { targets: { website: true } } });
    });

    it('forgets a piece that was public once a revision leaves the box unticked, and shows it again once ticked', async () => {
      const made = await publish('Rowan lantern', { targets: WEB_ONLY, files: [{ audience: 'public', words: 'rowan thimble' }] });
      await work();
      expect(await find('thimble')).toHaveLength(1);
      await content.saveDraft({ itemId: made.item.id, title: 'Rowan lantern', summary: '', bodyMarkup: 'Rowan, second version.' }, PUB);
      const off = await send(made.item.id, { targets: PRINT_ONLY, editionId: edition });
      await work();
      for (const who of Object.values(READERS)) {
        expect(await get(made.item.slug, who)).toBe(Code.NotFound);
        for (const id of [...Object.values(made.files), ...Object.values(await fileIds(off.live!.id))]) expect(await file(id, who)).toBe(Code.NotFound);
        for (const word of ['rowan', 'thimble']) expect(await find(word, who)).toEqual([]);
      }
      await content.saveDraft({ itemId: made.item.id, title: 'Rowan lantern', summary: '', bodyMarkup: 'Rowan, third version.' }, PUB);
      await send(made.item.id, { targets: WEB_ONLY });
      expect(dump(await get(made.item.slug))).toContain('third version');
    });

    it('keeps the choice in a revision nobody chose again for: a newsletter-only piece does not reach the site by an edit', async () => {
      const { item } = await publish('Sorrel notice', { targets: PRINT_ONLY, editionId: edition });
      const draft = await content.saveDraft({ itemId: item.id, title: 'Sorrel notice', summary: '', bodyMarkup: 'Sorrel, corrected.' }, PUB);
      expect(draft.item?.working?.targets?.website).toBe(false);
      await send(item.id);
      expect(await get(item.slug)).toBe(Code.NotFound);
    });

    it('once taken down, is not found rather than gone: that it ever was is not said', async () => {
      const { item } = await publish('Teasel notice', { targets: PRINT_ONLY, editionId: edition });
      await content.withdraw({ itemId: item.id }, PUB);
      expect(await get(item.slug)).toBe(Code.NotFound);
      // The control: a piece that was on the site says it is gone.
      const shown = await publish('Teasel supper', { targets: WEB_ONLY });
      await content.withdraw({ itemId: shown.item.id }, PUB);
      expect(await get(shown.item.slug)).toMatchObject({ state: ItemState.WITHDRAWN });
    });

    it('leaves no short page and no page token that says one is hidden', async () => {
      const kind = ContentKind.ANNOUNCEMENT;
      const visible: string[] = [];
      for (let i = 0; i < 5; i++) {
        visible.unshift((await publish(`Shown ${i}`, { kind, targets: WEB_ONLY })).item.id);
        await publish(`Hidden ${i}`, { kind, targets: PRINT_ONLY, editionId: edition });
      }
      const first = await content.listPublishedItems({ kind, pageSize: 2 });
      expect(first.items).toHaveLength(2);
      expect((await listed(kind, {}, 2)).map((item) => item.id)).toEqual(visible);
      const exact = await content.listPublishedItems({ kind, pageSize: 5 });
      expect([exact.items.length, exact.nextPageToken]).toEqual([5, '']);
    });

    it('is recorded as given to no one; a row from before the rule still renders as it was given, and the backfill closes it', async () => {
      const { item } = await publish('Yarrow printing', { targets: PRINT_ONLY, editionId: edition });
      const version = item.live!.id;
      for (const audience of ['public', 'members', 'officers'] as const) expect((await renderVersion(api.pool, version, audience)).output).toBeNull();
      // What the api before this rule recorded and indexed.
      const before = await renderVersion(api.pool, version, 'public', { at: new Date(), itemState: 'published', withdrawnAt: null });
      expect(before.output).not.toBeNull();
      await api.pool.query(`SELECT publication_ledger_record('content_version', $1, 'public', $2, $3, 0)`, [version, before.output, before.inputs]);
      await api.pool.query(`SELECT search_item_put($1, 'public', $2, 'Yarrow printing', 'yarrow')`, [version, before.output]);
      expect(await find('yarrow')).toEqual([]);
      const then = new Date((await api.pool.query<{ at: Date }>(`SELECT clock_timestamp() AS at`)).rows[0]!.at);
      expect(await ledgerAsOf(api.pool, 'content_version', version, 'public', then)).toMatchObject({ matches: true });
      // The officers' row as the api before this rule recorded it re-renders the same way.
      const officers = await renderVersion(api.pool, version, 'officers', { at: new Date(), itemState: 'published', withdrawnAt: null });
      expect(officers.output).not.toBeNull();

      expect((await backfillItems(api.pool)).rerecorded).toBeGreaterThan(0);
      const rows = await api.pool.query(`SELECT 1 FROM search_item_public WHERE version_id = $1`, [version]);
      expect(rows.rowCount).toBe(0);
      expect(await ledgerAsOf(api.pool, 'content_version', version, 'public', then)).toMatchObject({ matches: true });
      expect((await verifyLedger(api.pool)).intact).toBe(true);
    });
  });

  describe('P3 and P4: a members-only piece', () => {
    it.each([
      [ContentKind.MINUTES, 'Hawthorn minutes'],
      [ContentKind.TREASURER_SUMMARY, 'Hawthorn figures'],
      [ContentKind.PRESIDENT_REPORT, 'Hawthorn report'],
      [ContentKind.ANNOUNCEMENT, 'Hawthorn announcement'],
    ])('of kind %s is not named to the public in any read, and is whole to a member', async (kind, title) => {
      const { item, files } = await publish(title, { kind, visibility: ItemVisibility.MEMBERS, targets: WEB_ONLY, files: [{ audience: 'members', words: title }] });
      await work();
      expect(await get(item.slug)).toBe(Code.NotFound);
      expect(dump(await listed(kind))).not.toContain('Hawthorn');
      expect(await find('hawthorn')).toEqual([]);
      expect(await file(files['members']!)).toBe(Code.NotFound);
      const member = READERS.member;
      expect(dump(await get(item.slug, member))).toContain(`${title} in full.`);
      expect((await listed(kind, member)).map((one) => one.id)).toContain(item.id);
      expect(dump(await find(title, member))).toContain(title);
      expect(await file(files['members']!, member)).toBe('head');
    });

    it('that is a newsletter article keeps the rule /news documents (D1): the public is given its title and summary, never its text', async () => {
      const { item } = await publish('Bramble article', { visibility: ItemVisibility.MEMBERS, targets: WEB_ONLY, body: 'The bramble code is 4417.' });
      const given = dump(await get(item.slug));
      expect(given).toContain('Bramble article in short');
      expect(given).not.toContain('4417');
      expect(dump(await find('bramble'))).toContain('Bramble article');
      expect(await find('4417')).toEqual([]);
    });

    it('for officers only is in no member’s or public read', async () => {
      const { item, files } = await publish('Juniper notes', { kind: ContentKind.MINUTES, visibility: ItemVisibility.OFFICERS, targets: WEB_ONLY, files: [{ audience: 'public', words: 'juniper' }] });
      await work();
      for (const who of [READERS.anyone, READERS.member]) {
        expect(await get(item.slug, who)).toBe(Code.NotFound);
        expect(dump(await listed(ContentKind.MINUTES, who))).not.toContain('Juniper');
        expect(await file(files['public']!, who)).toBe(Code.NotFound);
        expect(await find('juniper', who)).toEqual([]);
      }
    });
  });

  describe('P8: taken down, restored and published again', () => {
    const kinds = (item: ContentItem | Code): string[] => (typeof item === 'number' ? [] : (item.live?.files ?? []).map((one) => `${one.filename}:${FileAudience[one.audience]}`).sort());

    it('keeps each file, for the readers who had it and no others; nothing is readable in between', async () => {
      const made = await publish('Sloe supper', {
        kind: ContentKind.MINUTES,
        targets: WEB_ONLY,
        files: [{ audience: 'public', words: 'sloe public' }, { audience: 'members', words: 'sloe members' }, { audience: 'officers', words: 'sloe officers' }],
      });
      await work();
      const may = async (files: Record<string, string>): Promise<Record<string, boolean[]>> => {
        const out: Record<string, boolean[]> = {};
        for (const [name, who] of Object.entries(READERS)) out[name] = await Promise.all(['public', 'members', 'officers'].map(async (audience) => (await file(files[audience]!, who)) === 'head'));
        return out;
      };
      const before = await may(made.files);
      expect(before).toEqual({ anyone: [true, false, false], member: [true, true, false], officer: [true, true, true], admin: [true, true, true], author: [true, true, true] });
      const lists = { anyone: kinds(await get(made.item.slug)), member: kinds(await get(made.item.slug, READERS.member)) };

      const none = Object.fromEntries(Object.keys(READERS).map((name) => [name, [false, false, false]]));
      await content.withdraw({ itemId: made.item.id }, PUB);
      expect(await may(made.files)).toEqual(none);
      const draft = (await content.restore({ itemId: made.item.id }, PUB)).item!;
      const carried = await fileIds(draft.working!.id);
      expect(Object.keys(carried).sort()).toEqual(['members', 'officers', 'public']);
      await work();
      expect(await may(made.files)).toEqual(none);
      expect(await may(carried)).toEqual(none);
      for (const who of Object.values(READERS)) expect(await find('sloe', who)).toEqual([]);

      const again = await send(made.item.id, { targets: WEB_ONLY });
      await work();
      expect(await fileIds(again.live!.id)).toEqual(carried);
      expect(await may(carried)).toEqual(before);
      // The version taken down keeps its own files, and they are still no one's.
      expect(await may(made.files)).toEqual(none);
      expect({ anyone: kinds(await get(made.item.slug)), member: kinds(await get(made.item.slug, READERS.member)) }).toEqual(lists);
      const said = dump(await find('sloe'));
      expect(said).toContain(carried['public']);
      expect(said).not.toMatch(new RegExp([carried['members'], carried['officers'], made.files['public']].join('|')));
    });

    it('keeps them when a piece taken down is edited without Restore, and when a published piece is revised', async () => {
      const made = await publish('Elder supper', { targets: WEB_ONLY, files: [{ audience: 'public', words: 'elder' }] });
      await content.saveDraft({ itemId: made.item.id, title: 'Elder supper', bodyMarkup: 'Revised.' }, PUB);
      const revised = await send(made.item.id, { targets: WEB_ONLY });
      expect(Object.keys(await fileIds(revised.live!.id))).toEqual(['public']);
      await content.withdraw({ itemId: made.item.id }, PUB);
      await content.saveDraft({ itemId: made.item.id, title: 'Elder supper', bodyMarkup: 'Back again.' }, PUB);
      const back = await send(made.item.id, { targets: WEB_ONLY });
      expect(Object.keys(await fileIds(back.live!.id))).toEqual(['public']);
      await work();
      expect(await file((await fileIds(back.live!.id))['public']!)).toBe('head');
    });

    it('makes the carried public files members files when the revision is for members only', async () => {
      const made = await publish('Aspen story', { targets: WEB_ONLY, files: [{ audience: 'public', words: 'aspen' }] });
      await content.saveDraft({ itemId: made.item.id, title: 'Aspen story', visibility: ItemVisibility.MEMBERS, bodyMarkup: 'Members now.' }, PUB);
      const now = await fileIds((await send(made.item.id, { targets: WEB_ONLY })).live!.id);
      await work();
      expect(Object.keys(now)).toEqual(['members']);
      expect(await file(now['members']!)).toBe(Code.NotFound);
      expect(await file(now['members']!, READERS.member)).toBe('head');
    });

    it('names the carried file in a revision posted from the live markup, which names the old one (S1)', async () => {
      const item = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `truth-${++n}`, title: 'Cedar map' }, PUB)).item!;
      const image = await insertId(
        api.pool,
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, 'cedar', 'map.png', 'image/png', 3, sha256('cedar'), 'public') RETURNING id`,
        [item.working!.id],
      );
      await content.saveDraft({ itemId: item.id, title: 'Cedar map', bodyMarkup: `![Cedar](file:${image})` }, PUB);
      await send(item.id, { targets: WEB_ONLY });
      // The edit form opens with the live version's markup, so the post names the live version's file.
      const saved = (await content.saveDraft({ itemId: item.id, title: 'Cedar map', bodyMarkup: `![Cedar](file:${image})\n\nA line added.` }, PUB)).item!;
      const own = (await fileIds(saved.working!.id))['public']!;
      expect(own).not.toBe(image);
      expect(saved.working!.bodyMarkup).toBe(`![Cedar](file:${own})\n\nA line added.`);
      expect(dump(saved.working!.body)).toContain(own);
      expect(dump(saved.working!.body)).not.toContain(image);
    });

    it('names the carried file where the text names it, so a picture moved into a members passage takes its file along', async () => {
      const item = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: publications, slug: `truth-${++n}`, title: 'Alder map' }, PUB)).item!;
      const image = await insertId(
        api.pool,
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, 'alder', 'map.png', 'image/png', 3, sha256('map'), 'public') RETURNING id`,
        [item.working!.id],
      );
      await content.saveDraft({ itemId: item.id, title: 'Alder map', bodyMarkup: `![Map](file:${image})` }, PUB);
      await send(item.id, { targets: WEB_ONLY });
      await content.withdraw({ itemId: item.id }, PUB);
      const draft = (await content.restore({ itemId: item.id }, PUB)).item!;
      const carried = (await fileIds(draft.working!.id))['public']!;
      expect(carried).not.toBe(image);
      expect(draft.working!.bodyMarkup).toBe(`![Map](file:${carried})`);
      expect(dump(draft.working!.body)).toContain(carried);
      await content.saveDraft({ itemId: item.id, title: 'Alder map', bodyMarkup: `::: members\n${draft.working!.bodyMarkup}\n:::` }, PUB);
      expect(Object.keys(await fileIds((await send(item.id, { targets: WEB_ONLY })).live!.id))).toEqual(['members']);
    });
  });
});
