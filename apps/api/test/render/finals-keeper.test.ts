// ============================================================================
// NEWS-RENDER R5b-1: the finals keeper's loop (content/finals.ts
// startFinalsKeeper), on a live Postgres: it keeps every frozen edition's
// finals at its interval while the tenant is verified and not before; a failed
// pass is heard and the next still runs; an edition another run holds is
// skipped, never queued twice; stop() waits for the pass under way.
// Every value here is made up.
// ============================================================================
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keepAllFinals, startFinalsKeeper } from '../../src/content/finals.js';
import { calendarSource } from '../../src/events/service.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

const EDITOR = as('editor-token');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!live)('the finals keeper (NEWS-RENDER R5b-1)', () => {
  let api: Api;
  let office: string;
  let edition: string;
  let owner: pg.Client;
  const deps = () => ({ db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) });
  const finals = async (): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM render_job WHERE edition_id = $1 AND kind = 'final'`, [edition])).rows[0]?.n as number;

  beforeAll(async () => {
    api = await startApi('nwfl_finals_keeper');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    edition = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('2061-02', 71, 1, 'Made-up Issue', 'regular', '2061-02-01', '2061-03-31', 'collecting') RETURNING id`,
    );
    await publishItem(api.pool, { slug: 'keeper-piece', officeId: office, title: 'Keeper Piece', body: { blocks: [paragraph(text('Made up for the keeper.'))] }, editionId: edition });
    await freezeChecked(api.client(ContentService), edition, EDITOR);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('queues nothing while the tenant is not verified, then keeps the finals at its interval; stop() waits for the pass', async () => {
    // As if the freeze's finals were replaced before they were rendered: the keeper must queue them again.
    await owner.query(`UPDATE render_job SET status = 'refused', refusal = 'superseded', finished_at = now() WHERE edition_id = $1 AND kind = 'final'`, [edition]);
    let ready = false;
    const kept: string[] = [];
    const keeper = startFinalsKeeper({ ...deps(), intervalMs: 20, ready: () => ready, onKept: (id, k) => kept.push(`${id}:${k.queued.join(',')}`) });
    await wait(200);
    expect(await finals()).toBe(2);
    ready = true;
    const deadline = Date.now() + 10_000;
    while ((await finals()) < 4 && Date.now() < deadline) await wait(20);
    await keeper.stop();
    expect(await finals()).toBe(4);
    expect(kept).toContain(`${edition}:members,public`);
  });

  it('hears a failed pass and runs the next', async () => {
    const errors: unknown[] = [];
    let passes = 0;
    const broken = { ...deps(), db: { ...api.pool, query: () => ((passes += 1), Promise.reject(new Error('the database is not there'))) } as unknown as typeof api.pool };
    const keeper = startFinalsKeeper({ ...broken, intervalMs: 10, onError: (error) => errors.push(error) });
    const deadline = Date.now() + 5_000;
    while (passes < 3 && Date.now() < deadline) await wait(10);
    await keeper.stop();
    expect(passes).toBeGreaterThanOrEqual(3);
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });

  it('skips an edition another run holds, so no final is queued twice', async () => {
    const holder = await api.pool.connect();
    await owner.query(`UPDATE render_job SET status = 'refused', refusal = 'superseded', finished_at = now() WHERE edition_id = $1 AND kind = 'final' AND status = 'queued'`, [edition]);
    const before = await finals();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [edition]);
      expect(await keepAllFinals(deps())).toBe(0);
      expect(await finals()).toBe(before);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const [a, b] = await Promise.all([keepAllFinals(deps()), keepAllFinals(deps())]);
    expect(a + b).toBe(2);
    expect(await finals()).toBe(before + 2);
  });
});
