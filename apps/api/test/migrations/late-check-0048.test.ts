// 0048: signup_late_check, the membership check's answer for a sign-up approved by hand before it came. As
// written (the F3 note, the lock timeout first, no key, rule or domain); applied on the head, LISTED (RLS forced, 0037's
// policy), its columns; the app role keeps an answer and marks it seen, and never changes or deletes one; the CHECKs;
// the erasures (0036) take it, for the app role and the owner; nothing of it in pg_stats. Every value is made up. The
// API's side is test/membership/late-check.test.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, sqlstate, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0048_late_check.sql';
const NOT_PERMITTED = '42501';
const CHECK_VIOLATION = '23514';

/** The table 0048 adds, under RLS (rls-0037's LISTED rule), with the reason. */
export const LISTED_0048: Record<string, string> = { signup_late_check: "a reported local group and an approver's sub" };

describe('0048 as written', () => {
  const sql = (): string => readFileSync(path.join(API, 'migrations', FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note, waits 5 s at most for a lock, and adds no key, rule or domain', () => {
    for (const said of [/F3/, /LISTED/, /no foreign key/i, /trigger/i, /domain/i, /default/i]) expect(sql()).toMatch(said);
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(executable()).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)/i);
  });
});

describe.skipIf(!live)('schema after 0048', () => {
  let db: string;
  let app: pg.Client;
  let owner: pg.Client;
  let worker: pg.Client;
  let n = 0;

  const connect = async (user: string, password: string): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: urlFor(user, password, db) });
    await client.connect();
    return client;
  };
  /** An approved sign-up the check never answered, with a late answer on file. */
  const late = async (): Promise<{ id: string; sub: string }> => {
    n += 1;
    const sub = `sub-0048-${n}`;
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number, decision, decided_at, decided_by_sub)
       VALUES ($1, 'Pat Sample', 'pat@example.org', 'Pat', 'Sample', $2, 'approved', now(), 'officer-1') RETURNING id`,
      [sub, String(7_654_000 + n)],
    );
    await app.query(`INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', 'officer-1', now(), current_date)`, [sub]);
    const id = rows[0]?.id as string;
    await app.query(`INSERT INTO signup_late_check (request_id, outcome, reported_on, local_group) VALUES ($1, 'verified_local', current_date, 'Synthetic Bay Mensa')`, [id]);
    return { id, sub };
  };
  const held = async (id: string) => (await app.query(`SELECT 1 FROM signup_late_check WHERE request_id = $1`, [id])).rowCount;

  beforeAll(async () => {
    db = await freshDatabase('nwfl_late0048');
    const run = await migrate(db);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = await connect(APP, APP_PW);
    owner = await connect(MIGRATOR, MIGRATOR_PW);
    worker = await connect(WORKER, WORKER_PW);
  }, 120_000);
  afterAll(async () => {
    for (const client of [app, owner, worker]) await client?.end();
    if (db !== undefined) await dropDatabase(db);
  });

  it("is LISTED: row-level security on and forced, with 0037's one policy; no foreign key; exactly its columns", async () => {
    const [table] = Object.keys(LISTED_0048);
    const { rows } = await owner.query(
      `SELECT c.relrowsecurity AS on, c.relforcerowsecurity AS forced, p.polname, p.polcmd, pg_get_expr(p.polqual, p.polrelid) AS q, pg_get_expr(p.polwithcheck, p.polrelid) AS w,
         (SELECT count(*)::int FROM pg_constraint k WHERE k.contype = 'f' AND c.oid IN (k.conrelid, k.confrelid)) AS keys
       FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid WHERE c.oid = $1::regclass`,
      [table],
    );
    expect(rows).toEqual([{ on: true, forced: true, polname: 'lgn4_grants_only', polcmd: '*', q: 'true', w: 'true', keys: 0 }]);
    const columns = await owner.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`, [table]);
    expect(columns.rows.map((r) => r.column_name)).toEqual(['request_id', 'outcome', 'reported_on', 'reported_at', 'first_name_matched', 'local_group', 'conflicting_request_id', 'seen_at', 'seen_by_sub']);
  });

  it('the app role keeps an answer and marks it seen; it never changes or deletes one; the worker has none of it', async () => {
    const { id } = await late();
    expect(await sqlstate(app, `UPDATE signup_late_check SET outcome = 'not_found' WHERE request_id = $1`, [id])).toBe(NOT_PERMITTED);
    expect(await sqlstate(app, `DELETE FROM signup_late_check WHERE request_id = $1`, [id])).toBe(NOT_PERMITTED);
    expect(await sqlstate(worker, `SELECT 1 FROM signup_late_check`)).toBe(NOT_PERMITTED);
    expect(await sqlstate(app, `UPDATE signup_late_check SET seen_at = now() WHERE request_id = $1`, [id])).toBe(CHECK_VIOLATION);
    expect(await sqlstate(app, `UPDATE signup_late_check SET seen_at = now(), seen_by_sub = 'officer-1' WHERE request_id = $1`, [id])).toBe('ok');
  });

  it.each([
    ['an unknown outcome', `'unchecked', NULL, NULL, NULL`],
    ['a group beside an answer that confirmed no one', `'not_found', NULL, 'Synthetic Bay Mensa', NULL`],
    ['an earlier claim beside another answer', `'not_found', NULL, NULL, gen_random_uuid()`],
    ['a control character in the group', `'verified_local', NULL, E'Bay\\tMensa', NULL`],
  ])('refuses %s, with no value in the error', async (_what, values) => {
    const error = await app.query(`INSERT INTO signup_late_check (request_id, outcome, first_name_matched, local_group, conflicting_request_id, reported_on) VALUES (gen_random_uuid(), ${values}, current_date)`).then(
      () => undefined,
      (e: unknown) => e as pg.DatabaseError,
    );
    expect(error?.code).toBe(CHECK_VIOLATION);
    expect(error?.detail).toBeUndefined();
  });

  it('goes with the erasure of the record and with the removal of the account, whoever writes it, and with nothing else', async () => {
    const kept = await late();
    const erased = await late();
    await app.query(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [erased.id, ['nwfl-admin']]);
    expect(await held(erased.id)).toBe(0);
    for (const client of [app, owner]) {
      const removed = await late();
      await client.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [removed.sub]);
      expect(await held(removed.id)).toBe(0);
    }
    await app.query(`UPDATE signup_request SET first_name = 'Other' WHERE id = $1`, [kept.id]);
    expect(await held(kept.id)).toBe(1);
  });
});
