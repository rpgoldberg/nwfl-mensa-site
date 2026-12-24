// The older issues (nwfl-issue/3) on a migrated database, with the real API, PDF engine and
// search index. Every person here is made up.
import { randomUUID } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { applyLinksBundle, parseLinksBundle } from '../../src/load/attach.js';
import { type LoadResult, NOTHING_TO_MARK, marksSha256, runLoad } from '../../src/load/load.js';
import { MEMBER, as } from '../helpers/api.js';
import { APP, APP_PW, live, url, urlFor } from '../helpers/pg.js';
import { tlsPg } from '../helpers/tls-pg.js';
import { linesPdf } from '../pdf/fixtures.js';
import { type IssueDb, issueDb } from './issue-db.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, type V3Options, bundleJson, claimOf, cutsHash, linesCut, linksBundleJson, membersPdf, publicInputHash, publicPdf, repeated, sha256, stdinOf, v3Json } from './bundle.js';

const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');

describe.skipIf(!live)('an older issue', () => {
  let db: IssueDb;
  let made = 0;
  /** A month of its own for each issue. */
  const month = (): string => {
    const n = made++;
    return `${1990 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
  };

  beforeAll(async () => {
    db = await issueDb('nwfl_old');
  }, 60_000);
  afterAll(() => db?.close());

  describe('its title, number and extras', () => {
    it('loads a monthly issue with no number: its title, no summary, its address, and an approval that names them', async () => {
      const period = month();
      const loaded = await db.apply({ period });
      expect(loaded).toMatchObject({ status: 'loaded', marks: MARKS.length });
      expect(await db.item(loaded.itemId)).toEqual({ slug: `pensa-mensa-${period}`, state: 'published' });
      expect(await db.version(loaded.itemId)).toMatchObject({
        title: 'Pensa Mensa, January 1990',
        summary: '',
        visibility: 'public',
        approval_reason:
          `Issue loader, approved as ARCHIVE for everyone: Pensa Mensa, January 1990 (no volume or number), posted as editor: marks sha256 ${marksSha256(MARKS)}, ` +
          `public inputHash ${publicInputHash(await publicPdf(period), MARKS)}, members sha256 ${hex(await membersPdf(period))}, cuts sha256 ${cutsHash(await linesCut(await membersPdf(period)))} (ranges of words 1, pictures 0, pictures painted over 0, pages with no word 0), captions 0`,
      });
      const { item } = await db.content.getPublishedItem({ slug: `pensa-mensa-${period}` }, MEMBER);
      expect(item?.live).toMatchObject({ title: 'Pensa Mensa, January 1990', summary: '' });
    });

    it("loads a month's extras beside its issue, each at an address of its own", async () => {
      const period = month();
      const all: V3Options[] = [{ period, volume: 4 }, { period, extra: { kind: 'flyer' } }, { period, extra: { kind: 'flyer', n: 2 } }];
      const loaded = [];
      for (const [n, options] of all.entries()) loaded.push(await db.apply({ ...options, publicPdf: await publicPdf(`${period} ${n}`), membersPdf: await membersPdf(`${period} ${n}`) }));
      expect(await Promise.all(loaded.map(async ({ itemId }) => (await db.item(itemId)).slug))).toEqual([`pensa-mensa-${period}`, `pensa-mensa-${period}-flyer`, `pensa-mensa-${period}-flyer-2`]);
      expect((await db.version(loaded[2]!.itemId)).title).toBe('Pensa Mensa, February 1990: Flyer 2');
    });

    it('is unchanged when run again, and refused with another title, number or office for the same files', async () => {
      const options: V3Options = { period: month(), volume: 3 };
      const first = await db.apply(options);
      const before = await db.snapshot();
      expect(await db.apply(options)).toEqual(repeated(first));
      expect(await db.snapshot()).toEqual(before);
      for (const other of [{ months: 2 }, { volume: 4 }, { number: 1 }, { office: 'publications' }]) await db.refused({ ...options, ...other }, /already loaded under another approval/);
    });

    it('finds an issue of the earlier formats unchanged, and refuses it in this one: another approval', async () => {
      const period = month();
      for (const format of ['nwfl-issue/1', 'nwfl-issue/2'] as const) {
        const at = format === 'nwfl-issue/1' ? period : month();
        const json = await bundleJson({ format, period: at });
        await db.loadOld(json);
        expect((await db.load(json)).status).toBe('unchanged');
        await db.refused({ period: at, months: 2, volume: 30, number: 5 }, /already loaded under another approval/);
      }
    });
  });

  it('with nothing to mark is loaded, says so in its approval, and is served and found whole', async () => {
    const period = month();
    const options: V3Options = { period, marks: [], nothingToMark: NOTHING_TO_MARK, publicPdf: await linesPdf([`Calendar ${period}`, KEPT]), membersPdf: await linesPdf([`Calendar ${period}`, KEPT, MEMBERS_ONLY]) };
    const loaded = await db.apply(options);
    expect(loaded).toMatchObject({ status: 'loaded', marks: 0 });
    expect((await db.version(loaded.itemId)).approval_reason).toContain(`: ${NOTHING_TO_MARK} (marks sha256 ${marksSha256([])}), public inputHash `);
    await db.work();
    expect(await db.textOf(loaded.publicFileId)).toContain(KEPT);
    expect(await db.textOf(loaded.membersFileId, MEMBER)).toContain(MEMBERS_ONLY);
    expect(await db.indexed(loaded.itemId)).toEqual([1, 2, 1, 1]);
    expect((await db.apply(options)).status).toBe('unchanged');
    // The same files with something marked is another approval.
    await db.refused({ ...options, marks: [{ quote: KEPT, category: 'member_name' }], nothingToMark: undefined }, /already loaded, and its files, marks or state differ/);
  }, 60_000);

  describe('for members only', () => {
    let options: V3Options;
    let loaded: LoadResult;
    /** What the public is told when it asks for an address, whole: the code, the words and the headers. */
    const asked = async (call: Promise<unknown>) => {
      const error = await call.then(
        () => new Error('it answered'),
        (caught: unknown) => caught,
      );
      const { code, message, metadata, details } = ConnectError.from(error);
      return { code, message, details, headers: [...metadata.keys()].filter((name) => name !== 'date').sort() };
    };
    const read = async (fileId: string) => {
      for await (const _part of db.content.readFile({ fileId }, {})) void _part;
    };
    /** Every published item the reader is listed, of every kind, page by page. */
    const listed = async (who: { headers?: Record<string, string> }) => {
      const items = [];
      let pageToken = '';
      do {
        const page = await db.content.listPublishedItems({ pageSize: 2, pageToken }, who);
        items.push(...page.items);
        ({ nextPageToken: pageToken } = page);
      } while (pageToken !== '');
      return items;
    };

    beforeAll(async () => {
      options = { period: '1989-05', audience: 'members', volume: 77, number: 5, membersPdf: await linesPdf(['Pensa Mensa', `Host: ${NAME}`, `Call ${PHONE}`, `At ${ADDRESS}`, `Write ${EMAIL}`, 'Zanzibar puzzle night.']) };
      const before = { list: (await listed({})).map((item) => item.id), search: (await db.search('Pensa Mensa')).hits.length };
      loaded = await db.apply(options);
      await db.work();
      expect({ list: (await listed({})).map((item) => item.id), search: (await db.search('Pensa Mensa')).hits.length }).toEqual(before);
    }, 60_000);

    it('is one members item with one file, published by the loader, under an approval that says so', async () => {
      expect(loaded).toMatchObject({ status: 'loaded', publicFileId: '', marks: MARKS.length });
      expect(await db.item(loaded.itemId)).toEqual({ slug: 'pensa-mensa-1989-05', state: 'published' });
      expect(await db.version(loaded.itemId)).toMatchObject({
        title: 'Pensa Mensa, May 1989',
        visibility: 'members',
        approval_reason:
          `Issue loader, approved as ARCHIVE for members only: Pensa Mensa, May 1989 (Volume 77, Number 5), posted as editor: marks sha256 ${marksSha256(MARKS)}, members sha256 ${hex(options.membersPdf as Uint8Array)}`,
      });
      const { rows } = await db.api.pool.query(`SELECT id, audience FROM stored_file WHERE version_id = $1`, [(await db.version(loaded.itemId)).id]);
      expect(rows).toEqual([{ id: loaded.membersFileId, audience: 'members' }]);
    });

    it('is stored and marked by the loader itself, with no group of any person, one PDF and no other', async () => {
      const { rows } = await db.api.pool.query(
        `SELECT action, actor_sub, actor_groups, count(*)::int AS n FROM audit_event
          WHERE action IN ('pdf_original_store', 'redaction_mark_add') AND (subject_id = $1 OR payload ->> 'subject_id' = $2) GROUP BY 1, 2, 3 ORDER BY 1`,
        [loaded.membersFileId, loaded.itemId],
      );
      const loader = { actor_sub: 'system:issue-loader', actor_groups: [] };
      expect(rows).toEqual([{ action: 'pdf_original_store', ...loader, n: 1 }, { action: 'redaction_mark_add', ...loader, n: MARKS.length }]);
      const originals = await db.api.pool.query(`SELECT f.audience FROM pdf_original o JOIN stored_file f ON f.id = o.file_id WHERE f.version_id = $1`, [(await db.version(loaded.itemId)).id]);
      expect(originals.rows).toEqual([{ audience: 'members' }]);
    });

    it('is not there for the public: its address, its id and its file answer as ones that never existed', async () => {
      const nobody = randomUUID();
      const noItem = await asked(db.content.getPublishedItem({ slug: 'pensa-mensa-1989-06' }, {}));
      expect(noItem).toMatchObject({ code: Code.NotFound });
      expect(await asked(db.content.getPublishedItem({ slug: 'pensa-mensa-1989-05' }, {}))).toEqual(noItem);
      expect(await asked(db.content.getPublishedItem({ slug: loaded.itemId }, {}))).toEqual(await asked(db.content.getPublishedItem({ slug: nobody }, {})));
      const noFile = await asked(read(nobody));
      expect(noFile).toMatchObject({ code: Code.NotFound });
      expect(await asked(read(loaded.membersFileId))).toEqual(noFile);
    });

    it('gives the public no title, no summary, no hit and no count, in any list or search', async () => {
      const all = await listed({});
      expect(all.map((item) => item.id)).not.toContain(loaded.itemId);
      for (const query of ['May 1989', 'Volume 77', 'Zanzibar puzzle', NAME]) {
        const { hits, hasMore } = await db.search(query);
        expect({ query, hits: hits.filter((hit) => JSON.stringify(hit.hit.value, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)).includes('1989')), hasMore }).toEqual({ query, hits: [], hasMore: false });
      }
      expect((await db.search('Zanzibar puzzle')).hits).toEqual([]);
      const [publicPages, membersPages, publicItem, membersItem] = await db.indexed(loaded.itemId);
      expect({ publicPages, publicItem, membersItem }).toEqual({ publicPages: 0, publicItem: 0, membersItem: 1 });
      expect(membersPages).toBeGreaterThan(0);
      // Nor does the record of what was given say the public was given anything.
      const { rows } = await db.api.pool.query(`SELECT 1 FROM publication_ledger WHERE audience = 'public' AND subject_id = ANY($1::uuid[])`, [[(await db.version(loaded.itemId)).id, loaded.membersFileId]]);
      expect(rows).toEqual([]);
    });

    it('is there for a member: listed, found and read', async () => {
      expect((await listed(MEMBER)).find((item) => item.id === loaded.itemId)?.live).toMatchObject({ title: 'Pensa Mensa, May 1989', summary: 'Volume 77, Number 5' });
      expect((await db.search('Zanzibar puzzle', MEMBER)).hits).toHaveLength(1);
      expect(await db.answers(loaded.membersFileId)).toEqual(['[not_found] file not found', 'a PDF', 'a PDF']);
      const text = await db.textOf(loaded.membersFileId, MEMBER);
      for (const shown of [NAME, PHONE, EMAIL, 'Zanzibar']) expect(text).toContain(shown);
    });

    it('is unchanged when run again; the full issue is refused unless it names what it replaces', async () => {
      const before = await db.snapshot();
      expect(await db.apply(options)).toEqual(repeated(loaded));
      expect(await db.snapshot()).toEqual(before);
      await db.refused({ ...options, audience: 'everyone', cuts: [(await claimOf(options.membersPdf as Uint8Array, 'Zanzibar puzzle night'))!], publicPdf: await linesPdf(['Pensa Mensa', `Host: ${NAME}`, `Call ${PHONE}`, `At ${ADDRESS}`, `Write ${EMAIL}`]) }, /already loaded, and its files, marks or state differ/);
      const full = await db.apply({ period: '1989-07' });
      expect(full.status).toBe('loaded');
      await db.refused({ period: '1989-07', audience: 'members' }, /already loaded, and its files, marks or state differ/);
    });

    it('is refused by the links command, and by a bundle of the earlier formats that names it', async () => {
      const members = hex(options.membersPdf as Uint8Array);
      const links = linksBundleJson({ slug: 'pensa-mensa-1989-05', publicSha256: members, membersSha256: members, publicInputHash: 'a'.repeat(64) });
      await expect(applyLinksBundle(db.api.pool, parseLinksBundle(links))).rejects.toThrow(/files are not the bundle's/);
      for (const revises of [members, 'a'.repeat(64)]) {
        await db.refused({ json: await bundleJson({ period: '1989-05', membersPdf: options.membersPdf as Uint8Array, revises, goneMarks: {} }) }, /this format is no longer loaded/);
      }
    });

    it('stays unseen by the public once an officer takes it down', async () => {
      await db.content.withdraw({ itemId: loaded.itemId }, as('webmaster-token'));
      expect(await asked(db.content.getPublishedItem({ slug: 'pensa-mensa-1989-05' }, {}))).toEqual(await asked(db.content.getPublishedItem({ slug: 'pensa-mensa-1989-06' }, {})));
      expect(await asked(db.content.getPublishedItem({ slug: loaded.itemId }, {}))).toEqual(await asked(db.content.getPublishedItem({ slug: randomUUID() }, {})));
      expect(await db.answers(loaded.membersFileId)).toEqual(Array(3).fill('[not_found] file not found'));
      expect((await db.content.getPublishedItem({ slug: 'pensa-mensa-1989-05' }, MEMBER)).item?.withdrawnAt).toBeDefined();
    });

    it('says in the output that there is no public file', async () => {
      const lines: string[] = [];
      // The database behind TLS, as a production program needs it (db/pool.ts).
      const server = await tlsPg(url as string);
      onTestFinished(() => server.close());
      const env = server.production(urlFor(APP, APP_PW, db.api.db));
      const json = JSON.stringify(await v3Json({ period: '1989-08', audience: 'members' }));
      expect(await runLoad(['-'], env, stdinOf(json), (line) => lines.push(line))).toBe(0);
      expect(lines[0]).toMatch(/^loaded: item [0-9a-f-]{36}, no public file, members file [0-9a-f-]{36}, 4 marks$/);
    });
  });
});
