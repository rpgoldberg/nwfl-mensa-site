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
/** Supersedes the edition's queued finals, as if never rendered, and marks them asked (as RemakeFinals does), so the cap of tries counts from them. */
const RETIRE = `UPDATE render_job SET status = 'refused', refusal = 'superseded', finished_at = now(), asked = true WHERE edition_id = $1 AND kind = 'final' AND status = 'queued'`;
const waitFor = async (done: () => boolean, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await wait(10);
};

describe.skipIf(!live)('the finals keeper (NEWS-RENDER R5b-1)', () => {
  let api: Api;
  let office: string;
  let edition: string;
  let owner: pg.Client;
  let ownerUrl = '';
  const ids = (result: { rows: Array<{ id: string }> }): [string, string] => {
    const [a, b] = result.rows.map((row) => row.id);
    if (a === undefined || b === undefined) throw new Error('two rows are needed');
    return [a, b];
  };
  const deps = () => ({ db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) });
  const finals = async (): Promise<number> => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM render_job WHERE edition_id = $1 AND kind = 'final'`, [edition])).rows[0]?.n as number;

  beforeAll(async () => {
    api = await startApi('nwfl_finals_keeper');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    ownerUrl = target.toString();
    owner = new pg.Client({ connectionString: ownerUrl });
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
    await owner.query(RETIRE, [edition]);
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

  // Fix round 1, N-7: a pass only when something that can change a rendering moved (the 0016 ledger head's stamp, an
  // event, a series or a venue, a final ending); never with the edition's row held while it builds.
  it('runs a pass only when something that can change a rendering moved', async () => {
    let passes = 0;
    const keeper = startFinalsKeeper({ ...deps(), intervalMs: 10, onPass: () => void (passes += 1) });
    try {
      await wait(300);
      expect(passes).toBe(1);
      // A change the ledger records (a policy cell, a mark, a takedown) stamps its head.
      await owner.query(`SELECT publication_ledger_stamp()`);
      await waitFor(() => passes === 2);
      await wait(150);
      expect(passes).toBe(2);
      // A venue changed by the events writer (it sets updated_at).
      await owner.query(`INSERT INTO venue (kind, name, area) VALUES ('virtual', 'Keeper Room', 'virtual')`);
      await waitFor(() => passes === 3);
      await wait(150);
      expect(passes).toBe(3);
    } finally {
      await keeper.stop();
    }
  });

  it('builds a copy with the edition’s row free: another run can take it while the keeper reads', async () => {
    await owner.query(RETIRE, [edition]);
    const probe = await api.pool.connect();
    const seen: string[] = [];
    const watched = {
      ...api.pool,
      connect: api.pool.connect.bind(api.pool),
      query: async (sql: string, values?: unknown[]) => {
        if (/FROM edition_snapshot/.test(sql)) {
          try {
            await probe.query('BEGIN');
            await probe.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE NOWAIT`, [edition]);
            seen.push('free');
          } catch (error) {
            seen.push(String((error as { code?: string }).code));
          } finally {
            await probe.query('ROLLBACK');
          }
        }
        return api.pool.query(sql, values);
      },
    } as unknown as typeof api.pool;
    try {
      await keepAllFinals({ ...deps(), db: watched });
    } finally {
      probe.release();
    }
    expect(seen.length).toBeGreaterThan(0);
    expect([...new Set(seen)]).toEqual(['free']);
  });

  // Fix round 1, S-2: one edition the keeper cannot keep never stops the others.
  it('keeps every other edition when one fails, and names the one that failed by id', async () => {
    const broken = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('1999-02', 1, 1, 'Made-up Old Issue', 'regular', '1999-02-01', '1999-03-31', 'collecting') RETURNING id`,
    );
    await owner.query(`UPDATE edition SET status = 'proof', frozen_at = '1999-03-01' WHERE id = $1`, [broken]);
    // A malformed snapshot (no pins): the old edition cannot be kept.
    await owner.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', '{"schema":"issue-render/1"}', sha256('x'), '{}'), ($1, 'public', '{"schema":"issue-render/1"}', sha256('x'), '{}')`, [broken]);
    await owner.query(RETIRE, [edition]);
    const before = await finals();
    const failed: Array<[string, string]> = [];
    try {
      expect(await keepAllFinals(deps(), undefined, (id, error) => failed.push([id, (error as Error).name]))).toBe(2);
      expect(await finals()).toBe(before + 2);
      expect(failed.map(([id]) => id)).toEqual([broken]);
      // Without a listener, the failure is the pass's.
      await expect(keepAllFinals(deps())).rejects.toThrow();
    } finally {
      await owner.query(`DELETE FROM edition_snapshot WHERE edition_id = $1`, [broken]);
    }
  });

  // Fix round 2 (RB-2, the challenger's K4): a pass that skipped a held edition is not clean; the next tick runs again
  // and queues once the row is free, with nothing else changed.
  it('runs again after a pass that skipped a held edition, and queues its finals once the row is free', async () => {
    let passes = 0;
    const keeper = startFinalsKeeper({ ...deps(), intervalMs: 20, onPass: () => void (passes += 1) });
    const holder = await api.pool.connect();
    try {
      await waitFor(() => passes >= 1);
      const before = await finals();
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [edition]);
      await owner.query(RETIRE, [edition]);
      const at = passes;
      await waitFor(() => passes >= at + 2);
      expect(await finals()).toBe(before);
      await holder.query('ROLLBACK');
      const deadline = Date.now() + 5_000;
      while ((await finals()) < before + 2 && Date.now() < deadline) await wait(20);
      expect(await finals()).toBe(before + 2);
    } finally {
      holder.release();
      await keeper.stop();
    }
  });

  // Fix round 2 (RN-4), recheck 2 (RS-1): for each table the change stamp digests, a change whose transaction began
  // before a later write and commits after a pass that saw that write is still seen (a count and a latest time miss it).
  const RACES: Array<[string, () => Promise<[string, string]>, string]> = [
    [
      'a venue',
      async () => ids(await owner.query(`INSERT INTO venue (kind, name, area) VALUES ('virtual', 'Late Room A', 'virtual'), ('virtual', 'Late Room B', 'virtual') RETURNING id`)),
      `UPDATE venue SET name = name || '2', updated_at = now() WHERE id = $1`,
    ],
    [
      'an event',
      async () => ids(await owner.query(`INSERT INTO event_occurrence (title, starts_at, visibility) VALUES ('Late Supper A', '2061-02-10T18:00:00Z', 'public'), ('Late Supper B', '2061-02-11T18:00:00Z', 'public') RETURNING id`)),
      `UPDATE event_occurrence SET title = title || '2', updated_at = now() WHERE id = $1`,
    ],
    [
      'a series',
      async () =>
        ids(
          await owner.query(
            `INSERT INTO event_series (slug, title, category, recurrence, starts_on, area) VALUES ('late-a', 'Late Lunch A', 'lunch', 'FREQ=MONTHLY', '2061-02-01', 'virtual'), ('late-b', 'Late Lunch B', 'lunch', 'FREQ=MONTHLY', '2061-02-01', 'virtual') RETURNING id`,
          ),
        ),
      `UPDATE event_series SET title = title || '2', updated_at = now() WHERE id = $1`,
    ],
    [
      'a final',
      async () => ids(await owner.query(`SELECT id FROM render_job WHERE edition_id = $1 AND kind = 'final' AND finished_at IS NOT NULL ORDER BY created_at LIMIT 2`, [edition])),
      `UPDATE render_job SET finished_at = now() WHERE id = $1`,
    ],
    [
      'an edition',
      async () => {
        const made = ids(
          await owner.query(
            `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('1998-02', 1, 1, 'Made-up Late A', 'regular', '1998-02-01', '1998-03-31', 'collecting'), ('1998-04', 1, 2, 'Made-up Late B', 'regular', '1998-04-01', '1998-05-31', 'collecting') RETURNING id`,
          ),
        );
        await owner.query(`UPDATE edition SET status = 'proof', frozen_at = '1998-03-01' WHERE id = ANY($1::uuid[])`, [made]);
        return made;
      },
      `UPDATE edition SET status = 'published', published_at = now() WHERE id = $1`,
    ],
  ];
  it.each(RACES)('sees %s changed by a transaction that began before a later change and commits after a pass saw it', async (_what, rows, write) => {
    const [a, b] = await rows();
    let passes = 0;
    const keeper = startFinalsKeeper({ ...deps(), intervalMs: 20, onPass: () => void (passes += 1) });
    const late = new pg.Client({ connectionString: ownerUrl });
    await late.connect();
    try {
      await waitFor(() => passes >= 1);
      await wait(100);
      await late.query('BEGIN');
      await late.query(`SELECT now()`);
      await wait(50);
      // Another write, later in time, commits first; a pass sees it.
      await owner.query(write, [b]);
      const seen = passes;
      await waitFor(() => passes > seen);
      await wait(100);
      // The early transaction writes and commits now: its time is older than the one the pass saw.
      await late.query(write, [a]);
      const before = passes;
      await late.query('COMMIT');
      await waitFor(() => passes > before, 2_000);
      expect(passes).toBeGreaterThan(before);
    } finally {
      await late.end();
      await keeper.stop();
    }
  });

  it('skips an edition another run holds, so no final is queued twice', async () => {
    const holder = await api.pool.connect();
    await owner.query(RETIRE, [edition]);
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
