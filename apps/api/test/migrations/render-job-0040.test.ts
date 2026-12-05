// NEWS-RENDER R5a (0040): the render job (claim and lease like pdf_regen, bounded retries), its payload, and
// the freeze's snapshot of the issue's render input. Exercised as the APPLICATION role, the WORKER role and
// the owner.
//   APPLY    0040 applies fresh, and on top of the tree below it (0038, or 0039 once R3a is in), recorded once;
//            it adds exactly three tables: render_job NOT_LISTED with its reason, render_payload and
//            edition_snapshot LISTED (RLS enabled and forced, 0037's one policy).
//   F3       (PLAN H, until LGN4-GUARD) its keys are NO ACTION, it adds no trigger, rule or domain, its only
//            non-constant default is created_at now(), and its header carries the F3 note.
//   GRANTS   the app role queues a job and its payload and reads them, and changes neither; the claim, input
//            and finish functions are the worker's alone (nwfl_worker_grants()); the worker reads no table.
//   CLAIM    one job is claimed once under a race; a lease that ran out is taken over and the old claim can
//            neither read the input nor finish; a job claimed 6 times without finishing is refused gave_up.
//   FINISH   done: pages, size and sha256 kept, the PDF stored, warnings added, ONE audit row (edition,
//            audience, pages, sha256; no text); an audit row that cannot be written refuses the render; only
//            the newest 3 proofs per edition and audience keep their bytes.
// Every subject and value here is made up.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0040_render_job.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const NOT_PERMITTED = '42501';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

/** The table 0040 adds without RLS, with the reason (rls-0037's NOT_LISTED rule). */
export const NOT_LISTED_0040: Record<string, string> = {
  render_job: 'ids, fixed words (kind, audience, status, refusal code), counters, a sha256 and times',
};
/** The tables 0040 adds with RLS enabled and forced: they hold the issue's text. */
export const LISTED_0040 = ['edition_snapshot', 'render_payload'];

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

describe('0040 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string =>
    sql()
      .replace(/--[^\n]*/g, '')
      .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');

  it('carries the F3 note in its header (PLAN H)', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    expect(header).toMatch(/F3/);
    expect(header).toMatch(/NO ACTION/);
    expect(header).toMatch(/[Nn]o trigger/);
    expect(header).toMatch(/created_at/);
    expect(header).toMatch(/NOT_LISTED/);
    expect(header).toMatch(/LISTED: RLS enabled and forced/);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain or ON DELETE / ON UPDATE action, and no default but created_at now() that is not a constant', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
    expect(body.match(/DEFAULT\s+('[^']*'|[a-z_]+\(\)|\d+)/gi)?.map((d) => d.trim()).sort()).toEqual([
      "DEFAULT '[]'",
      "DEFAULT 'queued'",
      "DEFAULT '{}'",
      "DEFAULT '{}'",
      'DEFAULT 0',
      'DEFAULT now()',
      'DEFAULT now()',
    ]);
  });
});

describe.skipIf(!live)('schema after NEWS-RENDER R5a (0040)', () => {
  let fresh: string;
  let upgraded: string;
  let below: number;
  let app: pg.Pool;
  let worker: pg.Pool;
  let owner: pg.Client;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (): Promise<string> => {
    n += 1;
    const { id } = await one<{ id: string }>(
      app,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 41, $2, 'Made-up issue', 'regular', '2032-02-01', '2032-03-31', 'collecting') RETURNING id`,
      [`2032-${String(n).padStart(2, '0')}`, n],
    );
    return id;
  };
  /** A queued proof job with its payload, as the API queues it. */
  const queue = async (editionId: string, audience = 'members', warnings: unknown[] = []): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', $3, sha256('x'))`, [id, editionId, audience]);
    await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds, warnings) VALUES ($1, $2, 4070908800, $3)`, [id, JSON.stringify({ schema: 'issue-render/1', title: 'Made-up' }), JSON.stringify(warnings)]);
    return id;
  };
  const claim = (lease = 60): Promise<{ job_id: string; claim: string; attempts: number } | undefined> =>
    worker.query<{ job_id: string; claim: string; attempts: number }>(`SELECT job_id, claim, attempts FROM render_job_claim($1)`, [lease]).then((r) => r.rows[0]);
  /** Claims until `job` is the one held (other tests' jobs are finished refused on the way). */
  const claimJob = async (job: string): Promise<{ claim: string; attempts: number }> => {
    for (let i = 0; i < 50; i++) {
      const got = await claim();
      if (got === undefined) break;
      if (got.job_id === job) return got;
      await worker.query(`SELECT render_job_finish($1, $2, NULL, NULL, '[]', 'input')`, [got.job_id, got.claim]);
    }
    throw new Error('the job was never claimed');
  };
  const PDF = Buffer.from('%PDF-1.7\n% made-up proof bytes\n');
  const finish = (job: string, held: string, pdf: Buffer | null, pages: number | null, warnings: unknown[] = [], refusal: string | null = null): Promise<boolean> =>
    worker.query<{ done: boolean }>(`SELECT render_job_finish($1, $2, $3, $4, $5, $6) AS done`, [job, held, pdf, pages, JSON.stringify(warnings), refusal]).then((r) => r.rows[0]?.done === true);

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_render0040_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`fresh migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_render0040_up');
    below = 40;
    const before = await migrate(upgraded, await treeBelow(`${upgraded}-below`, below));
    if (before.code !== 0) throw new Error(`migrate below 0040 failed: ${before.stderr}`);
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate to 0040 failed: ${up.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    worker = new pg.Pool({ connectionString: urlFor(WORKER, WORKER_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await worker?.end();
    await owner?.end();
    for (const db of [fresh, upgraded]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  describe('APPLY', () => {
    it('applies fresh and on top of the tree below it, recorded once', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE filename LIKE '0040_%'`);
          expect(rows.map((r) => r.filename)).toEqual([FILE]);
        } finally {
          await client.end();
        }
      }
    });

    it('adds exactly three tables: render_job NOT_LISTED with its reason, the other two forced with the one policy', async () => {
      const tables = async (db: string): Promise<string[]> => {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          return (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
        } finally {
          await client.end();
        }
      };
      // What 0040 itself adds: the tree up to it against the tree below it (a later migration's tables are its own).
      const at = await freshDatabase('nwfl_render0040_at');
      const upTo = await freshDatabase('nwfl_render0040_upto');
      try {
        expect((await migrate(at, await treeBelow(`${at}-tree`, below))).code).toBe(0);
        expect((await migrate(upTo, await treeBelow(`${upTo}-tree`, below + 1))).code).toBe(0);
        const before = new Set(await tables(at));
        expect((await tables(upTo)).filter((t) => !before.has(t))).toEqual([...Object.keys(NOT_LISTED_0040), ...LISTED_0040].sort());
      } finally {
        for (const name of [at, upTo]) {
          await dockerExec(['sh', '-c', `rm -rf /tmp/${name}-*`]);
          await dropDatabase(name);
        }
      }
      for (const reason of Object.values(NOT_LISTED_0040)) expect(reason).not.toBe('');
      const { rows } = await owner.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY relname`,
        [[...Object.keys(NOT_LISTED_0040), ...LISTED_0040]],
      );
      expect(rows).toEqual([
        { relname: 'edition_snapshot', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'render_job', relrowsecurity: false, relforcerowsecurity: false },
        { relname: 'render_payload', relrowsecurity: true, relforcerowsecurity: true },
      ]);
      const policies = await owner.query(
        `SELECT polrelid::regclass::text AS rel, polname, polcmd, polpermissive, polroles::text AS roles, pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS withcheck
           FROM pg_policy WHERE polrelid::regclass::text = ANY($1) ORDER BY 1`,
        [LISTED_0040],
      );
      expect(policies.rows).toEqual(LISTED_0040.map((rel) => ({ rel, polname: 'lgn4_grants_only', polcmd: '*', polpermissive: true, roles: '{0}', qual: 'true', withcheck: 'true' })));
    }, 180_000);
  });

  describe('F3 (PLAN H)', () => {
    const NEW = ['render_job', 'render_payload', 'edition_snapshot'];

    it('gives every key of the new tables NO ACTION both ways', async () => {
      const { rows } = await owner.query<{ name: string; del: string; upd: string }>(
        `SELECT conname AS name, confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint WHERE contype = 'f' AND conrelid::regclass::text = ANY($1) ORDER BY 1`,
        [NEW],
      );
      // 0040's three, and 0041's render_job.file_id (R5b-1, A25): every one NO ACTION.
      expect(rows.length).toBe(4);
      for (const fk of rows) expect([fk.name, fk.del, fk.upd]).toEqual([fk.name, 'a', 'a']);
    });

    it('adds no trigger or rule on the new tables, and no domain', async () => {
      expect((await owner.query(`SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY($1)`, [NEW])).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class::regclass::text = ANY($1)`, [NEW])).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    });

    it('has created_at now() as its only non-constant default', async () => {
      const { rows } = await owner.query<{ rel: string; col: string; def: string }>(
        `SELECT c.relname AS rel, a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d
           JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE c.relname = ANY($1) ORDER BY 1, 2`,
        [NEW],
      );
      expect(rows).toEqual([
        { rel: 'edition_snapshot', col: 'created_at', def: 'now()' },
        // NEWS-RENDER R5b-1 fix round 1 (0041): asked, a constant default.
        { rel: 'render_job', col: 'asked', def: 'false' },
        { rel: 'render_job', col: 'attempts', def: '0' },
        { rel: 'render_job', col: 'created_at', def: 'now()' },
        { rel: 'render_job', col: 'status', def: "'queued'::text" },
        { rel: 'render_payload', col: 'image_ids', def: "'{}'::uuid[]" },
        { rel: 'render_payload', col: 'images', def: "'{}'::bytea[]" },
        // NEWS-RENDER R5b-1 (0041): the gate's quotes, a constant default.
        { rel: 'render_payload', col: 'quotes', def: "'{}'::text[]" },
        { rel: 'render_payload', col: 'warnings', def: "'[]'::jsonb" },
      ]);
    });

    it('a CHECK on a listed table errs with its constraint and no DETAIL, for the app role and the owner (FORCE)', async () => {
      const ed = await edition();
      const job = randomUUID();
      await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', 'members', sha256('x'))`, [job, ed]);
      for (const client of [app, owner]) {
        try {
          await client.query(`INSERT INTO render_payload (job_id, input, creation_seconds) VALUES ($1, '["Made-up canary 0040"]', 1)`, [job]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'render_payload_input', undefined]);
        }
        try {
          await client.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', '"Made-up canary 0040"', $2, '{}')`, [ed, Buffer.alloc(32)]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'edition_snapshot_input', undefined]);
        }
        try {
          await client.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', '{}', $2, '"Made-up canary 0040"')`, [ed, Buffer.alloc(32)]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'edition_snapshot_pins', undefined]);
        }
        // A21: a row whose event pins are whole, refused by another CHECK: nothing of the pins is in the error.
        try {
          await client.query(`INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', '{}', '\\x00', '{"events":["Made-up canary 0040"]}')`, [ed]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string };
          expect([e.code, e.constraint]).toEqual([CHECK_VIOLATION, 'edition_snapshot_sha256']);
          expect(JSON.stringify(Object.entries(error as object))).not.toContain('canary');
        }
      }
    });

    it('keeps a proof job’s fingerprint (A21.5): 32 bytes, always there, its CHECK’s error holding ids, words and that hash only', async () => {
      const ed = await edition();
      const id = randomUUID();
      expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience) VALUES ($1, $2, 'proof', 'members')`, [id, ed])).toBe('23502');
      for (const client of [app, owner]) {
        try {
          await client.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', 'members', '\\xabcd')`, [id, ed]);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string };
          expect([e.code, e.constraint]).toEqual([CHECK_VIOLATION, 'render_job_input_sha256']);
          // render_job is NOT_LISTED: its DETAIL shows the row, which has no text to show.
          expect((e.detail ?? '').replace(/^Failing row contains \(|\)\.$/g, '').split(', ').filter((v) => !/^(null|[0-9a-f-]{36}|\\xabcd|proof|members|queued|\d+|f|\d{4}-\d\d-\d\d .*)$/.test(v))).toEqual([]);
        }
      }
      expect(await sqlstate(app, `UPDATE render_job SET input_sha256 = sha256('y') WHERE edition_id = $1`, [ed])).toBe(NOT_PERMITTED);
    });
  });

  describe('GRANTS', () => {
    it('lets the app role queue and read a job, and change neither', async () => {
      const ed = await edition();
      const job = await queue(ed);
      expect(await sqlstate(app, `UPDATE render_job SET status = 'done' WHERE id = $1`, [job])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE render_payload SET pdf = $2 WHERE job_id = $1`, [job, PDF])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM render_job WHERE id = $1`, [job])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM render_payload WHERE job_id = $1`, [job])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience, status) VALUES ($1, $2, 'proof', 'members', 'done')`, [randomUUID(), ed])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `INSERT INTO render_payload (job_id, input, creation_seconds, pdf) VALUES ($1, '{}', 1, $2)`, [randomUUID(), PDF])).toBe(NOT_PERMITTED);
      // The app role reads the result columns, never the queued input.
      expect(await sqlstate(app, `SELECT warnings, pdf FROM render_payload WHERE job_id = $1`, [job])).toBe('ok');
      expect(await sqlstate(app, `SELECT input FROM render_payload WHERE job_id = $1`, [job])).toBe(NOT_PERMITTED);
      expect(await one(app, `SELECT status, attempts FROM render_job WHERE id = $1`, [job])).toEqual({ status: 'queued', attempts: 0 });
    });

    it('gives the claim, input and finish functions to the worker alone; the worker reads no table', async () => {
      expect(await sqlstate(app, `SELECT * FROM render_job_claim(60)`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `SELECT * FROM render_job_input($1, $2)`, [randomUUID(), randomUUID()])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `SELECT render_job_finish($1, $2, NULL, NULL, '[]', 'input')`, [randomUUID(), randomUUID()])).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT 1 FROM render_job LIMIT 1`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT 1 FROM render_payload LIMIT 1`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT 1 FROM edition_snapshot LIMIT 1`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT render_job_finish($1, $2, NULL, NULL, '[]', 'input')`, [randomUUID(), randomUUID()])).toBe('ok');
    });

    // A16 (c): worker-only definers with a fixed search_path; EXECUTE revoked from PUBLIC and from the app role.
    it('makes the three definers SECURITY DEFINER with a fixed search_path, executable by neither PUBLIC nor the app role', async () => {
      const { rows } = await owner.query<{ name: string; definer: boolean; config: string[] | null; pub: boolean; app: boolean; worker: boolean }>(
        `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS pub,
                has_function_privilege('nwfl', p.oid, 'EXECUTE') AS app,
                has_function_privilege('nwfl_worker', p.oid, 'EXECUTE') AS worker
           FROM pg_proc p WHERE p.proname IN ('render_job_claim', 'render_job_input', 'render_job_finish') ORDER BY p.proname`,
      );
      expect(rows).toEqual(
        ['render_job_claim', 'render_job_finish', 'render_job_input'].map((name) => ({ name, definer: true, config: ['search_path=pg_catalog, public, pg_temp'], pub: false, app: false, worker: true })),
      );
    });

    it('takes one snapshot per edition and audience, and the app role cannot change it', async () => {
      const ed = await edition();
      const input = JSON.stringify({ schema: 'issue-render/1' });
      const sha = createHash('sha256').update(input).digest();
      expect(await sqlstate(app, `INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', $2, $3, '{}')`, [ed, input, sha])).toBe('ok');
      expect(await sqlstate(app, `INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'members', $2, $3, '{}')`, [ed, input, sha])).toBe('23505');
      expect(await sqlstate(app, `INSERT INTO edition_snapshot (edition_id, audience, input, input_sha256, pins) VALUES ($1, 'officers', $2, $3, '{}')`, [ed, input, sha])).toBe(CHECK_VIOLATION);
      expect(await sqlstate(app, `UPDATE edition_snapshot SET input = '{}' WHERE edition_id = $1`, [ed])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM edition_snapshot WHERE edition_id = $1`, [ed])).toBe(NOT_PERMITTED);
    });
  });

  describe('CLAIM', () => {
    // FIX-R5a-1 S-3 (the challenger's P5): a race that a missing row lock loses every run, not one in four. Each round
    // queues 5 jobs and sends 16 claims at once, then lets every lease run out and races 16 again: each job is held
    // by one claim at a time, and taken over once.
    it('claims each job once under 60 rounds of 16 racing claims on 5 jobs, and once more after each lease runs out', async () => {
      for (let got = await claim(); got !== undefined; got = await claim()) await finish(got.job_id, got.claim, null, null, [], 'input');
      const ed = await edition();
      let doubles = 0;
      let claims = 0;
      const race = async (): Promise<Array<{ job_id: string; claim: string; attempts: number }>> =>
        (await Promise.all(Array.from({ length: 16 }, () => claim()))).filter((r): r is { job_id: string; claim: string; attempts: number } => r !== undefined);
      const twice = (held: Array<{ job_id: string }>): number => {
        const per = new Map<string, number>();
        for (const h of held) per.set(h.job_id, (per.get(h.job_id) ?? 0) + 1);
        return [...per.values()].filter((n) => n > 1).length;
      };
      for (let round = 0; round < 60; round++) {
        const jobs = await Promise.all(Array.from({ length: 5 }, () => queue(ed)));
        const first = await race();
        claims += first.length;
        doubles += twice(first);
        expect(first.map((h) => h.job_id).sort(), `round ${round}`).toEqual([...jobs].sort());
        await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = ANY($1)`, [jobs]);
        const again = await race();
        doubles += twice(again);
        expect(again.map((h) => [h.job_id, h.attempts]).sort(), `round ${round} take-over`).toEqual(jobs.map((j) => [j, 2]).sort());
        for (const h of again) await finish(h.job_id, h.claim, null, null, [], 'input');
      }
      expect({ claims, doubles }).toEqual({ claims: 300, doubles: 0 });
    }, 300_000);

    it('gives the input only under the live claim; a lease that ran out is taken over, and the old claim can no longer finish', async () => {
      const job = await queue(await edition());
      const first = await claimJob(job);
      expect((await worker.query(`SELECT input, creation_seconds FROM render_job_input($1, $2)`, [job, first.claim])).rows).toEqual([
        { input: { schema: 'issue-render/1', title: 'Made-up' }, creation_seconds: '4070908800' },
      ]);
      expect(await sqlstate(worker, `SELECT * FROM render_job_input($1, $2)`, [job, randomUUID()])).toBe(NOT_PERMITTED);
      await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [job]);
      expect(await sqlstate(worker, `SELECT * FROM render_job_input($1, $2)`, [job, first.claim])).toBe(NOT_PERMITTED);
      const second = await claimJob(job);
      expect(second.attempts).toBe(2);
      expect(await finish(job, first.claim, PDF, 1)).toBe(false);
      expect(await finish(job, second.claim, PDF, 1)).toBe(true);
      expect(await finish(job, second.claim, PDF, 1)).toBe(false);
    });

    it('refuses a lease outside 1 to 3600 seconds', async () => {
      expect(await sqlstate(worker, `SELECT * FROM render_job_claim(0)`)).toBe('22023');
      expect(await sqlstate(worker, `SELECT * FROM render_job_claim(3601)`)).toBe('22023');
    });

    it('ends retries: a job claimed 6 times without finishing is refused gave_up at the next claim, and never claimed again', async () => {
      const job = await queue(await edition());
      for (let i = 1; i <= 6; i++) {
        const held = await claimJob(job);
        expect(held.attempts).toBe(i);
        await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [job]);
      }
      for (let got = await claim(); got !== undefined; got = await claim()) {
        expect(got.job_id).not.toBe(job);
        await finish(got.job_id, got.claim, null, null, [], 'input');
      }
      expect(await one(owner, `SELECT status, refusal, attempts, claim, finished_at IS NOT NULL AS over FROM render_job WHERE id = $1`, [job])).toEqual({
        status: 'refused',
        refusal: 'gave_up',
        attempts: 6,
        claim: null,
        over: true,
      });
    });
  });

  // FIX-R5a-1 S-8 (A18): a job's issue text is let go once it ends, done, refused or given up; a done one keeps its PDF.
  describe('RETENTION', () => {
    const kept = (job: string) =>
      one<{ input: unknown; image_ids: string[]; images: Buffer[]; pdf: boolean }>(owner, `SELECT input, image_ids, images, pdf IS NOT NULL AS pdf FROM render_payload WHERE job_id = $1`, [job]);
    const withPicture = async (ed: string): Promise<string> => {
      const job = await queue(ed);
      await owner.query(`UPDATE render_payload SET image_ids = ARRAY[$2::uuid], images = ARRAY['\\x89504e47'::bytea] WHERE job_id = $1`, [job, randomUUID()]);
      return job;
    };

    it('clears the input and pictures of a refused job', async () => {
      const job = await withPicture(await edition());
      const held = await claimJob(job);
      expect(await finish(job, held.claim, null, null, [], 'typst')).toBe(true);
      expect(await kept(job)).toEqual({ input: {}, image_ids: [], images: [], pdf: false });
    });

    it('clears the input and pictures of a done job, and keeps its PDF', async () => {
      const job = await withPicture(await edition());
      const held = await claimJob(job);
      expect(await finish(job, held.claim, PDF, 1)).toBe(true);
      expect(await kept(job)).toEqual({ input: {}, image_ids: [], images: [], pdf: true });
    });

    it('clears the input and pictures of a job given up by the claim sweep', async () => {
      const job = await withPicture(await edition());
      for (let i = 1; i <= 6; i++) {
        await claimJob(job);
        await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [job]);
      }
      for (let got = await claim(); got !== undefined; got = await claim()) await finish(got.job_id, got.claim, null, null, [], 'input');
      expect(await one(owner, `SELECT status, refusal FROM render_job WHERE id = $1`, [job])).toEqual({ status: 'refused', refusal: 'gave_up' });
      expect(await kept(job)).toEqual({ input: {}, image_ids: [], images: [], pdf: false });
    });
  });

  describe('FINISH', () => {
    const audits = (job: string): Promise<Record<string, unknown>[]> =>
      owner
        .query<Record<string, unknown>>(`SELECT actor_kind, actor_sub, action, subject_kind, subject_id, note, payload FROM audit_event WHERE action = 'render' AND payload ->> 'job' = $1`, [job])
        .then((r) => r.rows);

    it('stores a done proof with its pages, size and sha256, adds the warnings, and writes ONE audit row with no text', async () => {
      const ed = await edition();
      const job = await queue(ed, 'public', [{ code: 'pending', count: 1 }]);
      const held = await claimJob(job);
      expect(await finish(job, held.claim, PDF, 3, [{ code: 'long-word', count: 2 }])).toBe(true);
      const sha = createHash('sha256').update(PDF).digest();
      expect(await one(owner, `SELECT status, pages, size_bytes, sha256, refusal, claim FROM render_job WHERE id = $1`, [job])).toEqual({
        status: 'done',
        pages: 3,
        size_bytes: PDF.length,
        sha256: sha,
        refusal: null,
        claim: null,
      });
      expect(await one(app, `SELECT warnings, pdf FROM render_payload WHERE job_id = $1`, [job])).toEqual({
        warnings: [
          { code: 'pending', count: 1 },
          { code: 'long-word', count: 2 },
        ],
        pdf: PDF,
      });
      expect(await audits(job)).toEqual([
        {
          actor_kind: 'system',
          actor_sub: null,
          action: 'render',
          subject_kind: 'edition',
          subject_id: ed,
          note: null,
          payload: { job, kind: 'proof', audience: 'public', pages: 3, size_bytes: PDF.length, sha256: sha.toString('hex'), refusal: null },
        },
      ]);
    });

    it('stores a refusal by its code, with its audit row', async () => {
      const ed = await edition();
      const job = await queue(ed);
      const held = await claimJob(job);
      expect(await finish(job, held.claim, null, null, [], 'timeout')).toBe(true);
      expect(await one(owner, `SELECT status, refusal, pages, sha256 FROM render_job WHERE id = $1`, [job])).toEqual({ status: 'refused', refusal: 'timeout', pages: null, sha256: null });
      expect((await audits(job)).map((row) => row['payload'])).toEqual([{ job, kind: 'proof', audience: 'members', pages: null, size_bytes: null, sha256: null, refusal: 'timeout' }]);
    });

    it.each([
      ['a PDF and a refusal', PDF, 2, 'typst'],
      ['neither', null, null, null],
      ['a PDF with no pages', PDF, null, null],
      ['a refusal with pages', null, 2, 'typst'],
    ])('refuses to finish with %s (22023)', async (_why, pdf, pages, refusal) => {
      const job = await queue(await edition());
      const held = await claimJob(job);
      expect(await sqlstate(worker, `SELECT render_job_finish($1, $2, $3, $4, '[]', $5)`, [job, held.claim, pdf, pages, refusal])).toBe('22023');
      expect(await sqlstate(worker, `SELECT render_job_finish($1, $2, NULL, NULL, '[]', 'not-a-code')`, [job, held.claim])).toBe(CHECK_VIOLATION);
    });

    it('refuses the render when its audit row cannot be written: nothing is stored, the job stays queued', async () => {
      const ed = await edition();
      const job = await queue(ed);
      const held = await claimJob(job);
      // The owner refuses every render audit row (NOT VALID: earlier rows stay).
      await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT r5a_refuse_render CHECK (action <> 'render') NOT VALID`);
      try {
        expect(await sqlstate(worker, `SELECT render_job_finish($1, $2, $3, 1, '[]', NULL)`, [job, held.claim, PDF])).toBe(CHECK_VIOLATION);
      } finally {
        await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT r5a_refuse_render`);
      }
      expect(await one(owner, `SELECT status, sha256, claim IS NOT NULL AS held FROM render_job WHERE id = $1`, [job])).toEqual({ status: 'queued', sha256: null, held: true });
      expect(await one(app, `SELECT pdf FROM render_payload WHERE job_id = $1`, [job])).toEqual({ pdf: null });
      expect(await audits(job)).toEqual([]);
    });

    it('keeps the bytes of the newest 3 proofs per edition and audience only', async () => {
      const ed = await edition();
      const jobs: string[] = [];
      for (let i = 0; i < 4; i++) {
        const job = await queue(ed);
        const held = await claimJob(job);
        expect(await finish(job, held.claim, Buffer.from(`%PDF-1.7 proof ${i}`), 1)).toBe(true);
        jobs.push(job);
      }
      const other = await queue(ed, 'public');
      const held = await claimJob(other);
      expect(await finish(other, held.claim, PDF, 1)).toBe(true);
      const { rows } = await owner.query<{ job_id: string; kept: boolean; input: unknown }>(`SELECT job_id, pdf IS NOT NULL AS kept, input FROM render_payload WHERE job_id = ANY($1)`, [[...jobs, other]]);
      const kept = Object.fromEntries(rows.map((r) => [r.job_id, r.kept]));
      expect(jobs.map((j) => kept[j])).toEqual([false, true, true, true]);
      expect(kept[other]).toBe(true);
      expect(rows.find((r) => r.job_id === jobs[0])?.input).toEqual({});
      expect(await one(owner, `SELECT status FROM render_job WHERE id = $1`, [jobs[0]])).toEqual({ status: 'done' });
    });
  });
});
