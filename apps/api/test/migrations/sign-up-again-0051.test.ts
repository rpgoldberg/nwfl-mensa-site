// 0051: a sign-up closed for the next one of its person. As written (the F3 note, the lock timeout first, no key, rule,
// domain or definer function); who may be closed so, and by which actor alone; "was approved" counts a sign-up that is not
// closed, so the next one keeps its details when it is not approved, and loses them when a member's account ends; the
// release told to the checker once; the functions keep their owner and rights; applied twice, it changes nothing.
// Every value is made up. The API's side is test/membership/sign-up-again.test.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, dropDatabase, freshDatabase, live, migrate, treeBelow, urlFor } from '../helpers/pg.js';
import { numberFor } from '../helpers/standing.js';
import { undoFrom } from '../helpers/undo.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0051_sign_up_again.sql';
const AGAIN = 'system:sign-up-again';
const NOT_NOW = '55000';
const CHECK_VIOLATION = '23514';

describe('0051 as written', () => {
  const sql = (): string => readFileSync(path.join(API, 'migrations', FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note, waits 5 s at most for a lock, and adds no key, rule, domain or definer function', () => {
    for (const said of [/F3/, /LISTED/, /no foreign key/i, /trigger/i, /domain/i, /default/i]) expect(sql()).toMatch(said);
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(executable()).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)|SECURITY\s+DEFINER/i);
    expect(executable().match(/CREATE OR REPLACE FUNCTION (\w+)/g)).toHaveLength(4);
  });

  it('says of each function what the one in force said, but for the lines it names', () => {
    const body = (text: string, name: string): string[] => (new RegExp(`FUNCTION ${name}\\(.*?\\n\\$fn\\$;`, 's').exec(text)?.[0] ?? '').split('\n');
    const from = (file: string): string => readFileSync(path.join(API, 'migrations', file), 'utf8');
    for (const [file, name, changed] of [
      ['0036_profile_erase.sql', 'signup_request_decision_final', 1],
      ['0036_profile_erase.sql', 'signup_request_report_final', 1],
      ['0036_profile_erase.sql', 'signup_request_erase_profile', 1],
      ['0027_signup_vetting.sql', 'signup_request_release_claim', 1],
    ] as const) {
      const [before, after] = [body(from(file), name), body(sql(), name)];
      expect(before.length, name).toBeGreaterThan(5);
      // Every line of the one in force is there, but for the one that says which approval, or which reopening, counts.
      expect(before.filter((line) => !after.includes(line)), name).toHaveLength(changed);
    }
  });
});

describe.skipIf(!live)('schema after 0051', () => {
  let db: string;
  let app: pg.Client;
  let owner: pg.Client;
  let n = 0;
  const failure = (call: Promise<unknown>): Promise<string> => call.then(() => 'ok', (e: unknown) => String((e as pg.DatabaseError).code));
  const claim = async (sub = `sub-0051-${(n += 1)}`): Promise<{ id: string; sub: string }> => {
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Pat Sample', 'pat@example.org', 'Pat', 'Sample', $2) RETURNING id`,
      [sub, numberFor(sub)],
    );
    await app.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup') ON CONFLICT (sub) DO UPDATE SET status = 'pending', removed_at = NULL, verified_on = NULL, approved_by_sub = NULL, approved_at = NULL`, [sub]);
    return { id: rows[0]?.id as string, sub };
  };
  const decide = (id: string, decision: 'approved' | 'rejected') => app.query(`UPDATE signup_request SET decision = $2, decided_at = now(), decided_by_sub = 'officer-1' WHERE id = $1`, [id, decision]);
  const end = (sub: string) => app.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [sub]);
  const member = async (sub?: string) => {
    const who = await claim(sub);
    await decide(who.id, 'approved');
    await app.query(`UPDATE member_account SET status = 'member', approved_by_sub = 'officer-1', approved_at = now(), verified_on = current_date WHERE sub = $1`, [who.sub]);
    return who;
  };
  const erase = (id: string) => app.query(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [id, ['nwfl-admin']]);
  const close = (id: string, by = AGAIN) => failure(app.query(`UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE id = $1`, [id, by]));
  const typed = async (id: string) => (await app.query<{ first_name: string | null; membership_number: string | null }>(`SELECT first_name, membership_number FROM signup_request WHERE id = $1`, [id])).rows[0];

  beforeAll(async () => {
    db = await freshDatabase('nwfl_again0051');
    const run = await migrate(db);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = new pg.Client({ connectionString: urlFor(APP, APP_PW, db) });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
    for (const client of [app, owner]) await client.connect();
  }, 120_000);
  afterAll(async () => {
    for (const client of [app, owner]) await client?.end();
    if (db !== undefined) await dropDatabase(db);
  });

  it('closes an approved sign-up only once its account is removed, a rejected one only once erased, and by this actor alone', async () => {
    const waiting = await claim();
    expect(await close(waiting.id)).toBe(NOT_NOW);
    const stands = await member();
    expect(await close(stands.id)).toBe(NOT_NOW);
    await end(stands.sub);
    for (const by of ['officer-1', 'system:signup-retry', stands.sub]) expect(await close(stands.id, by), by).toBe(CHECK_VIOLATION);
    expect(await close(stands.id)).toBe('ok');
    // Closed for good.
    expect(await close(stands.id)).toBe(NOT_NOW);
    const refused = await claim();
    await decide(refused.id, 'rejected');
    await end(refused.sub);
    expect(await close(refused.id)).toBe(NOT_NOW);
    await erase(refused.id);
    expect(await close(refused.id)).toBe('ok');
  });

  it('one open sign-up a person, as before: the next one only after the earlier is closed', async () => {
    const who = await member();
    await end(who.sub);
    expect(await failure(claim(who.sub))).toBe('23505');
    await close(who.id);
    const next = await claim(who.sub);
    expect(await failure(claim(who.sub))).toBe('23505');
    // As an API from before 0051 writes it.
    expect((await app.query(`INSERT INTO signup_request (sub, display_name, email, last_name) VALUES ($1, 'P', 'p@example.org', 'S') ON CONFLICT (sub) WHERE reopened_at IS NULL DO NOTHING RETURNING id`, [who.sub])).rows).toEqual([]);
    expect(await typed(next.id)).toEqual({ first_name: 'Pat', membership_number: numberFor(who.sub) });
  });

  it('not approved, the next one keeps what was typed; approved and ended, it loses it, and an earlier one that was not approved with it', async () => {
    const who = await member();
    await end(who.sub);
    await close(who.id);
    const refused = await claim(who.sub);
    await decide(refused.id, 'rejected');
    await end(who.sub);
    expect(await typed(refused.id)).toEqual({ first_name: 'Pat', membership_number: numberFor(who.sub) });
    expect(await close(refused.id, 'officer-1')).toBe('ok');
    const again = await member(who.sub);
    await end(who.sub);
    for (const { id } of [who, refused, again]) expect(await typed(id)).toEqual({ first_name: null, membership_number: null });
  });

  it('a check answer still lands on nothing of an ended account', async () => {
    const who = await member();
    await end(who.sub);
    await close(who.id);
    await claim(who.sub);
    expect(await failure(app.query(`UPDATE signup_request SET first_name_matched = true, local_group = 'X' WHERE id = $1`, [who.id]))).toBe(NOT_NOW);
    expect(await failure(app.query(`UPDATE signup_request SET first_name = 'Pat', last_name = 'Back' WHERE id = $1`, [who.id]))).toBe(NOT_NOW);
  });

  it('the checker is told of the release once, at the end of the account; of a rejection and its reopening as before', async () => {
    const kinds = async (id: string) => (await app.query<{ kind: string }>(`SELECT kind FROM signup_claim_release WHERE request_id = $1 ORDER BY seq`, [id])).rows.map((r) => r.kind);
    const who = await member();
    await end(who.sub);
    await close(who.id);
    expect(await kinds(who.id)).toEqual(['account_deleted']);
    const refused = await claim();
    await decide(refused.id, 'rejected');
    await close(refused.id, 'officer-1');
    expect(await kinds(refused.id)).toEqual(['rejected', 'reopened']);
  });

  it('a removed account that opens again has its officer tools held, by the database itself; a lift needs the Admin, for another', async () => {
    const hold = async (sub: string) => (await app.query<{ lifted: boolean }>(`SELECT lifted_at IS NOT NULL AS lifted FROM officer_tools_hold WHERE sub = $1`, [sub])).rows;
    const lift = (sub: string, by = 'admin-1') => failure(app.query(`UPDATE officer_tools_hold SET lifted_at = now(), lifted_by_sub = $2 WHERE sub = $1`, [sub, by]));
    const audited = async (sub: string, by: string, groups: string[]) => {
      await app.query('BEGIN');
      await app.query(`INSERT INTO audit_event (actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id) VALUES ('user', $2, $3, 'give_officer_tools_back', 'member_account', $1)`, [sub, by, groups]);
      const said = await lift(sub, by);
      await app.query(said === 'ok' ? 'COMMIT' : 'ROLLBACK');
      return said;
    };
    const who = await member();
    expect(await hold(who.sub)).toEqual([]);
    await end(who.sub);
    await close(who.id);
    await claim(who.sub);
    expect(await hold(who.sub)).toEqual([{ lifted: false }]);
    expect(await lift(who.sub)).toBe(NOT_NOW);
    expect(await audited(who.sub, 'officer-1', ['nwfl-officers'])).toBe(NOT_NOW);
    expect(await audited(who.sub, who.sub, ['nwfl-admin'])).toBe(NOT_NOW);
    expect(await audited(who.sub, 'admin-1', ['nwfl-admin'])).toBe('ok');
    expect(await hold(who.sub)).toEqual([{ lifted: true }]);
    // The next return holds them again.
    await end(who.sub);
    await app.query(`UPDATE member_account SET status = 'pending', removed_at = NULL WHERE sub = $1`, [who.sub]);
    expect(await hold(who.sub)).toEqual([{ lifted: false }]);
    for (const client of [app, owner]) expect(await failure(client.query(`DELETE FROM officer_tools_hold WHERE sub = $1`, [who.sub]))).toBe(client === app ? '42501' : NOT_NOW);
    expect(await failure(app.query(`UPDATE officer_tools_hold SET sub = 'somebody-else' WHERE sub = $1`, [who.sub]))).toBe('42501');
  });

  it('the four functions keep their owner and rights, and it applies over itself', async () => {
    const functions = async (client: pg.Client) =>
      (await client.query<{ prosecdef: boolean }>(`SELECT p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl FROM pg_proc p WHERE p.proname IN ('signup_request_decision_final', 'signup_request_report_final', 'signup_request_erase_profile', 'signup_request_release_claim') ORDER BY 1`)).rows;
    const after = await functions(owner);
    expect(after.map((f) => f.prosecdef)).toEqual([false, false, false, false]);
    const name = await freshDatabase('nwfl_again0051_before');
    try {
      expect((await migrate(name, await treeBelow(`${name}-tree`, 51))).code).toBe(0);
      const before = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, name) });
      await before.connect();
      expect(await functions(before)).toEqual(after);
      await before.end();
    } finally {
      await dropDatabase(name);
    }
    await undoFrom(owner, 51);
    expect((await migrate(db)).code).toBe(0);
    expect(await functions(owner)).toEqual(after);
  }, 120_000);
});
