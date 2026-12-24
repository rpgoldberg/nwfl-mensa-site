// Each way of loading an older issue, stopped part way, or run twice at once: all of it lands or
// none of it does, and one run wins. On a migrated database with the real API; every person here is made up.
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { Db } from '../../src/db/pool.js';
import { LoadError, type LoadResult, runLoad } from '../../src/load/load.js';
import { as } from '../helpers/api.js';
import { APP, APP_PW, live, url, urlFor } from '../helpers/pg.js';
import { tlsPg } from '../helpers/tls-pg.js';
import { MARKS, type V3Options, membersPdf, publicPdf, resaved, sha256, stdinOf, v3Json } from './bundle.js';
import { type IssueDb, issueDb } from './issue-db.js';

const ADMIN = as('admin-token');
const WEBMASTER = as('webmaster-token');
const hex = (bytes: Uint8Array): string => sha256(bytes).toString('hex');

/** Each way: what is there first, and the bundle under test. */
const WAYS = ['a first load for members only', 'the full issue after it', 'the correction of a withdrawn issue', 'another members PDF'] as const;
type Way = (typeof WAYS)[number];

describe.skipIf(!live)('an older issue, all or nothing', () => {
  let db: IssueDb;
  let made = 0;

  beforeAll(async () => {
    db = await issueDb('nwfl_old_atomic');
  }, 60_000);
  afterAll(() => db?.close());

  const prepare = async (way: Way): Promise<{ slug: string; bundle: V3Options; first?: LoadResult }> => {
    const n = made++;
    const period = `${1950 + Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
    const slug = `pensa-mensa-${period}`;
    const files = { publicPdf: await publicPdf(period), membersPdf: await membersPdf(period) };
    const members: V3Options = { period, audience: 'members', ...files };
    if (way === 'a first load for members only') return { slug, bundle: members };
    if (way === 'the full issue after it') {
      const first = await db.apply(members);
      return { slug, first, bundle: { period, ...files, replaces: { state: 'live', members: hex(files.membersPdf) } } };
    }
    const first = await db.apply({ period, ...files });
    const named = { state: 'live', public: hex(files.publicPdf), members: hex(files.membersPdf) };
    if (way === 'another members PDF') return { slug, first, bundle: { period, ...files, membersPdf: resaved(files.membersPdf), replaces: named } };
    await db.content.withdraw({ itemId: first.itemId }, WEBMASTER);
    return { slug, first, bundle: { period, ...files, publicPdf: resaved(files.publicPdf), replaces: { ...named, state: 'withdrawn' } } };
  };

  /** The app's pool, whose connections fail at the first statement `at` matches: once it has run, or in its place. */
  const failing = (at: RegExp, instead = false): { db: Db; hit: () => number } => {
    let hits = 0;
    return {
      hit: () => hits,
      db: {
        query: db.api.pool.query.bind(db.api.pool),
        connect: async () => {
          const client = await db.api.pool.connect();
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
      },
    };
  };

  const STOPS: ReadonlyArray<readonly [string, RegExp, boolean, boolean]> = [
    // What, the statement, whether it fails in its place, and whether only a replacement runs it.
    ['once the new item is there', /INSERT INTO content_item/, false, false],
    ['after an original is stored', /pdf_original_put/, false, false],
    ['after a mark is added', /redaction_mark_add_file/, false, false],
    ['after the old slug is changed', /UPDATE content_item SET slug/, false, true],
    ['after the old item is set aside', /UPDATE content_item SET state = 'withdrawn'/, false, true],
    ['after publishing', /status = 'approved', published_at/, false, false],
    ['at the commit', /^COMMIT/, true, false],
  ];

  describe.each(WAYS)('%s', (way) => {
    it.each(STOPS.filter(([, , , replacing]) => !replacing || way !== 'a first load for members only').map(([label, at, instead]) => [label, at, instead] as const))(
      'stopped %s, leaves everything as it was, and then goes through',
      async (_label, at, instead) => {
        const { slug, bundle, first } = await prepare(way);
        const before = await db.snapshot();
        const stop = failing(at, instead);
        await expect(db.apply(bundle, stop.db)).rejects.toThrow('injected');
        expect(stop.hit()).toBe(1);
        expect(await db.snapshot()).toEqual(before);
        const after = await db.apply(bundle);
        expect(after.status).toBe(first === undefined ? 'loaded' : 'replaced');
        expect(await db.item(after.itemId)).toEqual({ slug, state: 'published' });
      },
      60_000,
    );

    it('run twice at once: one run does it, the other finds it unchanged', async () => {
      for (let round = 0; round < 3; round++) {
        const { slug, bundle, first } = await prepare(way);
        const runs = await Promise.all([db.apply(bundle), db.apply(bundle)]);
        expect(runs.map((run) => run.status).sort()).toEqual([first === undefined ? 'loaded' : 'replaced', 'unchanged']);
        expect(runs[0].itemId).toBe(runs[1].itemId);
        expect((await db.api.pool.query(`SELECT 1 FROM content_item WHERE slug LIKE $1`, [`${slug}%`])).rowCount).toBe(first === undefined ? 1 : 2);
      }
    }, 60_000);

    it('run at once with a bundle that differs: one wins, the other is refused, and one issue is live', async () => {
      const { slug, bundle } = await prepare(way);
      const other: V3Options = { ...bundle, reference: 'OTHER', marks: MARKS, membersPdf: resaved(bundle.membersPdf as Uint8Array) };
      const runs = await Promise.allSettled([db.apply(bundle), db.apply(other)]);
      expect(runs.map((run) => run.status).sort()).toEqual(['fulfilled', 'rejected']);
      const lost = runs.find((run) => run.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(LoadError);
      expect((await db.api.pool.query(`SELECT 1 FROM content_item WHERE slug = $1 AND state = 'published'`, [slug])).rowCount).toBe(1);
    });
  });

  describe('an officer at the same moment', () => {
    /** The run, started while an officer's transaction holds the item; `act` is the officer's write. */
    const against = async (act: string, itemId: string, bundle: V3Options): Promise<string> => {
      const holder = await db.api.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(act, [itemId]);
        const run = db.apply(bundle).then(
          (result) => result.status,
          (error: Error) => error.message,
        );
        await new Promise((resolve) => setTimeout(resolve, 300));
        await holder.query('COMMIT');
        return await run;
      } finally {
        holder.release();
      }
    };

    it('takes the issue down first: a bundle made for the live one waits, then is refused', async () => {
      const { bundle, first } = await prepare('another members PDF');
      expect(await against(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, first!.itemId, bundle)).toMatch(/is withdrawn, and approval\.replaces\.state says live/);
    });

    it('gives the address to another item first: the run waits, then is refused for what holds it now', async () => {
      const { slug, bundle, first } = await prepare('another members PDF');
      const holder = await db.api.pool.connect();
      await holder.query('BEGIN');
      await holder.query(`UPDATE content_item SET slug = slug || '-moved' WHERE id = $1`, [first!.itemId]);
      await holder.query(`INSERT INTO content_item (slug, kind, office_id) VALUES ($1, 'document', (SELECT id FROM office WHERE slug = 'editor'))`, [slug]);
      const run = db.apply(bundle).then((result) => result.status, (error: Error) => error.message);
      await new Promise((resolve) => setTimeout(resolve, 400));
      await holder.query('COMMIT');
      holder.release();
      expect(await run).toMatch(/already exists and was not written by the loader/);
    });

    it('restores a withdrawn issue first: its correction is refused; after it, the restore is refused', async () => {
      const one = await prepare('the correction of a withdrawn issue');
      const [run, restored] = await Promise.allSettled([db.apply(one.bundle), db.content.restore({ itemId: one.first!.itemId }, ADMIN)]);
      expect([run.status, restored.status].sort()).toEqual(['fulfilled', 'rejected']);
      const lost = (run.status === 'rejected' ? run.reason : (restored as PromiseRejectedResult).reason) as Error;
      expect(lost.message).toMatch(/edited after loading|This issue was replaced by a newer copy/);
    });
  });

  it('says in its own words that a run failed when its connection is lost between two statements', async () => {
    const { bundle } = await prepare('a first load for members only');
    const before = await db.snapshot();
    const lines: string[] = [];
    const env = { DATABASE_URL: `${urlFor(APP, APP_PW, db.api.db)}?application_name=lost` };
    const run = runLoad(['-'], env, stdinOf(JSON.stringify(await v3Json(bundle))), (line) => lines.push(line));
    // The server ends its connection while the run is between two statements, reading a PDF.
    await expect.poll(async () => (await db.owner.query(`SELECT pg_terminate_backend(pid) AS ended FROM pg_stat_activity WHERE application_name = 'lost' AND query ~ 'stored_file|pdf_original|redaction_mark|content_version' AND state = 'idle in transaction'`)).rowCount, { interval: 1, timeout: 20_000 }).toBe(1);
    expect(await run).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^load failed, nothing applied: (57P01|CONNECTION_ENDED|ECONNRESET)$/);
    expect(await db.snapshot()).toEqual(before);
  });

  it('prints ids and counts only, for a replacement as for a refusal', async () => {
    const { bundle, first } = await prepare('the full issue after it');
    const lines: string[] = [];
    // The database behind TLS, as a production program needs it (db/pool.ts).
    const server = await tlsPg(url as string);
    onTestFinished(() => server.close());
    const env = server.production(urlFor(APP, APP_PW, db.api.db));
    const send = async (options: V3Options) => runLoad(['-'], env, stdinOf(JSON.stringify(await v3Json(options))), (line) => lines.push(line));
    expect(await send(bundle)).toBe(0);
    expect(await send(bundle)).toBe(0);
    expect(await send({ ...bundle, reference: 'OTHER' })).toBe(1);
    const id = '[0-9a-f-]{36}';
    expect(lines[0]).toMatch(new RegExp(`^replaced: item ${id}, public file ${id}, members file ${id}, 4 marks, in place of item ${first!.itemId}, marks gone from the public file: none, marks not in it: none, cuts: ranges of words 1, pictures 0, pictures painted over 0, pages with no word 0$`));
    expect(lines[1]).toMatch(new RegExp(`^unchanged: item ${id}, public file ${id}, members file ${id}, 4 marks$`));
    expect(lines[2]).toMatch(/^load refused, nothing applied: pensa-mensa-[0-9-]{7} has a public original, and approval\.replaces\.public does not name it: nothing is replaced$/);
  });
});
