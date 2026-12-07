// NEWS-RENDER R3a (0039): the Treasurer's report and the membership figures of an edition, the freeze's input hashes
// (S11), and the audit subjects that name them (N4). Exercised as the APPLICATION role and as the owner.
//   APPLY    0039 applies fresh, and on top of a 0038 database that holds a frozen edition (it keeps no hashes).
//   MODEL    treasurer_report holds cents: deposits and checks >= 0, every amount under 10^12 cents in size, and
//            beginning + deposits - checks = ending (the sum CHECK). membership_stats holds three counts >= 0 and no
//            per-member column; neither has a note or a visibility (S12: members-only, fixed). One row per edition.
//   F3       (PLAN H, until LGN4-GUARD) 0039's keys are NO ACTION, it adds no trigger, rule or domain, its only
//            non-constant default is created_at now(), and its header carries the F3 note. Both tables hold amounts
//            or counts a CHECK's DETAIL would carry, and an officer's sub: RLS enabled and forced, with 0037's one
//            policy, so a failing CHECK reaches the app role and the owner with no DETAIL and no amount.
// Every subject and value here is made up.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0039_issue_figures.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FK_VIOLATION = '23503';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

/** The tables 0039 adds: both under RLS, enabled and forced (rls-0037's LISTED rule), with the reason. */
export const LISTED_0039: Record<string, string> = {
  membership_stats: 'counts a CHECK names in its DETAIL, and the entering officer\'s sub',
  treasurer_report: 'amounts in cents a CHECK names in its DETAIL, and the entering officer\'s sub',
};

/** A temp copy, inside the database's container, of the migrations numbered below `below`. */
async function treeBelow(name: string, below: number): Promise<string> {
  const dir = `/tmp/${name}`;
  const run = await dockerExec([
    'sh',
    '-c',
    `rm -rf ${dir} && mkdir -p ${dir} && cp /repo/migrations/*.sql ${dir}/ && for f in ${dir}/*.sql; do n=$(basename "$f"); n=\${n%%_*}; if [ "$n" -ge ${below} ]; then rm "$f"; fi; done`,
  ]);
  if (run.code !== 0) throw new Error(`could not copy the migrations: ${run.stderr}`);
  return dir;
}

describe('0039 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string =>
    sql()
      .replace(/--[^\n]*/g, '')
      .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');

  it('carries the F3 note in its header (PLAN H)', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    expect(header).toMatch(/F3/);
    expect(header).toMatch(/NO ACTION/);
    expect(header).toMatch(/no trigger/i);
    expect(header).toMatch(/created_at/);
    expect(header).toMatch(/FORCE/);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain, function or ON DELETE / ON UPDATE action, and no ballot', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|FUNCTION|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
    expect(body).not.toMatch(/ballot/i);
  });

  it('gives neither table a note or a visibility (S12)', () => {
    expect(executable()).not.toMatch(/\b(note|visibility)\b/i);
  });
});

describe.skipIf(!live)('schema after NEWS-RENDER R3a (0039)', () => {
  let fresh: string;
  let upgraded: string;
  /** At 0041 (below 0042's guard), with a site freeze made at 0038: only for the check that needs a pre-0042 freeze. */
  let before42: string;
  let app: pg.Pool;
  let owner: pg.Client;
  let frozen: string;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (status = 'collecting'): Promise<string> => {
    n += 1;
    const { id } = await one<{ id: string }>(
      app,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 41, $2, 'Made-up issue', 'regular', '2032-02-01', '2032-03-31', $3) RETURNING id`,
      [`2032-${String(n).padStart(2, '0')}`, n, status],
    );
    return id;
  };
  /** A report row, as `cols` override the made-up good one: 100.00 + 25.00 - 5.00 = 120.00. */
  const report = (editionId: string, cols: Partial<Record<'beginning_cents' | 'deposits_cents' | 'checks_cents' | 'ending_cents', number | string>> = {}): Promise<string> => {
    const c = { beginning_cents: 10000, deposits_cents: 2500, checks_cents: 500, ending_cents: 12000, ...cols };
    return sqlstate(
      app,
      `INSERT INTO treasurer_report (edition_id, period_label, beginning_cents, deposits_cents, checks_cents, ending_cents, entered_by_sub, updated_at) VALUES ($1, 'Made-up period', $2, $3, $4, $5, 'sub-treasurer', now())`,
      [editionId, c.beginning_cents, c.deposits_cents, c.checks_cents, c.ending_cents],
    );
  };
  const stats = (editionId: string, cols: Partial<Record<'entered' | 'exited' | 'total', number>> = {}): Promise<string> => {
    const c = { entered: 3, exited: 1, total: 120, ...cols };
    return sqlstate(app, `INSERT INTO membership_stats (edition_id, period_label, entered, exited, total, entered_by_sub, updated_at) VALUES ($1, 'Made-up period', $2, $3, $4, 'sub-membership', now())`, [
      editionId,
      c.entered,
      c.exited,
      c.total,
    ]);
  };

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_figures0039_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`fresh migrate failed: ${all.stderr}`);

    // On top of 0038, migrated to HEAD (A38: F3, MODEL and FROZEN run at head).
    upgraded = await freshDatabase('nwfl_figures0039_up');
    const at38 = await migrate(upgraded, await treeBelow(`${upgraded}-at38`, 39));
    if (at38.code !== 0) throw new Error(`migrate to 0038 failed: ${at38.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
    await edition();
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate 0038 -> head failed: ${up.stderr}`);

    // Only the pre-0042 site freeze: an edition frozen at 0038, then 0039 to 0041 on top of it.
    before42 = await freshDatabase('nwfl_figures0039_b42');
    const b38 = await migrate(before42, await treeBelow(`${before42}-at38`, 39));
    if (b38.code !== 0) throw new Error(`migrate to 0038 failed: ${b38.stderr}`);
    const early = new pg.Client({ connectionString: urlFor(APP, APP_PW, before42) });
    await early.connect();
    try {
      frozen = (
        await one<{ id: string }>(
          early,
          `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('2032-99', 41, 99, 'Made-up issue', 'regular', '2032-02-01', '2032-03-31', 'collecting') RETURNING id`,
        )
      ).id;
      await early.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [frozen]);
    } finally {
      await early.end();
    }
    const b41 = await migrate(before42, await treeBelow(`${before42}-to41`, 42));
    if (b41.code !== 0) throw new Error(`migrate 0038 -> 0041 over a site freeze failed: ${b41.stderr}`);
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    for (const db of [fresh, upgraded, before42]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  describe('APPLY', () => {
    it('applies fresh and on top of 0038, as the next number, recorded once', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE filename LIKE '0039_%'`);
          expect(rows.map((r) => r.filename)).toEqual([FILE]);
        } finally {
          await client.end();
        }
      }
    });

    it('keeps an edition frozen before 0039 frozen, with no input hashes (to 0041, below the 0042 guard)', async () => {
      const early = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, before42) });
      await early.connect();
      try {
        expect(await one(early, `SELECT status, frozen_members_input_sha256, frozen_public_input_sha256 FROM edition WHERE id = $1`, [frozen])).toEqual({
          status: 'proof',
          frozen_members_input_sha256: null,
          frozen_public_input_sha256: null,
        });
        expect((await early.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE filename LIKE '0039_%'`)).rows).toEqual([{ n: 1 }]);
      } finally {
        await early.end();
      }
    });

    it('adds exactly the two tables, each with RLS enabled and forced and 0037\'s one policy', async () => {
      const { rows } = await owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname = ANY($1) ORDER BY relname`,
        [Object.keys(LISTED_0039)],
      );
      expect(rows).toEqual(Object.keys(LISTED_0039).sort().map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
      const policies = await owner.query(
        `SELECT polrelid::regclass::text AS rel, polname, polcmd::text AS polcmd, polpermissive, polroles::regrole[]::text AS roles, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck
           FROM pg_policy WHERE polrelid::regclass::text = ANY($1) ORDER BY 1`,
        [Object.keys(LISTED_0039)],
      );
      expect(policies.rows).toEqual(
        Object.keys(LISTED_0039).sort().map((rel) => ({ rel, polname: 'lgn4_grants_only', polcmd: '*', polpermissive: true, roles: '{-}', qual: 'true', withcheck: 'true' })),
      );
      for (const reason of Object.values(LISTED_0039)) expect(reason).not.toBe('');
      const at38 = await freshDatabase('nwfl_figures0039_at38');
      try {
        const run = await migrate(at38, await treeBelow(`${at38}-tree`, 39));
        expect(run.code, run.stderr).toBe(0);
        const tables = async (db: string): Promise<string[]> => {
          const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
          await client.connect();
          try {
            return (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
          } finally {
            await client.end();
          }
        };
        // Against the tree at 0039, not the latest: a later migration's tables are its own.
        const at39 = await freshDatabase('nwfl_figures0039_at39');
        const run39 = await migrate(at39, await treeBelow(`${at39}-tree`, 40));
        expect(run39.code, run39.stderr).toBe(0);
        const before = new Set(await tables(at38));
        const added = (await tables(at39)).filter((t) => !before.has(t));
        await dockerExec(['sh', '-c', `rm -rf /tmp/${at39}-*`]);
        // N4: the subject kinds widen by exactly the two new subjects; every earlier one is kept.
        const kinds = async (db: string): Promise<string[]> => {
          const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
          await client.connect();
          try {
            const def = (await client.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'audit_event_subject_kind_check'`)).rows[0]?.def ?? '';
            return [...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1] as string).sort();
          } finally {
            await client.end();
          }
        };
        const was = await kinds(at38);
        const now = await kinds(at39);
        await dropDatabase(at39);
        expect(added).toEqual(Object.keys(LISTED_0039).sort());
        expect(was.length).toBeGreaterThan(10);
        expect(now).toEqual([...was, 'membership_stats', 'treasurer_report'].sort());
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${at38}-*`]);
        await dropDatabase(at38);
      }
    }, 120_000);

    it('gives the tables exactly their columns: totals only, no per-member column, no note, no visibility', async () => {
      const { rows } = await owner.query<{ t: string; c: string }>(
        `SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1) ORDER BY 1, ordinal_position`,
        [Object.keys(LISTED_0039)],
      );
      expect(rows.map((r) => `${r.t}.${r.c}`)).toEqual([
        'membership_stats.edition_id',
        'membership_stats.period_label',
        'membership_stats.entered',
        'membership_stats.exited',
        'membership_stats.total',
        'membership_stats.entered_by_sub',
        'membership_stats.created_at',
        'membership_stats.updated_at',
        'treasurer_report.edition_id',
        'treasurer_report.period_label',
        'treasurer_report.beginning_cents',
        'treasurer_report.deposits_cents',
        'treasurer_report.checks_cents',
        'treasurer_report.ending_cents',
        'treasurer_report.entered_by_sub',
        'treasurer_report.created_at',
        'treasurer_report.updated_at',
      ]);
    });
  });

  describe('F3 (PLAN H)', () => {
    it('gives every key of the new tables NO ACTION both ways', async () => {
      const { rows } = await owner.query<{ name: string; del: string; upd: string }>(
        `SELECT conname AS name, confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint WHERE contype = 'f' AND conrelid::regclass::text = ANY($1) ORDER BY 1`,
        [Object.keys(LISTED_0039)],
      );
      expect(rows.length).toBe(2);
      for (const fk of rows) expect([fk.name, fk.del, fk.upd]).toEqual([fk.name, 'a', 'a']);
    });

    it('adds no trigger or rule on the new tables, and no domain', async () => {
      expect((await owner.query(`SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY($1)`, [Object.keys(LISTED_0039)])).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class::regclass::text = ANY($1)`, [Object.keys(LISTED_0039)])).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    });

    it('has created_at now() as its only default', async () => {
      const { rows } = await owner.query<{ rel: string; col: string; def: string }>(
        `SELECT c.relname AS rel, a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d
           JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE c.relname = ANY($1) OR (c.relname = 'edition' AND a.attname LIKE 'frozen_%_input_sha256') ORDER BY 1, 2`,
        [Object.keys(LISTED_0039)],
      );
      expect(rows).toEqual([
        { rel: 'membership_stats', col: 'created_at', def: 'now()' },
        { rel: 'treasurer_report', col: 'created_at', def: 'now()' },
      ]);
    });

    // The 12-15 milestone's DB half: a bad sum is refused, and the error carries no amount, for the app role and the owner.
    it('a bad sum errs with its constraint, no DETAIL and no amount, for the app role and the owner (FORCE)', async () => {
      const ed = await edition();
      for (const client of [app, owner]) {
        try {
          await client.query(
            `INSERT INTO treasurer_report (edition_id, period_label, beginning_cents, deposits_cents, checks_cents, ending_cents, entered_by_sub, updated_at) VALUES ($1, 'Made-up period', 731911, 4417, 919, 731912, 'sub-treasurer', now())`,
            [ed],
          );
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string; message?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'treasurer_report_sum', undefined]);
          expect(e.message).not.toMatch(/731911|4417|919|731912|7319\.11|sub-treasurer/);
        }
      }
      try {
        await app.query(`INSERT INTO membership_stats (edition_id, period_label, entered, exited, total, entered_by_sub, updated_at) VALUES ($1, 'Made-up period', 4413, 1, -6271, 'sub-membership', now())`, [ed]);
        expect.unreachable();
      } catch (error) {
        const e = error as { code?: string; constraint?: string; detail?: string; message?: string };
        expect([e.code, e.detail]).toEqual([CHECK_VIOLATION, undefined]);
        expect(e.message).not.toMatch(/4413|6271|sub-membership/);
      }
    });
  });

  describe('MODEL', () => {
    it('takes a report whose sum holds, once per edition, and refuses one whose sum does not', async () => {
      const ed = await edition();
      expect(await report(ed, { ending_cents: 12001 })).toBe(CHECK_VIOLATION);
      expect(await report(ed, { beginning_cents: -5000, ending_cents: -3000 })).toBe('ok');
      expect(await report(ed)).toBe(UNIQUE_VIOLATION);
      expect(await sqlstate(app, `UPDATE treasurer_report SET beginning_cents = 10000, ending_cents = 12000 WHERE edition_id = $1`, [ed])).toBe('ok');
      expect(await sqlstate(app, `UPDATE treasurer_report SET ending_cents = 1 WHERE edition_id = $1`, [ed])).toBe(CHECK_VIOLATION);
    });

    it.each([
      ['negative deposits', { deposits_cents: -1, ending_cents: 9499 }],
      ['negative checks', { checks_cents: -1, ending_cents: 12501 }],
      ['a beginning of 10^12 cents', { beginning_cents: '1000000000000', ending_cents: '1000000002000' }],
      ['a beginning of -10^12 cents', { beginning_cents: '-1000000000000', ending_cents: '-999999998000' }],
      ['deposits of 10^12 cents', { deposits_cents: '1000000000000', ending_cents: '1000000009500' }],
      ['checks of 10^12 cents', { beginning_cents: '2000000000000', checks_cents: '1000000000000', ending_cents: '1000000002500' }],
      ['an ending of 10^12 cents', { beginning_cents: '999999999999', deposits_cents: 1, checks_cents: 0, ending_cents: '1000000000000' }],
    ])('refuses a report with %s', async (_why, cols) => {
      expect(await report(await edition(), cols)).toBe(CHECK_VIOLATION);
    });

    it('takes amounts just under 10^12 cents in size', async () => {
      expect(await report(await edition(), { beginning_cents: '999999999999', deposits_cents: 0, checks_cents: 0, ending_cents: '999999999999' })).toBe('ok');
      expect(await report(await edition(), { beginning_cents: '-999999999999', deposits_cents: 0, checks_cents: 0, ending_cents: '-999999999999' })).toBe('ok');
    });

    it.each([
      ['an empty period', ''],
      ['a period over 120 characters', 'x'.repeat(121)],
    ])('refuses a report or figures with %s', async (_why, label) => {
      const ed = await edition();
      expect(
        await sqlstate(
          app,
          `INSERT INTO treasurer_report (edition_id, period_label, beginning_cents, deposits_cents, checks_cents, ending_cents, entered_by_sub, updated_at) VALUES ($1, $2, 0, 0, 0, 0, 'sub-treasurer', now())`,
          [ed, label],
        ),
      ).toBe(CHECK_VIOLATION);
      expect(await sqlstate(app, `INSERT INTO membership_stats (edition_id, period_label, entered, exited, total, entered_by_sub, updated_at) VALUES ($1, $2, 0, 0, 0, 'sub-membership', now())`, [ed, label])).toBe(
        CHECK_VIOLATION,
      );
    });

    it('takes counts of 0 and up, once per edition, and refuses a negative one', async () => {
      const ed = await edition();
      expect(await stats(ed, { entered: -1 })).toBe(CHECK_VIOLATION);
      expect(await stats(ed, { exited: -1 })).toBe(CHECK_VIOLATION);
      expect(await stats(ed, { total: -1 })).toBe(CHECK_VIOLATION);
      expect(await stats(ed, { entered: 0, exited: 0, total: 0 })).toBe('ok');
      expect(await stats(ed)).toBe(UNIQUE_VIOLATION);
    });

    it('refuses figures for an edition that does not exist (NO ACTION keys)', async () => {
      const ghost = '6a1f0c8e-0000-4000-8000-000000000039';
      expect(await report(ghost)).toBe(FK_VIOLATION);
      expect(await stats(ghost)).toBe(FK_VIOLATION);
    });

    it('stores an edition\'s input hashes as 32 bytes, or none', async () => {
      // Written as the owner: since 0042 (R5b-2 fix round 1, S-1) only edition_freeze_signoff sets the pair.
      const ed = await edition();
      expect(await sqlstate(owner, `UPDATE edition SET frozen_members_input_sha256 = $2, frozen_public_input_sha256 = $3 WHERE id = $1`, [ed, Buffer.alloc(32, 1), Buffer.alloc(32, 2)])).toBe('ok');
      expect(await sqlstate(owner, `UPDATE edition SET frozen_members_input_sha256 = $2 WHERE id = $1`, [ed, Buffer.alloc(31)])).toBe(CHECK_VIOLATION);
      expect(await sqlstate(owner, `UPDATE edition SET frozen_public_input_sha256 = $2 WHERE id = $1`, [ed, Buffer.alloc(33)])).toBe(CHECK_VIOLATION);
    });

    it('audits on the new subjects (N4), and still refuses an unknown one', async () => {
      const ed = await edition();
      for (const kind of ['treasurer_report', 'membership_stats']) {
        expect(await sqlstate(app, `INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('user', 'figures_save', $1, $2)`, [kind, ed]), kind).toBe('ok');
      }
      expect(await sqlstate(app, `INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('user', 'figures_save', 'edition_ballot', $1)`, [ed])).toBe(CHECK_VIOLATION);
      for (const kind of ['content_item', 'edition', 'approval_rule', 'redaction_mark_removal']) {
        expect(await sqlstate(app, `INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('user', 'figures_save', $1, $2)`, [kind, ed]), kind).toBe('ok');
      }
    });
  });
});
