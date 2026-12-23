// 0050: at most one approved person holds a membership number. As written (the F3 note, the lock timeout first, no key,
// rule or domain); it stops with a count, and no number, where two hold one already, and applies once that is settled;
// one spelling of a number, whatever zeros are written in front; a second approval refused by the trigger, and by the
// index when both are written at once; no number in an error, the database's log or its statistics; the number is free
// again after a removal, an erasure and a correction. Every value is made up. The API's side is
// test/membership/one-number.test.ts.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { numberError } from '../../src/membership/one-number.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, asSuper, dockerExec, dropDatabase, freshDatabase, live, migrate, treeBelow, url, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0050_one_number.sql';
const NUMBER = 50;
const NOT_NOW = '55000';
const UNIQUE = '23505';

describe('0050 as written', () => {
  const sql = (): string => readFileSync(path.join(API, 'migrations', FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note, waits 5 s at most for a lock, and adds no key, rule or domain', () => {
    for (const said of [/F3/, /LISTED/, /no foreign key/i, /trigger/i, /domain/i, /default/i]) expect(sql()).toMatch(said);
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(executable()).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)/i);
  });
});

describe.skipIf(!live)('schema after 0050', () => {
  let db: string;
  let shared: string;
  let app: pg.Client;
  let second: pg.Client;
  let owner: pg.Client;
  let n = 0;

  const connect = async (user: string, password: string, name = db): Promise<pg.Client> => {
    const client = new pg.Client({ connectionString: urlFor(user, password, name) });
    await client.connect();
    return client;
  };
  const failure = (call: Promise<unknown>): Promise<pg.DatabaseError | undefined> => call.then(() => undefined, (e: unknown) => e as pg.DatabaseError);
  /** A waiting sign-up on the number. */
  const claim = async (number: string | null, client = app): Promise<{ id: string; sub: string }> => {
    n += 1;
    const sub = `sub-0050-${n}`;
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Pat Sample', 'pat@example.org', 'Pat', 'Sample', $2) RETURNING id`,
      [sub, number],
    );
    await client.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`, [sub]);
    return { id: rows[0]?.id as string, sub };
  };
  const APPROVE = `UPDATE signup_request SET decision = 'approved', decided_at = now(), decided_by_sub = 'officer-1' WHERE id = $1`;
  const member = async (number: string | null, client = app) => {
    const who = await claim(number, client);
    await client.query(APPROVE, [who.id]);
    await client.query(`UPDATE member_account SET status = 'member', approved_by_sub = 'officer-1', approved_at = now(), verified_on = current_date WHERE sub = $1`, [who.sub]);
    return who;
  };
  const correct = (id: string, number: string, client = app) => client.query(`SELECT signup_request_correct_number($1, $2, 'typed_wrong', 'admin-1', $3, NULL)`, [id, number, ['nwfl-admin']]);
  const root = async <T>(run: (client: pg.Client) => Promise<T>): Promise<T> => {
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    const client = new pg.Client({ connectionString: target.toString() });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };

  beforeAll(async () => {
    db = await freshDatabase('nwfl_number0050');
    const run = await migrate(db);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = await connect(APP, APP_PW);
    second = await connect(APP, APP_PW);
    owner = await connect(MIGRATOR, MIGRATOR_PW);
  }, 120_000);
  afterAll(async () => {
    for (const client of [app, second, owner]) await client?.end();
    for (const name of [db, shared]) if (name !== undefined) await dropDatabase(name);
  });

  it('stops where two hold one number: it says how many numbers, never which, and applies nothing; settled, it applies', async () => {
    shared = await freshDatabase('nwfl_number0050_shared');
    const before = await migrate(shared, await treeBelow(`${shared}-before`, NUMBER));
    if (before.code !== 0) throw new Error(`migrate to before failed: ${before.stderr}`);
    const old = await connect(APP, APP_PW, shared);
    try {
      const [first] = [await member('004711', old), await member('4711', old), await member('815', old), await member('815', old), await member('99', old), await member(null, old), await member(null, old)];
      const stopped = await migrate(shared);
      expect(stopped.code).not.toBe(0);
      const said = `${stopped.stdout}${stopped.stderr}`;
      expect(said).toContain('2 membership number(s) held by more than one approved person: settle each on the member records page, then run this again');
      expect(said).not.toMatch(/4711|815/);
      expect((await old.query(`SELECT to_regclass('signup_request_one_number') AS i`)).rows).toEqual([{ i: null }]);
      await old.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [first?.sub]);
      const other = (await old.query<{ id: string }>(`SELECT id FROM signup_request WHERE membership_number = '815' LIMIT 1`)).rows[0]?.id as string;
      await correct(other, '816', old);
      const applied = await migrate(shared);
      expect(applied.code, applied.stderr).toBe(0);
    } finally {
      await old.end();
    }
  }, 120_000);

  it('a second approval is refused before the index is reached, with fixed words and no value', async () => {
    await member('500100');
    for (const number of ['500100', '0500100', '000000500100']) {
      const other = await claim(number);
      const error = await failure(app.query(APPROVE, [other.id]));
      expect([error?.code, error?.message, error?.detail, error?.constraint]).toEqual([NOT_NOW, 'another approved person holds this membership number', undefined, 'signup_request_one_number']);
    }
    // Inserted as approved, too.
    const inserted = await failure(app.query(`INSERT INTO signup_request (sub, display_name, email, last_name, membership_number, decision, decided_at, decided_by_sub) VALUES ('sub-0050-in', 'P', 'p@example.org', 'S', '0500100', 'approved', now(), 'o')`));
    expect(inserted?.code).toBe(NOT_NOW);
  });

  it('written at once, the second waits for the first and the index refuses it; when the first is given up, it is taken', async () => {
    for (const end of ['COMMIT', 'ROLLBACK']) {
      const number = end === 'COMMIT' ? '500200' : '500201';
      const [a, b] = [await claim(number), await claim(`00${number}`)];
      await app.query('BEGIN');
      await app.query(APPROVE, [a.id]);
      const waiting = failure(second.query(APPROVE, [b.id]));
      expect(await Promise.race([waiting.then(() => 'answered'), new Promise((resolve) => setTimeout(() => resolve('waits'), 300))])).toBe('waits');
      await app.query(end);
      const error = await waiting;
      expect(error?.code).toBe(end === 'COMMIT' ? UNIQUE : undefined);
      expect([error?.detail, /5002/.test(error?.message ?? '')]).toEqual([undefined, false]);
    }
  });

  it.each([
    ['the trigger and the index', 'first to last', false],
    ['the trigger and the index', 'last to first', false],
    ['the index alone', 'first to last', true],
    ['the index alone', 'last to first', true],
  ] as const)('100 approvals at once past the service, held by %s, %s: always one, and one answer for the 99', async (_by, order, alone) => {
    n += 1;
    const number = String(600_000 + n);
    const ids: string[] = [];
    for (let i = 0; i < 100; i += 1) ids.push((await claim(`${'0'.repeat(i % 4)}${number}`)).id);
    if (order === 'last to first') ids.reverse();
    const pool = new pg.Pool({ connectionString: urlFor(APP, APP_PW, db), max: 25 });
    if (alone) await owner.query('ALTER TABLE signup_request DISABLE TRIGGER signup_request_one_number');
    try {
      const errors = (await Promise.all(ids.map((id) => failure(pool.query(APPROVE, [id]))))).filter((error) => error !== undefined);
      expect(errors).toHaveLength(99);
      if (alone) expect(new Set(errors.map((error) => error.code))).toEqual(new Set([UNIQUE]));
      const said = new Set(errors.map((error) => String(numberError(error))));
      expect([...said]).toEqual(['ConnectError: [failed_precondition] another member holds this membership number: that account is removed or its number corrected first']);
      const { rows } = await app.query<{ held: number }>(`SELECT count(*)::int AS held FROM signup_request WHERE decision = 'approved' AND ltrim(membership_number, '0') = $1`, [number]);
      expect(rows[0]?.held).toBe(1);
    } finally {
      if (alone) await owner.query('ALTER TABLE signup_request ENABLE TRIGGER signup_request_one_number');
      await pool.end();
    }
  }, 60_000);

  it('only approved people hold one: any number may wait on it, and people with no number are not compared', async () => {
    for (let i = 0; i < 3; i += 1) await claim('500300');
    await member('500300');
    await claim('500300');
    await member(null);
    await member(null);
    // What an approved person's row changes otherwise is free.
    const { id } = await member('500301');
    await app.query(`UPDATE signup_request SET first_name = 'Other', recheck_requested_at = now() WHERE id = $1`, [id]);
  });

  it('is free again after a removal, an erasure and a correction; a correction takes no number that is held or claimed, however it is spelled', async () => {
    const removed = await member('500400');
    await app.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [removed.sub]);
    const erased = await member('0500400');
    await app.query(`SELECT * FROM signup_request_erase($1, 'admin-1', $2, NULL)`, [erased.id, ['nwfl-admin']]);
    const corrected = await member('500400');
    await member('500401');
    await claim('500402');
    for (const number of ['500401', '00500401', '0500402']) expect((await failure(correct(corrected.id, number)))?.code, number).toBe(UNIQUE);
    await correct(corrected.id, '0500400');
    await correct(corrected.id, '500403');
    await member('500400');
  });

  it('two corrections onto one number at once: one is taken', async () => {
    const [a, b] = [await member('500500'), await member('500501')];
    await app.query('BEGIN');
    await correct(a.id, '500502');
    const waiting = failure(correct(b.id, '0500502', second));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await app.query('COMMIT');
    expect((await waiting)?.code).toBe(UNIQUE);
  });

  it('stores digits only, so zeros in front are the one other spelling', async () => {
    for (const number of ['A500600', '500 600', '500-600', '５００６００', '', '1234567890123']) expect((await failure(claim(number)))?.code, number).toBe('23514');
  });

  it('the index has no statistics after ANALYZE: they would hold numbers', async () => {
    await member('500700');
    await root(async (client) => {
      const indexes = async () => (await client.query<{ tablename: string }>(`SELECT tablename FROM pg_stats WHERE tablename IN ('signup_request_one_number', 'one_number_probe')`)).rows.map((row) => row.tablename);
      await client.query('BEGIN');
      // The same index left as it comes has them, so the empty answer means something.
      await client.query(`CREATE INDEX one_number_probe ON signup_request (ltrim(membership_number, '0')) WHERE decision = 'approved'`);
      await client.query('ANALYZE signup_request');
      expect(await indexes()).toEqual(['one_number_probe']);
      await client.query('ROLLBACK');
    });
  });

  it("a refusal by the trigger, by the index and by a correction gives the number to neither the caller nor the database's log", async () => {
    const mark = `7${String(Date.now()).slice(-10)}`;
    await member(mark);
    const [byTrigger, byIndex, corrected] = [await claim(mark), await claim(`0${mark}`), await member('500800')];
    const errors = [await failure(app.query(APPROVE, [byTrigger.id]))];
    // As when both are written at once: the trigger saw nothing.
    await owner.query(`ALTER TABLE signup_request DISABLE TRIGGER signup_request_one_number`);
    try {
      errors.push(await failure(app.query(APPROVE, [byIndex.id])));
    } finally {
      await owner.query(`ALTER TABLE signup_request ENABLE TRIGGER signup_request_one_number`);
    }
    errors.push(await failure(correct(corrected.id, mark)));
    expect(errors.map((error) => error?.code)).toEqual([NOT_NOW, UNIQUE, UNIQUE]);
    for (const error of errors) expect([error?.message, error?.detail, error?.hint, error?.where, error?.internalQuery].join(' ')).not.toContain(mark);
    const data = await asSuper(async (c) => (await c.query<{ data_directory: string }>(`SHOW data_directory`)).rows[0]?.data_directory);
    const log = (await dockerExec(['sh', '-c', `cat ${data}/log/*.csv | grep ${db}`])).stdout;
    // All three refusals are in the log, so an empty search below means something.
    for (const said of ['another approved person holds this membership number', 'violates unique constraint ""signup_request_one_number""', 'that number is already on another sign-up']) expect(log).toContain(said);
    // The whole log, not those lines alone: a value may stand on a line of its own.
    expect((await dockerExec(['sh', '-c', `cat ${data}/log/* | grep -c ${mark}`])).stdout.trim()).toBe('0');
  });

  it('is one unique index over the approved, and a trigger function with no rights of its own', async () => {
    const { rows } = await owner.query(`SELECT indisunique, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = 'signup_request_one_number'::regclass`);
    expect(rows).toEqual([{ indisunique: true, def: expect.stringMatching(/ltrim\(membership_number, '0'::text\)\) WHERE \(\(decision = 'approved'::text\) AND \(membership_number IS NOT NULL\)\)/) as string }]);
    expect((await owner.query(`SELECT prosecdef FROM pg_proc WHERE proname = 'signup_request_one_number'`)).rows).toEqual([{ prosecdef: false }]);
  });
});
