// 0047 (NAME-HISTORY): member_name_history, the names a member's profile held before, and
// signup_request.names_confirmed, whether the check confirmed the names the row holds now. In order:
//   AS WRITTEN  the F3 note in its header, the lock timeout first, no key, rule, domain or cascade.
//   APPLY       fresh and on top of 0046, recorded once; the one table, LISTED (RLS forced, 0037's policy), its columns;
//               which names already on file count as confirmed.
//   WRITTEN     by the change itself, whoever makes it (an API from before 0047 too), in its transaction; nothing for the
//               same names or for a change that does not happen; whether the name was the confirmed one, and which one is
//               after a fresh check, a held one, and a change back.
//   GRANTS      the app role reads it and nothing else; the worker has none of it; no one calls the functions.
//   ERASED      with the record, with the removal of the account, and by nothing else; it never reaches pg_stats.
//   LOG         a refused row's names reach neither the error nor the database's log (csvlog, as the cluster's).
// Every subject and value here is made up.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, asSuper, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate, treeBelow, url, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NUMBER = 47;
const FILE = `00${NUMBER}_name_history.sql`;
const NOT_PERMITTED = '42501';
const CHECK_VIOLATION = '23514';
const ADMIN = ['nwfl-members', 'nwfl-admin'];

/** The table 0047 adds, under RLS (rls-0037's LISTED rule), with the reason. */
export const LISTED_0047: Record<string, string> = { member_name_history: "a member's sub and the names they typed" };

describe('0047 as written', () => {
  const sql = (): string => readFileSync(path.join(API, 'migrations', FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note in its header: row security, key actions, triggers, domain CHECKs and defaults', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    for (const said of [/F3/, /LISTED/, /no foreign key/i, /trigger/i, /domain/i, /default/i]) expect(header).toMatch(said);
  });

  it('waits 5 s at most for a lock, as its first statement, and adds no key, rule or domain', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(executable()).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)/i);
  });
});

describe.skipIf(!live)('schema after NAME-HISTORY (0047)', () => {
  let fresh: string;
  let upgraded: string;
  let app: pg.Client;
  let owner: pg.Client;
  let worker: pg.Client;
  let n = 0;
  const early: Record<string, string> = {};

  const connect = async (user: string, password: string, db: string): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: urlFor(user, password, db) });
    await client.connect();
    return client;
  };
  const one = async <T>(text: string, values: unknown[] = [], client = app): Promise<T> => (await client.query(text, values)).rows[0] as T;

  let numbers = 1_234_000;
  /** An approved member, as the API writes one, with the check's answer (null: approved by hand, never checked). */
  const member = async (sub: string, check: { matched: boolean | null; outcome?: string } | null = { matched: true }, client = app): Promise<string> => {
    const { id } = await one<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Pat Sample', 'pat@example.org', 'Ann', 'Checked', $2) RETURNING id`,
      [sub, String((numbers += 1))],
      client,
    );
    await client.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`, [sub]);
    if (check !== null) await client.query(`UPDATE signup_request SET verification = $2, verified_on = current_date, first_name_matched = $3 WHERE id = $1`, [id, check.outcome ?? 'verified_local', check.matched]);
    await client.query(`UPDATE signup_request SET decision = 'approved', decided_at = now(), decided_by_sub = 'officer-1' WHERE id = $1`, [id]);
    await client.query(`UPDATE member_account SET status = 'member', approved_by_sub = 'officer-1', approved_at = now(), verified_on = current_date WHERE sub = $1`, [sub]);
    return id;
  };
  const next = (): string => `sub-0047-${(n += 1)}`;
  const rename = (id: string, first: string, last: string, client = app) => client.query(`UPDATE signup_request SET first_name = $2, last_name = $3 WHERE id = $1`, [id, first, last]);
  const history = async (sub: string) =>
    (await app.query<{ first_name: string | null; last_name: string | null; confirmed: boolean; changed_by: string; dated: boolean }>(`SELECT first_name, last_name, confirmed, changed_by, changed_at = date_trunc('microseconds', changed_at) AS dated FROM member_name_history WHERE sub = $1 ORDER BY id DESC`, [sub])).rows;
  const row = (first: string | null, last: string, confirmed: boolean) => ({ first_name: first, last_name: last, confirmed, changed_by: 'member', dated: true });
  const confirmed = async (id: string) => (await one<{ c: boolean }>(`SELECT names_confirmed AS c FROM signup_request WHERE id = $1`, [id])).c;

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_names0047_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_names0047_up');
    const before = await migrate(upgraded, await treeBelow(`${upgraded}-before`, NUMBER));
    if (before.code !== 0) throw new Error(`migrate to before failed: ${before.stderr}`);
    const old = await connect(APP, APP_PW, upgraded);
    // The app role cannot set an audit row's time: a stand-in for rows written days ago.
    const target = new URL(url as string);
    target.pathname = `/${upgraded}`;
    const root = new pg.Client({ connectionString: target.toString() });
    await root.connect();
    const audit = (id: string, action: string, toState: string | null, at: string) =>
      root.query(`INSERT INTO audit_event (at, actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id, to_state) VALUES (now() + $4::interval, 'user', 'made-up', '{}', $1, 'signup_request', $2, $3)`, [action, id, toState, at]);
    try {
      early['checked'] = await member('early-checked', { matched: true }, old);
      await audit(early['checked'], 'verification_report', 'verified_local', '-2 days');
      // Changed by the member after the check, before 0047: the names on file are not the ones it confirmed.
      early['changed'] = await member('early-changed', { matched: true }, old);
      await audit(early['changed'], 'verification_report', 'verified_local', '-2 days');
      await audit(early['changed'], 'profile_update', null, '-1 day');
      // Changed, then a fresh check confirmed the new names.
      early['rechecked'] = await member('early-rechecked', { matched: true }, old);
      await audit(early['rechecked'], 'profile_update', null, '-3 days');
      await audit(early['rechecked'], 'recheck_report', 'verified_local', '-1 day');
      // A fresh check asked for with other names: it did not confirm them.
      early['refused'] = await member('early-refused', { matched: true }, old);
      await old.query(`UPDATE signup_request SET recheck_outcome = 'not_found' WHERE id = $1`, [early['refused']]);
      early['mismatch'] = await member('early-mismatch', { matched: false }, old);
      early['unchecked'] = await member('early-unchecked', null, old);
    } finally {
      await old.end();
      await root.end();
    }
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate to head failed: ${up.stderr}`);
    app = await connect(APP, APP_PW, upgraded);
    owner = await connect(MIGRATOR, MIGRATOR_PW, upgraded);
    worker = await connect(WORKER, WORKER_PW, upgraded);
  }, 120_000);

  afterAll(async () => {
    for (const client of [app, owner, worker]) await client?.end();
    for (const db of [fresh, upgraded]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  describe('APPLY', () => {
    it('applies fresh and on top of the migration before it, recorded once', async () => {
      for (const db of [fresh, upgraded]) {
        const client = await connect(MIGRATOR, MIGRATOR_PW, db);
        expect((await client.query(`SELECT filename FROM schema_migrations WHERE filename = $1`, [FILE])).rowCount).toBe(1);
        await client.end();
      }
    });

    it("adds the one table, LISTED: row-level security on and forced, with 0037's one policy; exactly its columns", async () => {
      const table = Object.keys(LISTED_0047)[0];
      expect(await one(`SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid = $1::regclass`, [table])).toEqual({ on: true, forced: true });
      expect((await app.query(`SELECT polname, polcmd, polpermissive, polroles::text AS roles, pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS c FROM pg_policy WHERE polrelid = $1::regclass`, [table])).rows).toEqual([
        { polname: 'lgn4_grants_only', polcmd: '*', polpermissive: true, roles: '{0}', q: 'true', c: 'true' },
      ]);
      const { rows } = await owner.query<{ column_name: string }>(`SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position`, [table]);
      expect(rows.map((r) => r.column_name)).toEqual(['id', 'sub', 'first_name', 'last_name', 'confirmed', 'changed_at', 'changed_by']);
      expect((await owner.query(`SELECT 1 FROM pg_constraint WHERE contype = 'f' AND $1::regclass IN (conrelid, confrelid)`, [table])).rowCount).toBe(0);
    });

    it('counts names already on file as confirmed only when the check confirmed those very names', async () => {
      const found: Record<string, boolean> = {};
      for (const [name, id] of Object.entries(early)) found[name] = await confirmed(id);
      expect(found).toEqual({ checked: true, changed: false, rechecked: true, refused: false, mismatch: false, unchecked: false });
    });
  });

  describe('WRITTEN by the change itself', () => {
    it('keeps the old names, newest first, and says which the check had confirmed', async () => {
      const sub = next();
      const id = await member(sub);
      expect(await confirmed(id)).toBe(true);
      await rename(id, 'Zed', 'Checked');
      expect(await confirmed(id)).toBe(false);
      await rename(id, 'Zed', 'Zero');
      expect(await history(sub)).toEqual([row('Zed', 'Checked', false), row('Ann', 'Checked', true)]);
    });

    it('writes nothing for the same names, for a change to anything else, or for one that is rolled back', async () => {
      const sub = next();
      const id = await member(sub);
      await rename(id, 'Ann', 'Checked');
      await app.query(`UPDATE member_account SET updated_at = now() WHERE sub = $1`, [sub]);
      await app.query('BEGIN');
      await rename(id, 'Zed', 'Zero');
      expect(await history(sub)).toHaveLength(1);
      await app.query('ROLLBACK');
      expect(await history(sub)).toEqual([]);
      expect(await confirmed(id)).toBe(true);
    });

    it('a name changed back to the confirmed one is the confirmed one again', async () => {
      const sub = next();
      const id = await member(sub);
      await rename(id, 'Zed', 'Zero');
      await rename(id, 'Ann', 'Checked');
      expect(await confirmed(id)).toBe(true);
    });

    // The newest answer about a name counts, whether the person kept the name meanwhile or left it and came back.
    const ask = (id: string, first: string) => app.query(`UPDATE signup_request SET first_name = $2, recheck_requested_at = now(), recheck_outcome = NULL WHERE id = $1`, [id, first]);
    const REFUSALS: [string, string][] = [
      ['the person not found', `recheck_outcome = 'not_found', recheck_requested_at = NULL`],
      ['the first name not matched', `verification = 'verified_local', verified_on = current_date, first_name_matched = false, recheck_requested_at = NULL, recheck_outcome = NULL`],
    ];
    it.each(REFUSALS)('a name confirmed once and refused by a later check (%s) is not confirmed, nor when the person comes back to it', async (_what, refusal) => {
      for (const leftBefore of [false, true]) {
        const sub = next();
        const id = await member(sub);
        if (leftBefore) {
          await rename(id, 'Zed', 'Zero');
          await rename(id, 'Ann', 'Checked');
        }
        expect(await confirmed(id)).toBe(true);
        await ask(id, 'Ann');
        await app.query(`UPDATE signup_request SET ${refusal} WHERE id = $1`, [id]);
        expect(await confirmed(id)).toBe(false);
        await rename(id, 'Zed', 'Zero');
        await rename(id, 'Ann', 'Checked');
        expect(await confirmed(id)).toBe(false);
        // Confirmed again since: that is the newest answer now.
        await ask(id, 'Ann');
        await app.query(`UPDATE signup_request SET verification = 'verified_local', verified_on = current_date, first_name_matched = true, recheck_requested_at = NULL, recheck_outcome = NULL WHERE id = $1`, [id]);
        await rename(id, 'Zed', 'Zero');
        await rename(id, 'Ann', 'Checked');
        expect(await confirmed(id)).toBe(true);
      }
    });

    it.each(['error', 'duplicate_claim'])('a later check that says nothing of the name (%s) leaves it confirmed', async (outcome) => {
      const id = await member(next());
      await ask(id, 'Ann');
      await app.query(`UPDATE signup_request SET recheck_outcome = $2, recheck_requested_at = NULL WHERE id = $1`, [id, outcome]);
      expect(await confirmed(id)).toBe(true);
    });

    it('a name never confirmed is not confirmed on return either; and both names must be the confirmed ones', async () => {
      const id = await member(next());
      for (const [first, last, is] of [['Zed', 'Zero', false], ['Ann', 'Zero', false], ['Zed', 'Checked', false], ['Zed', 'Zero', false], ['Ann', 'Zero', false], ['Ann', 'Checked', true]] as const) {
        await rename(id, first, last);
        expect(await confirmed(id), `${first} ${last}`).toBe(is);
      }
    });

    it.each([
      ['confirmed by hand alone', null],
      ['whose first name did not match', { matched: false }],
      ['whose first name the check said nothing of', { matched: null }],
    ])('a name %s was not confirmed by the check', async (_what, check) => {
      const sub = next();
      const id = await member(sub, check);
      await rename(id, 'Zed', 'Zero');
      expect(await history(sub)).toEqual([row('Ann', 'Checked', false)]);
    });

    it('keeps the one name an old record holds, and nothing where it held none', async () => {
      const sub = next();
      const id = await member(sub);
      await owner.query(`ALTER TABLE signup_request DISABLE TRIGGER USER`);
      await owner.query(`UPDATE signup_request SET first_name = NULL, names_confirmed = false WHERE id = $1`, [id]);
      await owner.query(`ALTER TABLE signup_request ENABLE TRIGGER USER`);
      await rename(id, 'Ann', 'Newer');
      expect(await history(sub)).toEqual([row(null, 'Checked', false)]);
      const none = next();
      const bare = await member(none);
      await owner.query(`ALTER TABLE signup_request DISABLE TRIGGER USER`);
      await owner.query(`UPDATE signup_request SET first_name = NULL, last_name = NULL, membership_number = NULL, names_confirmed = false WHERE id = $1`, [bare]);
      await owner.query(`ALTER TABLE signup_request ENABLE TRIGGER USER`);
      await rename(bare, 'Ann', 'First');
      expect(await history(none)).toEqual([]);
    });

    it('a fresh check: the names it asks about are confirmed when it says so, and not when it does not', async () => {
      const sub = next();
      const id = await member(sub);
      await ask(id, 'Annie');
      expect(await confirmed(id)).toBe(false);
      await app.query(`UPDATE signup_request SET recheck_outcome = 'not_found', recheck_requested_at = NULL WHERE id = $1`, [id]);
      expect(await confirmed(id)).toBe(false);
      await ask(id, 'Anna');
      await app.query(`UPDATE signup_request SET verification = 'verified_local', verified_on = current_date, first_name_matched = true, recheck_requested_at = NULL, recheck_outcome = NULL WHERE id = $1`, [id]);
      expect(await confirmed(id)).toBe(true);
      await rename(id, 'Zed', 'Zero');
      expect(await history(sub)).toEqual([row('Anna', 'Checked', true), row('Annie', 'Checked', false), row('Ann', 'Checked', true)]);
    });

    it('a held check (another email) confirms the names only once an approver settles it', async () => {
      const id = await member(next());
      await app.query(`UPDATE signup_request SET first_name = 'Anna', recheck_requested_at = now() WHERE id = $1`, [id]);
      await app.query(`UPDATE signup_request SET recheck_outcome = 'email_mismatch', recheck_first_name_matched = true, recheck_requested_at = NULL WHERE id = $1`, [id]);
      expect(await confirmed(id)).toBe(false);
      await app.query(
        `UPDATE signup_request SET verification = 'email_mismatch', first_name_matched = true, recheck_outcome = NULL, recheck_first_name_matched = NULL WHERE id = $1`,
        [id],
      );
      expect(await confirmed(id)).toBe(true);
    });

    it('no one sets names_confirmed by hand: the row is given back the true one', async () => {
      const id = await member(next(), null);
      await app.query(`UPDATE signup_request SET names_confirmed = true WHERE id = $1`, [id]);
      expect(await confirmed(id)).toBe(false);
    });

    it('says who changed it: the member, or as a repair names it; no other word is taken', async () => {
      const sub = next();
      const id = await member(sub);
      const by = async (who: string) => {
        await app.query('BEGIN');
        await app.query(`SELECT set_config('nwfl.name_changed_by', $1, true)`, [who]);
        const code = await sqlstate(app, `UPDATE signup_request SET first_name = $2 WHERE id = $1`, [id, `By ${who}`]);
        await app.query(code === 'ok' ? 'COMMIT' : 'ROLLBACK');
        return code;
      };
      expect([await by('officer'), await by('check'), await by('someone')]).toEqual(['ok', 'ok', CHECK_VIOLATION]);
      expect((await history(sub)).map((r) => r.changed_by)).toEqual(['check', 'officer']);
    });
  });

  describe('GRANTS', () => {
    it('the app role only reads it; the worker has none of it; neither runs the functions', async () => {
      const sub = next();
      await rename(await member(sub), 'Zed', 'Zero');
      expect(await sqlstate(app, `INSERT INTO member_name_history (sub, last_name, confirmed) VALUES ($1, 'Forged', true)`, [sub])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE member_name_history SET last_name = 'Forged' WHERE sub = $1`, [sub])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM member_name_history WHERE sub = $1`, [sub])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `TRUNCATE member_name_history`)).toBe(NOT_PERMITTED);
      expect(await sqlstate(worker, `SELECT 1 FROM member_name_history`)).toBe(NOT_PERMITTED);
      const { rows } = await owner.query<Record<string, unknown>>(
        `SELECT p.proname, p.prosecdef, has_function_privilege('public', p.oid, 'EXECUTE') AS everyone, has_function_privilege('nwfl', p.oid, 'EXECUTE') AS app, p.proconfig
         FROM pg_proc p WHERE p.proname IN ('signup_request_names_confirmed', 'signup_request_name_history') ORDER BY 1`,
      );
      const guarded = { prosecdef: true, everyone: false, app: false, proconfig: ['search_path=pg_catalog, public, pg_temp'] };
      expect(rows).toEqual([{ proname: 'signup_request_name_history', ...guarded }, { proname: 'signup_request_names_confirmed', ...guarded }]);
    });
  });

  describe('ERASED with the rest', () => {
    it('by the erasure of the record, and only that person', async () => {
      const [sub, other] = [next(), next()];
      const id = await member(sub);
      await rename(id, 'Zed', 'Zero');
      await rename(await member(other), 'Zed', 'Zero');
      expect(await one(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [id, ADMIN])).toEqual({ erased: 1, access_ended: true });
      expect(await history(sub)).toEqual([]);
      expect(await confirmed(id)).toBe(false);
      expect(await history(other)).toHaveLength(1);
    });

    it('by the removal of the account; a later erasure finds none', async () => {
      const sub = next();
      const id = await member(sub);
      await rename(id, 'Zed', 'Zero');
      await app.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [sub]);
      expect(await history(sub)).toEqual([]);
      expect(await one(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [id, ADMIN])).toEqual({ erased: 1, access_ended: false });
    });

    it('a refused erasure keeps it', async () => {
      const sub = next();
      const id = await member(sub);
      await rename(id, 'Zed', 'Zero');
      expect(await sqlstate(app, `SELECT * FROM signup_request_erase($1, 'officer-1', $2, NULL)`, [id, ['nwfl-members']])).toBe(NOT_PERMITTED);
      expect(await history(sub)).toHaveLength(1);
    });

    it("no name reaches the planner's statistics, even after ANALYZE, read as the superuser", async () => {
      await owner.query(`ANALYZE member_name_history`);
      const target = new URL(url as string);
      target.pathname = `/${upgraded}`;
      const root = new pg.Client({ connectionString: target.toString() });
      await root.connect();
      const { rows } = await root.query<{ attname: string }>(`SELECT attname FROM pg_stats WHERE tablename = 'member_name_history' ORDER BY 1`);
      await root.end();
      expect(rows.map((r) => r.attname).filter((name) => ['sub', 'first_name', 'last_name'].includes(name))).toEqual([]);
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe('LOG', () => {
    it("a refused history row gives its names to neither the caller nor the database's log", async () => {
      const mark = `Nh47mark${Date.now()}`;
      const sub = `${mark}-sub`;
      const id = await member(sub);
      await rename(id, `${mark}first`, `${mark}last`);
      await owner.query(`ALTER TABLE member_name_history ADD CONSTRAINT nh_probe CHECK (position('${mark.slice(0, 4)}' in coalesce(first_name, '')) = 0) NOT VALID`);
      const error = await rename(id, 'Next', 'Name').then(
        () => undefined,
        (e: unknown) => e as pg.DatabaseError,
      );
      await owner.query(`ALTER TABLE member_name_history DROP CONSTRAINT nh_probe`);
      expect(error).toMatchObject({ code: CHECK_VIOLATION, constraint: 'nh_probe' });
      expect([error?.message, error?.detail, error?.hint, error?.where, error?.internalQuery].join(' ')).not.toContain(mark);
      const data = await asSuper(async (c) => (await c.query<{ data_directory: string }>(`SHOW data_directory`)).rows[0]?.data_directory);
      const log = await dockerExec(['sh', '-c', `cat ${data}/log/*.csv | grep nh_probe`]);
      // The refusal is in the log, so an empty search below means something.
      expect(log.stdout).toContain('violates check constraint ""nh_probe""');
      expect(log.stdout).not.toContain(mark);
      expect(await asSuper(async (c) => (await c.query<{ log_destination: string }>(`SHOW log_destination`)).rows[0])).toEqual({ log_destination: 'stderr,csvlog' });
    });
  });
});
