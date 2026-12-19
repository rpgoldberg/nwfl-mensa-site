// The moment a test reads off the database must lie after what ran before it and before what runs next, in the
// database's own microseconds: a test that asks "as of then" is otherwise right only most of the time.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dbMoment, live, url } from './pg.js';

describe.skipIf(!live)('dbMoment', () => {
  let db: pg.Client;
  beforeAll(async () => {
    db = new pg.Client({ connectionString: url });
    await db.connect();
  });
  afterAll(() => db?.end());

  it('lies strictly between what ran before it and what runs after it', async () => {
    const clock = async (): Promise<string> => (await db.query<{ t: string }>(`SELECT clock_timestamp()::text AS t`)).rows[0]!.t;
    for (let i = 0; i < 50; i += 1) {
      const before = await clock();
      const moment = await dbMoment(db);
      const after = await clock();
      const { rows } = await db.query(`SELECT $1::timestamptz < $2::timestamptz AS later, $2::timestamptz < $3::timestamptz AS earlier`, [before, moment, after]);
      expect(rows[0], `${before} ${moment.toISOString()} ${after}`).toEqual({ later: true, earlier: true });
    }
  });
});
