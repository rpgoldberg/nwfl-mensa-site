// 0052: signup_check, the questions put to the membership check. As written (the F3 note, the lock timeout first, no
// key, rule, domain or definer function); applied on the head, LISTED (RLS forced, 0037's policy), its columns; what the
// app role may change; the CHECKs, with no value in an error; one open question a sign-up; the erasures (0036) empty it,
// for the app role and the owner; no statistics of what was typed. Every value is made up. The API's side is
// test/membership/check-id.test.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, sqlstate, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0052_signup_check.sql';
const NOT_PERMITTED = '42501';
const CHECK_VIOLATION = '23514';
const DIGEST = 'ab'.repeat(32);

/** The table 0052 adds, under RLS (rls-0037's LISTED rule), with the reason. */
export const LISTED_0052: Record<string, string> = { signup_check: 'a digest of typed details and a reported local group' };

describe('0052 as written', () => {
  const sql = (): string => readFileSync(path.join(API, 'migrations', FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note, waits 5 s at most for a lock, and adds no key, rule, domain or definer function', () => {
    for (const said of [/F3/, /LISTED/, /no foreign key/i, /trigger/i, /domain/i, /default/i]) expect(sql()).toMatch(said);
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(executable()).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)|SECURITY\s+DEFINER/i);
    expect(executable().match(/CREATE (OR REPLACE )?FUNCTION/g)).toHaveLength(1);
  });
});

describe.skipIf(!live)('schema after 0052', () => {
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
  /** An approved sign-up with an answered question and an open one. */
  const asked = async (): Promise<{ id: string; sub: string }> => {
    n += 1;
    const sub = `sub-0052-${n}`;
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number, decision, decided_at, decided_by_sub)
       VALUES ($1, 'Pat Sample', 'pat@example.org', 'Pat', 'Sample', $2, 'approved', now(), 'officer-1') RETURNING id`,
      [sub, String(8_654_000 + n)],
    );
    await app.query(`INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', 'officer-1', now(), current_date)`, [sub]);
    const id = rows[0]?.id as string;
    await app.query(`INSERT INTO signup_check (request_id, answered_at, outcome, first_name_matched, local_group) VALUES ($1, now(), 'verified_local', true, 'Synthetic Bay Mensa')`, [id]);
    await app.query(`INSERT INTO signup_check (request_id, asked_at, digest) VALUES ($1, now(), $2)`, [id, DIGEST]);
    return { id, sub };
  };
  /** How many of the sign-up's questions still hold something said of the person. */
  const held = async (id: string) =>
    (await app.query(`SELECT 1 FROM signup_check WHERE request_id = $1 AND num_nonnulls(digest, first_name_matched, local_group, conflicting_request_id) > 0`, [id])).rowCount;

  beforeAll(async () => {
    db = await freshDatabase('nwfl_check0052');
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

  it("is LISTED: row-level security on and forced, with 0037's one policy; no foreign key; exactly its columns; no statistics of what was typed", async () => {
    const [table] = Object.keys(LISTED_0052);
    const { rows } = await owner.query(
      `SELECT c.relrowsecurity AS on, c.relforcerowsecurity AS forced, p.polname, p.polcmd, pg_get_expr(p.polqual, p.polrelid) AS q, pg_get_expr(p.polwithcheck, p.polrelid) AS w,
         (SELECT count(*)::int FROM pg_constraint k WHERE k.contype = 'f' AND c.oid IN (k.conrelid, k.confrelid)) AS keys
       FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid WHERE c.oid = $1::regclass`,
      [table],
    );
    expect(rows).toEqual([{ on: true, forced: true, polname: 'lgn4_grants_only', polcmd: '*', q: 'true', w: 'true', keys: 0 }]);
    const columns = await owner.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`, [table]);
    expect(columns.rows.map((r) => r.column_name)).toEqual(['id', 'request_id', 'given_at', 'asked_at', 'digest', 'answered_at', 'outcome', 'first_name_matched', 'local_group', 'conflicting_request_id']);
    const none = await owner.query<{ attname: string }>(`SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attstattarget = 0 ORDER BY attname`, [table]);
    expect(none.rows.map((r) => r.attname)).toEqual(['digest', 'local_group']);
  });

  it('the app role puts a question and keeps its answer; it never moves or deletes one; the worker has none of it', async () => {
    const { id } = await asked();
    for (const column of ['id = gen_random_uuid()', 'request_id = gen_random_uuid()', 'asked_at = now()', 'given_at = now()']) {
      expect(await sqlstate(app, `UPDATE signup_check SET ${column} WHERE request_id = $1`, [id]), column).toBe(NOT_PERMITTED);
    }
    expect(await sqlstate(app, `DELETE FROM signup_check WHERE request_id = $1`, [id])).toBe(NOT_PERMITTED);
    expect(await sqlstate(worker, `SELECT 1 FROM signup_check`)).toBe(NOT_PERMITTED);
    expect(await sqlstate(app, `UPDATE signup_check SET digest = NULL, answered_at = now(), outcome = 'not_found' WHERE request_id = $1 AND digest IS NOT NULL`, [id])).toBe('ok');
  });

  it('a sign-up has one open question at most, and the refusal holds no value', async () => {
    const { id } = await asked();
    const error = await app.query(`INSERT INTO signup_check (request_id, digest) VALUES ($1, $2)`, [id, 'cd'.repeat(32)]).then(() => undefined, (e: unknown) => e as pg.DatabaseError);
    expect([error?.code, error?.detail]).toEqual(['23505', undefined]);
  });

  it.each([
    ['an unknown outcome', `NULL, now(), 'unchecked', NULL, NULL, NULL`],
    ['an outcome without its time', `NULL, NULL, 'not_found', NULL, NULL, NULL`],
    ['a time without an outcome', `NULL, now(), NULL, NULL, NULL, NULL`],
    ['a digest beside an answer', `'${DIGEST}', now(), 'not_found', NULL, NULL, NULL`],
    ['a digest of another form', `'Sample', NULL, NULL, NULL, NULL, NULL`],
    ['a group beside an answer that confirmed no one', `NULL, now(), 'not_found', NULL, 'Synthetic Bay Mensa', NULL`],
    ['a group beside no answer', `NULL, NULL, NULL, NULL, 'Synthetic Bay Mensa', NULL`],
    ['an earlier claim beside another answer', `NULL, now(), 'not_found', NULL, NULL, gen_random_uuid()`],
    ['an earlier claim beside no answer', `NULL, NULL, NULL, NULL, NULL, gen_random_uuid()`],
    ['a control character in the group', `NULL, now(), 'verified_local', NULL, E'Bay\\tMensa', NULL`],
  ])('refuses %s, with no value in the error', async (_what, values) => {
    const error = await app.query(`INSERT INTO signup_check (request_id, digest, answered_at, outcome, first_name_matched, local_group, conflicting_request_id) VALUES (gen_random_uuid(), ${values})`).then(
      () => undefined,
      (e: unknown) => e as pg.DatabaseError,
    );
    expect(error?.code).toBe(CHECK_VIOLATION);
    expect(error?.detail).toBeUndefined();
  });

  it('is emptied by the erasure of the record and by the removal of the account, whoever writes it, and by nothing else', async () => {
    const kept = await asked();
    const erased = await asked();
    expect(await held(erased.id)).toBe(2);
    await app.query(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [erased.id, ['nwfl-admin']]);
    expect(await held(erased.id)).toBe(0);
    for (const client of [app, owner]) {
      const removed = await asked();
      await client.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [removed.sub]);
      expect(await held(removed.id)).toBe(0);
    }
    await app.query(`UPDATE signup_request SET first_name = 'Other' WHERE id = $1`, [kept.id]);
    expect(await held(kept.id)).toBe(2);
  });
});
