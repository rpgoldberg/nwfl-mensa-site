// 0044 (COMPOSE C1-2, C1-10): issue_report_tick, the Editor's one tick that the Treasurer's report agrees with the
// minutes, stored with the sha256 of what was compared. In order:
//   AS WRITTEN  the F3 note in its header, the lock timeout first, no trigger, rule, domain, function or key action.
//   APPLY       fresh and on top of 0043, recorded once; exactly the one table, RLS enabled and forced with 0037's one
//               policy; exactly its columns (no amount, no text but the ticker's sub).
//   GRANTS      the app role reads, adds and replaces a tick, never deletes one; the worker has none of it.
//   F3          its key NO ACTION both ways; no trigger, rule or domain; ticked_at now() its only default; a failing
//               CHECK errs with no DETAIL (no sub, no hash) for the app role and the owner.
// Every value is made up.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0044_report_tick.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const NOT_PERMITTED = '42501';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

/** The table 0044 adds, under RLS (rls-0037's LISTED rule), with the reason. */
export const LISTED_0044: Record<string, string> = {
  issue_report_tick: "the ticking officer's sub, which a failing CHECK names in its DETAIL",
};

/** A temp copy, inside the database's container, of the migrations numbered below `below`. */
export async function treeBelow(name: string, below: number): Promise<string> {
  const dir = `/tmp/${name}`;
  const run = await dockerExec([
    'sh',
    '-c',
    `rm -rf ${dir} && mkdir -p ${dir} && cp /repo/migrations/*.sql ${dir}/ && for f in ${dir}/*.sql; do n=$(basename "$f"); n=\${n%%_*}; if [ "$n" -ge ${below} ]; then rm "$f"; fi; done`,
  ]);
  if (run.code !== 0) throw new Error(`could not copy the migrations: ${run.stderr}`);
  return dir;
}

describe('0044 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note in its header: row security, key actions, triggers, domain CHECKs and defaults', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    expect(header).toMatch(/F3/);
    expect(header).toMatch(/NO ACTION/);
    expect(header).toMatch(/no trigger/i);
    expect(header).toMatch(/domain/i);
    expect(header).toMatch(/ticked_at/);
    expect(header).toMatch(/FORCE/);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain, function or ON DELETE / ON UPDATE action, and touches no other table', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|FUNCTION|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
    expect(body).not.toMatch(/ALTER\s+TABLE\s+(?!issue_report_tick\b)/i);
    expect(body).not.toMatch(/\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+(?!issue_report_tick\b)\w+\s+(SET|WHERE|\()/i);
  });
});

describe.skipIf(!live)('schema after COMPOSE C1 (0044)', () => {
  let fresh: string;
  let upgraded: string;
  let app: pg.Pool;
  let worker: pg.Client;
  let owner: pg.Client;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (client: pg.Pool | pg.Client): Promise<string> => {
    n += 1;
    return (
      await one<{ id: string }>(
        client,
        `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 44, $2, 'Made-up issue', 'regular', '2035-02-01', '2035-03-31', 'collecting') RETURNING id`,
        [`2035-${String(n).padStart(2, '0')}`, n],
      )
    ).id;
  };
  const HASH_A = Buffer.alloc(32, 0xa1);
  const HASH_B = Buffer.alloc(32, 0xb2);

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_tick0044_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_tick0044_up');
    const at43 = await migrate(upgraded, await treeBelow(`${upgraded}-at43`, 44));
    if (at43.code !== 0) throw new Error(`migrate to 0043 failed: ${at43.stderr}`);
    const early = new pg.Client({ connectionString: urlFor(APP, APP_PW, upgraded) });
    await early.connect();
    await edition(early).finally(() => early.end());
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate 0043 -> head failed: ${up.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
    worker = new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, upgraded) });
    await worker.connect();
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await worker?.end();
    for (const db of [fresh, upgraded]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  describe('APPLY', () => {
    it('applies fresh and on top of 0043, recorded once', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE filename LIKE '0044_%'`);
          expect(rows.map((r) => r.filename)).toEqual([FILE]);
        } finally {
          await client.end();
        }
      }
    });

    it('adds exactly the one table, with RLS enabled and forced and 0037\'s one policy, and exactly its columns', async () => {
      const tables = async (db: string): Promise<string[]> => {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          return (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
        } finally {
          await client.end();
        }
      };
      const at43 = await freshDatabase('nwfl_tick0044_at43');
      try {
        const run = await migrate(at43, await treeBelow(`${at43}-tree`, 44));
        expect(run.code, run.stderr).toBe(0);
        const before = new Set(await tables(at43));
        expect((await tables(fresh)).filter((t) => !before.has(t))).toEqual(Object.keys(LISTED_0044));
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${at43}-*`]);
        await dropDatabase(at43);
      }
      expect(await one(owner, `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'issue_report_tick'`)).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      const policies = await owner.query(
        `SELECT polname, polcmd::text AS polcmd, polpermissive, polroles::regrole[]::text AS roles, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck
           FROM pg_policy WHERE polrelid = 'issue_report_tick'::regclass`,
      );
      expect(policies.rows).toEqual([{ polname: 'lgn4_grants_only', polcmd: '*', polpermissive: true, roles: '{-}', qual: 'true', withcheck: 'true' }]);
      const { rows } = await owner.query<{ c: string; t: string }>(
        `SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'issue_report_tick' ORDER BY ordinal_position`,
      );
      expect(rows.map((r) => `${r.c} ${r.t}`)).toEqual(['edition_id uuid', 'minutes_sha256 bytea', 'report_sha256 bytea', 'ticked_by_sub text', 'ticked_at timestamp with time zone']);
    });
  });

  describe('GRANTS', () => {
    it('lets the app role read, add and replace a tick, and never delete one; the worker has none of it', async () => {
      const ed = await edition(app);
      expect(await sqlstate(app, `INSERT INTO issue_report_tick (edition_id, minutes_sha256, report_sha256, ticked_by_sub) VALUES ($1, $2, $3, 'sub-editor')`, [ed, HASH_A, HASH_B])).toBe('ok');
      expect(await sqlstate(app, `UPDATE issue_report_tick SET minutes_sha256 = $2, report_sha256 = $3, ticked_by_sub = 'sub-admin', ticked_at = now() WHERE edition_id = $1`, [ed, HASH_B, HASH_A])).toBe('ok');
      expect(await one(app, `SELECT ticked_by_sub, minutes_sha256 = $2 AS m FROM issue_report_tick WHERE edition_id = $1`, [ed, HASH_B])).toEqual({ ticked_by_sub: 'sub-admin', m: true });
      expect(await sqlstate(app, `UPDATE issue_report_tick SET edition_id = edition_id WHERE edition_id = $1`, [ed])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM issue_report_tick WHERE edition_id = $1`, [ed])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `TRUNCATE issue_report_tick`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT 1 FROM issue_report_tick`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `INSERT INTO issue_report_tick (edition_id, minutes_sha256, report_sha256, ticked_by_sub) VALUES ($1, $2, $3, 's')`, [ed, HASH_A, HASH_B])).toBe(NOT_PERMITTED);
    });
  });

  describe('F3 (C1-10)', () => {
    it('gives its key NO ACTION both ways', async () => {
      const { rows } = await owner.query<{ del: string; upd: string }>(`SELECT confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint WHERE contype = 'f' AND conrelid = 'issue_report_tick'::regclass`);
      expect(rows).toEqual([{ del: 'a', upd: 'a' }]);
    });

    it('adds no trigger or rule on it, and no domain anywhere', async () => {
      expect((await owner.query(`SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = 'issue_report_tick'::regclass`)).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class = 'issue_report_tick'::regclass`)).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    });

    it('has ticked_at now() as its only default', async () => {
      const { rows } = await owner.query(
        `SELECT a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = 'issue_report_tick'::regclass`,
      );
      expect(rows).toEqual([{ col: 'ticked_at', def: 'now()' }]);
    });

    it('a failing CHECK errs with its constraint and no DETAIL, for the app role and the owner (FORCE)', async () => {
      const ed = await edition(app);
      for (const client of [app, owner]) {
        try {
          await client.query(`INSERT INTO issue_report_tick (edition_id, minutes_sha256, report_sha256, ticked_by_sub) VALUES ($1, $2, $3, 'sub-made-up-ticker')`, [ed, Buffer.alloc(31, 7), HASH_B]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string; message?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'issue_report_tick_minutes_sha256', undefined]);
          expect(e.message).not.toMatch(/sub-made-up-ticker|0707|a1a1/);
        }
      }
    });
  });
});
