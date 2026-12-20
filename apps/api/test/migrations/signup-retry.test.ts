// SIGNUP-RETRY: the database lets ONE transaction of the APPLICATION role close an open sign-up the check did
// not confirm, the way a rejection and its reopening do, and put the person's next one in its place, with no
// migration of its own. Shown on every migration, and on the schema before 0043, where it ships first.
//   - The closed row is kept as it was typed; its claim on the number is released twice (rejected, reopened),
//     so the same number may be sent again; the account it closed is deleted and a new one waits.
//   - All or nothing: a failure after the close leaves the open row, its account and no release.
//   - Two at once on one person: the second waits for the row lock, then finds nothing left to close.
//   - What the guards still refuse, so the order of the steps is the one that works.
// Every subject here is made up.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, dropDatabase, freshDatabase, live, migrate, sqlstate, treeBelow, urlFor } from '../helpers/pg.js';

const ACTOR = 'system:signup-retry';
const NUMBER = '70000123';

describe.skipIf(!live).each([
  ['every migration', undefined],
  ['the migrations before 0043', 43],
] as const)('a sign-up retried in one transaction, on %s', (_label, below) => {
  let db: string;
  let app: pg.Client;
  let other: pg.Client;

  beforeAll(async () => {
    db = await freshDatabase('nwfl_retry');
    const run = await migrate(db, below === undefined ? undefined : await treeBelow(`${db}-tree`, below));
    if (run.code !== 0) throw new Error(run.stderr);
    app = new pg.Client({ connectionString: urlFor(APP, APP_PW, db) });
    other = new pg.Client({ connectionString: urlFor(APP, APP_PW, db) });
    await app.connect();
    await other.connect();
  });

  afterAll(async () => {
    await app?.end();
    await other?.end();
    await dropDatabase(db);
  });

  /** A sign-up the check did not confirm, its account waiting. */
  const checked = async (sub: string, verification = 'not_found'): Promise<string> => {
    const { rows } = await app.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Pat Madeup', 'pat@example.org', 'Pat', 'Madeup', $2) RETURNING id`,
      [sub, NUMBER],
    );
    const id = rows[0]!.id;
    await app.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`, [sub]);
    await app.query(`UPDATE signup_request SET verification = $2, verified_on = current_date WHERE id = $1`, [id, verification]);
    return id;
  };
  const close = async (client: pg.Client, id: string, sub: string): Promise<void> => {
    await client.query(`UPDATE signup_request SET decision = 'rejected', decided_at = now(), decided_by_sub = $2 WHERE id = $1`, [id, ACTOR]);
    await client.query(`UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE id = $1`, [id, ACTOR]);
    await client.query(`UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = $1 AND status = 'pending'`, [sub]);
    await client.query(`DELETE FROM member_account WHERE sub = $1`, [sub]);
  };
  const open = async (client: pg.Client, sub: string): Promise<string> => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Pat Madeup', 'pat@example.org', 'Patricia', 'Madeup', $2) RETURNING id`,
      [sub, NUMBER],
    );
    await client.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'invite')`, [sub]);
    return rows[0]!.id;
  };
  const rowsOf = async (sub: string) =>
    (
      await app.query<Record<string, unknown>>(
        `SELECT id, decision, decided_by_sub, reopened_by_sub, first_name, membership_number, verification FROM signup_request WHERE sub = $1 ORDER BY created_at, id`,
        [sub],
      )
    ).rows;
  const accountsOf = async (sub: string) => (await app.query<Record<string, unknown>>(`SELECT status, route FROM member_account WHERE sub = $1`, [sub])).rows;
  const releases = async (id: string) => (await app.query<{ kind: string }>(`SELECT kind FROM signup_claim_release WHERE request_id = $1 ORDER BY seq`, [id])).rows.map((r) => r.kind);

  it('runs as the application role, under row security', async () => {
    const { rows } = await app.query(`SELECT current_user AS who, row_security_active('signup_request') AS signups, row_security_active('member_account') AS accounts`);
    expect(rows[0]).toEqual({ who: APP, signups: true, accounts: true });
  });

  it.each(['not_found', 'duplicate_claim', 'verified_local'])('closes a %s row, releases its claim, deletes the account and takes the next one with the same number', async (verification) => {
    const sub = `sub-retry-${verification}`;
    const first = await checked(sub, verification);
    await app.query('BEGIN');
    expect((await app.query(`SELECT id FROM signup_request WHERE sub = $1 AND reopened_at IS NULL FOR UPDATE`, [sub])).rows).toEqual([{ id: first }]);
    await close(app, first, sub);
    const second = await open(app, sub);
    await app.query('COMMIT');
    expect(await rowsOf(sub)).toEqual([
      { id: first, decision: 'rejected', decided_by_sub: ACTOR, reopened_by_sub: ACTOR, first_name: 'Pat', membership_number: NUMBER, verification },
      { id: second, decision: 'pending', decided_by_sub: null, reopened_by_sub: null, first_name: 'Patricia', membership_number: NUMBER, verification: 'unchecked' },
    ]);
    expect(await accountsOf(sub)).toEqual([{ status: 'pending', route: 'invite' }]);
    expect(await releases(first)).toEqual(['rejected', 'reopened']);
    expect(await releases(second)).toEqual([]);
  });

  it('is all or nothing: a failure after the close leaves the open row, its account and no release', async () => {
    const sub = 'sub-retry-undone';
    const first = await checked(sub);
    await app.query('BEGIN');
    await close(app, first, sub);
    // A number the column refuses: the new row cannot be written.
    expect(await sqlstate(app, `INSERT INTO signup_request (sub, display_name, email, membership_number, last_name) VALUES ($1, 'Pat Madeup', 'pat@example.org', 'x', 'Madeup')`, [sub])).toBe('23514');
    await app.query('ROLLBACK');
    expect(await rowsOf(sub)).toMatchObject([{ id: first, decision: 'pending', reopened_by_sub: null }]);
    expect(await accountsOf(sub)).toEqual([{ status: 'pending', route: 'signup' }]);
    expect(await releases(first)).toEqual([]);
  });

  it('lets one of two at once through: the other waits for the row, then finds it closed', async () => {
    const sub = 'sub-retry-twice';
    const first = await checked(sub);
    const lock = `SELECT id FROM signup_request WHERE id = $1 AND decision = 'pending' AND reopened_at IS NULL FOR UPDATE`;
    await app.query('BEGIN');
    await other.query('BEGIN');
    await app.query(lock, [first]);
    const waiting = other.query(lock, [first]);
    await close(app, first, sub);
    await open(app, sub);
    await app.query('COMMIT');
    expect((await waiting).rows).toEqual([]);
    await other.query('ROLLBACK');
    expect(await rowsOf(sub)).toHaveLength(2);
  });

  it('cannot delete the account before the row is reopened, nor once the next one is open', async () => {
    const sub = 'sub-retry-order';
    const first = await checked(sub);
    await app.query(`UPDATE signup_request SET decision = 'rejected', decided_at = now(), decided_by_sub = $2 WHERE id = $1`, [first, ACTOR]);
    await app.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [sub]);
    expect(await sqlstate(app, `DELETE FROM member_account WHERE sub = $1`, [sub])).toBe('55000');
    await app.query(`UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE id = $1`, [first, ACTOR]);
    await app.query(`INSERT INTO signup_request (sub, display_name, email) VALUES ($1, 'Pat Madeup', 'pat@example.org')`, [sub]);
    expect(await sqlstate(app, `DELETE FROM member_account WHERE sub = $1`, [sub])).toBe('55000');
  });
});
