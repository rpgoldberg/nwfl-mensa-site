// The audit log only grows, so a refused sign-off is kept in it only for a caller whose groups could sign, and at most
// MAX_REFUSALS_PER_HOUR a person and hour. Every call is still refused with the same answer. Everyone here is made up.
import { randomUUID } from 'node:crypto';
import { type Client, Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MAX_REFUSALS_PER_HOUR } from '../../src/audit/audit.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { type Api, as, startApi } from '../helpers/api.js';
import { live, url } from '../helpers/pg.js';

const HASH = 'a'.repeat(64);

describe.skipIf(!live)('refused sign-offs in the audit log', () => {
  let api: Api;
  let owner: pg.Client;
  let content: Client<typeof ContentService>;

  const call = (token: string, n: number) => {
    const request = { requestId: n % 3 === 0 ? 'made-up junk' : randomUUID(), membersInputSha256: HASH, publicInputSha256: HASH };
    const sent = n % 2 === 0 ? content.signOffEdition(request, as(token)) : content.sendBackEdition({ ...request, note: 'Made-up note' }, as(token));
    return sent.then(
      () => 'ok',
      (error: { code: Code }) => Code[error.code],
    );
  };
  /** Six at a time: together, but under the server's own limit on calls at once (which answers ResourceExhausted). */
  const many = async (token: string, count: number) => {
    const answers: string[] = [];
    for (let n = 0; n < count; n += 6) answers.push(...(await Promise.all(Array.from({ length: Math.min(6, count - n) }, (_, m) => call(token, n + m)))));
    expect(answers).not.toContain('ResourceExhausted');
    return answers;
  };
  const kept = async (sub: string) => (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM audit_event WHERE action = 'signoff_refused' AND actor_sub = $1`, [sub])).rows[0]?.n;

  beforeAll(async () => {
    api = await startApi('nwfl_refusals');
    content = api.client(ContentService);
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
  });

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it.each([
    ['a member', 'member-token', 'sub-member'],
    ['a person with no account', 'noprofile-token', 'sub-noprofile'],
    ['the Admin without a signing group', 'lone-admin-token', 'sub-lone-admin'],
    ['a holder of a seat that does not sign', 'lone-holder-token', 'sub-lone-holder'],
  ])('refuses %s every time and keeps no row', async (_who, token, sub) => {
    const answers = await many(token, 6);
    expect(answers).not.toContain('ok');
    expect(await kept(sub)).toBe(0);
  });

  it('refuses an officer every time, keeps the first rows of each hour, and counts each person alone', async () => {
    const before = await many('officer-token', 12);
    const during = await many('officer-token', MAX_REFUSALS_PER_HOUR);
    expect([...before, ...during]).not.toContain('ok');
    expect(await kept('sub-officer')).toBe(MAX_REFUSALS_PER_HOUR);
    // The same answer after the limit as before it.
    expect(await many('officer-token', 6)).toEqual(before.slice(0, 6));
    expect(await kept('sub-officer')).toBe(MAX_REFUSALS_PER_HOUR);
    await many('president-token', 2);
    expect(await kept('sub-president')).toBe(2);

    // An hour later (the times moved back, as the superuser, past the guard that keeps the log as written).
    await owner.query(`ALTER TABLE audit_event DISABLE TRIGGER USER`);
    await owner.query(`UPDATE audit_event SET at = at - interval '61 minutes' WHERE actor_sub = 'sub-officer'`);
    await owner.query(`ALTER TABLE audit_event ENABLE TRIGGER USER`);
    await many('officer-token', 1);
    expect(await kept('sub-officer')).toBe(MAX_REFUSALS_PER_HOUR + 1);
  });

  it('counts from its own index, so the count stays quick however long the log grows', async () => {
    await owner.query(`SET enable_seqscan = off`);
    const { rows } = await owner.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN SELECT count(*) FROM audit_event WHERE action = 'signoff_refused' AND actor_sub = 'sub-officer' AND at > now() - interval '1 hour'`,
    );
    expect(rows.map((row) => row['QUERY PLAN']).join('\n')).toContain('audit_event_signoff_refused');
  });
});
