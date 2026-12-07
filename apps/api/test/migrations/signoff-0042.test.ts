// NEWS-RENDER R5b-2 (0042): the Member at Large's sign-off and Publish (A26). Exercised as the APPLICATION role, the
// WORKER role and the owner.
//   AS WRITTEN  the F3 note in its header; lock_timeout first; no trigger, rule or domain; the 72 h in one place.
//   APPLY       0042 applies fresh and on top of the tree below it, recorded once; its three tables are LISTED (RLS
//               enabled and forced) and a failing CHECK carries no DETAIL.
//   GRANTS      the app role cannot set public_pdf_file_id or members_pdf_file_id (A29 B-4), nor change or delete a
//               decision; edition_publish runs for the app role only, never for PUBLIC or the worker.
//   ONE         one decision per request (UNIQUE), one open request per edition, the decision's pair is its request's;
//               a note only on a send-back, 1 to 2000 characters.
//   TIERS       the chain by the DB clock (B3, S-3, S-4, B2): no clock before "told"; 72 h each; a vacant seat opens
//               the next tier at once; no term is not vacant; the Member at Large's away or stand-aside opens T2;
//               a send-back bars the later tiers unless its seat is vacant.
//   PUBLISH     edition_publish: groups, status, queued finals, the signed request of the frozen pair, the newest
//               done and kept finals; sets both files and 0016 rows.
//   FINISH      after Publish a newer final re-points its copy's file (0016 rows); a gate refusal withdraws it; a
//               stale final finishing late changes nothing; before Publish nothing is pointed.
//   PIN (S-1)   fix round 1: the freeze pins the signed request on the edition (edition_freeze_signoff, once); the app
//               role can neither unpin it nor rewrite the frozen pair; no request, decision or away is written, and no
//               request changed, for an edition that is not open (row security, for every role but a superuser).
//   PUBLISHED   fix round 1 (N-12): an edition reaches 'published' only through edition_publish (published_at); the app
//               role cannot insert the file columns.
//   LET GO      fix round 1 (N-5): a sign-off proof's bytes go once it is stale, or once its edition is frozen.
// Every subject and value here is made up.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0042_signoff_publish.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FK_VIOLATION = '23503';
const NOT_PERMITTED = '42501';
const NOT_IN_STATE = '55000';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);
const sha = (value: string): Buffer => createHash('sha256').update(value).digest();
const WEBMASTER = ['nwfl-members', 'nwfl-webmaster'];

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

describe('0042 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string =>
    sql()
      .replace(/--[^\n]*/g, '')
      .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');

  it('carries the F3 note in its header (PLAN H)', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    for (const said of [/F3/, /NO\s+ACTION/, /[Nn]o trigger/, /LISTED/, /FORCE/, /public_pdf_file_id/, /search_path/, /EXECUTE revoked from PUBLIC/]) expect(header).toMatch(said);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain or key action', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
  });

  it('names the 72 hours in one place only (A26 S3)', () => {
    expect(sql().replace(/--[^\n]*/g, '').match(/72 hours/g)).toHaveLength(1);
  });
});

describe.skipIf(!live)('schema after NEWS-RENDER R5b-2 (0042)', () => {
  let fresh: string;
  let upgraded: string;
  let app: pg.Pool;
  let worker: pg.Pool;
  let owner: pg.Client;
  let n = 0;
  const offices: Record<string, string> = {};

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;

  /** A made-up edition; frozen ones get the frozen pair of `pair`. */
  const edition = async (status = 'collecting', pair = 'p'): Promise<string> => {
    n += 1;
    const { id } = await one<{ id: string }>(
      app,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 42, $2, 'Made-up issue', 'regular', '2034-02-01', '2034-03-31', 'collecting') RETURNING id`,
      [`2034-${String(n).padStart(2, '0')}`, n],
    );
    if (status !== 'collecting') {
      await owner.query(`UPDATE edition SET status = $2, frozen_at = now(), frozen_members_input_sha256 = $3, frozen_public_input_sha256 = $4 WHERE id = $1`, [
        id,
        status,
        sha(`${pair}/members`),
        sha(`${pair}/public`),
      ]);
    }
    return id;
  };
  const request = async (ed: string, pair = 'p', by = 'made-up-editor'): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $4, $5)`, [
      id,
      ed,
      sha(`${pair}/members`),
      sha(`${pair}/public`),
      by,
    ]);
    return id;
  };
  const decide = (req: string, ed: string, decision: 'signed' | 'sent_back', tier = 1, pair = 'p', note: string | null = null): Promise<string> =>
    sqlstate(
      app,
      `INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, note, signer_sub, tier, reason) VALUES ($1, $2, $3, $4, $5, $6, 'made-up-signer', $7, $8)`,
      [req, ed, sha(`${pair}/members`), sha(`${pair}/public`), decision, note, tier, tier === 1 ? 'holder' : 'no_answer'],
    );
  const close = (req: string, status: string): Promise<pg.QueryResult> => app.query(`UPDATE signoff_request SET status = $2, closed_at = now() WHERE id = $1`, [req, status]);
  type Tier = { tier: number; reason: string | null; barred: boolean; open: boolean; hours: number | null };
  const tiers = async (req: string): Promise<Tier[]> =>
    (
      await app.query<Tier>(
        `SELECT t.tier, t.reason, t.barred, t.open, round(extract(epoch FROM t.opens_at - r.requested_at) / 3600)::int AS hours
           FROM signoff_tiers($1) t, signoff_request r WHERE r.id = $1 ORDER BY t.tier`,
        [req],
      )
    ).rows;
  /** The seat's terms today: none, or one of these statuses. */
  const seat = async (slug: string, ...statuses: string[]): Promise<void> => {
    await owner.query(`DELETE FROM office_term WHERE office_id = $1`, [offices[slug]]);
    for (const status of statuses) {
      await owner.query(`INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, $2, current_date - 30, $3)`, [
        offices[slug],
        status === 'vacant' ? null : 'Made-up Holder',
        status,
      ]);
    }
  };
  /** Moves the request's clock back: told `hoursAgo`, asked an hour before that. */
  const told = async (req: string, hoursAgo: number): Promise<void> => {
    await owner.query(
      `UPDATE signoff_request SET requested_at = now() - make_interval(hours => $2 + 1), notified_at = now() - make_interval(hours => $2), notified_by_sub = 'made-up-editor', notified_how = 'phone' WHERE id = $1`,
      [req, hoursAgo],
    );
  };

  const claim = (): Promise<{ job_id: string; claim: string } | undefined> => worker.query<{ job_id: string; claim: string }>(`SELECT job_id, claim FROM render_job_claim(60)`).then((r) => r.rows[0]);
  const finish = (job: string, held: string, pdf: Buffer | null, refusal: string | null = null): Promise<boolean> =>
    worker.query<{ done: boolean }>(`SELECT render_job_finish($1, $2, $3, $4, '[]', $5) AS done`, [job, held, pdf, pdf === null ? null : 1, refusal]).then((r) => r.rows[0]?.done === true);
  const queue = async (ed: string, audience: string, input = 'x'): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'final', $3, $4)`, [id, ed, audience, sha(input)]);
    await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds) VALUES ($1, '{}', 1)`, [id]);
    return id;
  };
  const claimJob = async (job: string): Promise<string> => {
    for (let i = 0; i < 50; i++) {
      const got = await claim();
      if (got === undefined) break;
      if (got.job_id === job) return got.claim;
      await finish(got.job_id, got.claim, null, 'input');
    }
    throw new Error('the job was never claimed');
  };
  /** A final queued and stored; its stored_file id. */
  const final = async (ed: string, audience: string, input = 'x'): Promise<string> => {
    const job = await queue(ed, audience, input);
    expect(await finish(job, await claimJob(job), Buffer.from(`%PDF-1.7 ${audience} ${input}`))).toBe(true);
    return (await one<{ file_id: string }>(owner, `SELECT file_id FROM render_job WHERE id = $1`, [job])).file_id;
  };
  const hosted = (ed: string): Promise<{ status: string; public_pdf_file_id: string | null; members_pdf_file_id: string | null }> =>
    one(owner, `SELECT status, public_pdf_file_id, members_pdf_file_id FROM edition WHERE id = $1`, [ed]);
  type Row = { audience: string; served: boolean; open: boolean };
  const ledger = async (file: string): Promise<Row[]> =>
    (
      await owner.query<Row>(
        `SELECT audience, output_sha256 IS NOT NULL AS served, current_to IS NULL AS open FROM publication_ledger WHERE subject_kind = 'stored_file' AND subject_id = $1 ORDER BY seq`,
        [file],
      )
    ).rows;
  /** A frozen edition signed for its pair, with both finals stored. */
  /** Freezes an open edition as the API's freeze does: status, then the pin of its signed request with the frozen pair. */
  const freezePinned = (ed: string, pair = 'p'): Promise<string> =>
    app
      .query(`UPDATE edition SET status = 'proof' WHERE id = $1`, [ed])
      .then(() => sqlstate(app, `SELECT edition_freeze_signoff($1, $2, $3)`, [ed, sha(`${pair}/members`), sha(`${pair}/public`)]));
  /** Freezes an open edition with no pin (an edition frozen before 0042, or a freeze the pin refused): as the owner. */
  const freezeBare = (ed: string, pair = 'p'): Promise<pg.QueryResult> =>
    owner.query(`UPDATE edition SET status = 'proof', frozen_at = now(), frozen_members_input_sha256 = $2, frozen_public_input_sha256 = $3 WHERE id = $1`, [ed, sha(`${pair}/members`), sha(`${pair}/public`)]);
  /** A frozen edition signed for its pair while open, pinned. */
  const frozenSigned = async (pair = 'p'): Promise<{ ed: string; req: string }> => {
    const ed = await edition();
    const req = await request(ed, pair);
    expect(await decide(req, ed, 'signed', 1, pair)).toBe('ok');
    await close(req, 'signed');
    expect(await freezePinned(ed, pair)).toBe('ok');
    return { ed, req };
  };
  const ready = async (): Promise<{ ed: string; members: string; public: string; req: string }> => {
    const { ed, req } = await frozenSigned();
    return { ed, req, members: await final(ed, 'members'), public: await final(ed, 'public') };
  };
  const publish = (ed: string, members: string | null, pub: string | null, groups = WEBMASTER, as: pg.Pool | pg.Client = app): Promise<string> =>
    sqlstate(as, `SELECT edition_publish($1, $2, $3, $4)`, [ed, members, pub, groups]);

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_sign0042_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`fresh migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_sign0042_up');
    const before = await migrate(upgraded, await treeBelow(`${upgraded}-below`, 42));
    if (before.code !== 0) throw new Error(`migrate below 0042 failed: ${before.stderr}`);
    // An edition published before 0042 (N-12): it is dated by its updated_at, so the CHECK holds and it can still be written.
    const below = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await below.connect();
    try {
      await below.query(
        `INSERT INTO edition (slug, title, kind, period_start, period_end, status, updated_at) VALUES ('2019-05', 'Made-up old issue', 'regular', '2019-05-01', '2019-05-31', 'published', '2019-06-02T15:00:00Z')`,
      );
    } finally {
      await below.end();
    }
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate to 0042 failed: ${up.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    worker = new pg.Pool({ connectionString: urlFor(WORKER, WORKER_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
    for (const slug of ['member-at-large', 'president']) {
      offices[slug] = (await one<{ id: string }>(owner, `INSERT INTO office (slug, title, kind) VALUES ($1, $1, 'elected') RETURNING id`, [slug])).id;
    }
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
    it('applies fresh and on top of the tree below it, recorded once; its three tables are LISTED', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          expect((await client.query(`SELECT filename FROM schema_migrations WHERE filename LIKE '0042_%'`)).rows).toEqual([{ filename: FILE }]);
        } finally {
          await client.end();
        }
      }
      const { rows } = await owner.query(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('signoff_request', 'signoff_away', 'signoff_decision') ORDER BY relname`,
      );
      expect(rows).toEqual([
        { relname: 'signoff_away', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'signoff_decision', relrowsecurity: true, relforcerowsecurity: true },
        { relname: 'signoff_request', relrowsecurity: true, relforcerowsecurity: true },
      ]);
    }, 180_000);

    it('dates an edition published before 0042 by its updated_at; it stays writable (N-12)', async () => {
      expect(await one(owner, `SELECT published_at = '2019-06-02T15:00:00Z'::timestamptz AS dated FROM edition WHERE slug = '2019-05'`)).toEqual({ dated: true });
      expect(await sqlstate(app, `UPDATE edition SET title = 'Made-up old issue, renamed' WHERE slug = '2019-05'`)).toBe('ok');
      const { rows } = await owner.query(`SELECT convalidated FROM pg_constraint WHERE conname = 'edition_published_by_publish'`);
      expect(rows).toEqual([{ convalidated: true }]);
    });

    it('gives a failing CHECK on the note no DETAIL, for the app role and the owner', async () => {
      const ed = await edition();
      const req = await request(ed);
      for (const client of [app, owner]) {
        try {
          await client.query(
            `INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, note, signer_sub, tier, reason) VALUES ($1, $2, $3, $4, 'signed', 'Made-up note canary', 's', 1, 'holder')`,
            [req, ed, sha('p/members'), sha('p/public')],
          );
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; detail?: string; message: string };
          expect([e.code, e.detail]).toEqual([CHECK_VIOLATION, undefined]);
          expect(e.message).not.toMatch(/canary/);
        }
      }
    });
  });

  describe('GRANTS', () => {
    it('never lets the app role set an edition hosted file (A29 B-4); other columns stay writable', async () => {
      const ed = await edition('proof');
      const file = await final(ed, 'public');
      const members = await final(ed, 'members');
      expect(await sqlstate(app, `UPDATE edition SET public_pdf_file_id = $2 WHERE id = $1`, [ed, file])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE edition SET members_pdf_file_id = $2 WHERE id = $1`, [ed, members])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE edition SET title = 'Made-up retitle', updated_at = now() WHERE id = $1`, [ed])).toBe('ok');
      expect(
        (await owner.query(`SELECT privilege_type FROM information_schema.column_privileges WHERE grantee = 'nwfl' AND table_name = 'edition' AND column_name IN ('public_pdf_file_id', 'members_pdf_file_id') AND privilege_type = 'UPDATE'`)).rows,
      ).toEqual([]);
    });

    it('runs edition_publish for the app role only: not PUBLIC, not the worker', async () => {
      const { rows } = await owner.query(
        `SELECT has_function_privilege('public', 'edition_publish(uuid, uuid, uuid, text[])', 'EXECUTE') AS public, has_function_privilege('nwfl_worker', 'edition_publish(uuid, uuid, uuid, text[])', 'EXECUTE') AS worker,
                has_function_privilege('nwfl', 'edition_publish(uuid, uuid, uuid, text[])', 'EXECUTE') AS app,
                (SELECT prosecdef FROM pg_proc WHERE proname = 'edition_publish') AS definer,
                (SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE proname = 'edition_publish') AS config`,
      );
      expect(rows[0]).toEqual({ public: false, worker: false, app: true, definer: true, config: 'search_path=pg_catalog, public, pg_temp' });
      expect(await publish(randomUUID(), null, null, WEBMASTER, worker)).toBe(NOT_PERMITTED);
    });

    it('never lets the app role change or delete a decision, nor delete a request', async () => {
      const ed = await edition();
      const req = await request(ed);
      expect(await decide(req, ed, 'signed')).toBe('ok');
      expect(await sqlstate(app, `UPDATE signoff_decision SET decision = 'sent_back' WHERE request_id = $1`, [req])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM signoff_decision WHERE request_id = $1`, [req])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `DELETE FROM signoff_request WHERE id = $1`, [req])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE signoff_request SET requested_at = now() - interval '1 year' WHERE id = $1`, [req])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE signoff_request SET members_input_sha256 = $2 WHERE id = $1`, [req, sha('other')])).toBe(NOT_PERMITTED);
    });
  });

  describe('ONE', () => {
    it('takes one decision per request (UNIQUE), whatever it is', async () => {
      const ed = await edition();
      const req = await request(ed);
      expect(await decide(req, ed, 'sent_back', 1, 'p', 'Made-up: p.2 date')).toBe('ok');
      expect(await decide(req, ed, 'signed')).toBe(UNIQUE_VIOLATION);
      expect(await decide(req, ed, 'sent_back', 2, 'p', 'again')).toBe(UNIQUE_VIOLATION);
    });

    it('keeps one open request per edition, and a decision on its own pair only', async () => {
      const ed = await edition();
      const req = await request(ed);
      expect(await sqlstate(app, `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $3, 's')`, [randomUUID(), ed, sha('q')])).toBe(
        UNIQUE_VIOLATION,
      );
      expect(await decide(req, ed, 'signed', 1, 'other pair')).toBe(FK_VIOLATION);
      await close(req, 'superseded');
      expect(await request(ed, 'q')).toMatch(/-/);
    });

    it('takes a note only on a send-back, 1 to 2000 characters', async () => {
      const ed = await edition();
      for (const [decision, note, want] of [
        ['signed', 'a note', CHECK_VIOLATION],
        ['sent_back', null, CHECK_VIOLATION],
        ['sent_back', '', CHECK_VIOLATION],
        ['sent_back', 'x'.repeat(2001), CHECK_VIOLATION],
        ['sent_back', 'x'.repeat(2000), 'ok'],
      ] as const) {
        const req = await request(ed, `note ${decision} ${String(note?.length)}`);
        expect(await decide(req, ed, decision, 1, `note ${decision} ${String(note?.length)}`, note), `${decision} ${String(note?.length)}`).toBe(want);
        await close(req, 'superseded');
      }
    });

    it('ties a tier to its reason', async () => {
      const ed = await edition();
      const req = await request(ed);
      expect(
        await sqlstate(
          app,
          `INSERT INTO signoff_decision (request_id, edition_id, members_input_sha256, public_input_sha256, decision, signer_sub, tier, reason) VALUES ($1, $2, $3, $4, 'signed', 's', 2, 'holder')`,
          [req, ed, sha('p/members'), sha('p/public')],
        ),
      ).toBe(CHECK_VIOLATION);
    });
  });

  describe('TIERS', () => {
    it('runs no clock before the Member at Large is told', async () => {
      await seat('member-at-large', 'active');
      await seat('president', 'active');
      const req = await request(await edition());
      expect(await tiers(req)).toEqual([
        { tier: 1, reason: 'holder', barred: false, open: true, hours: 0 },
        { tier: 2, reason: null, barred: false, open: false, hours: null },
        { tier: 3, reason: null, barred: false, open: false, hours: null },
      ]);
    });

    it('opens T2 72 h after "told" and T3 72 h after T2, by the DB clock, with both seats filled', async () => {
      await seat('member-at-large', 'active');
      await seat('president', 'acting');
      const req = await request(await edition());
      await told(req, 71);
      expect((await tiers(req)).map((t) => [t.tier, t.open, t.hours])).toEqual([
        [1, true, 0],
        [2, false, 73],
        [3, false, 145],
      ]);
      await told(req, 73);
      expect((await tiers(req)).map((t) => [t.tier, t.open, t.reason])).toEqual([
        [1, true, 'holder'],
        [2, true, 'no_answer'],
        [3, false, 'no_answer'],
      ]);
      await told(req, 145);
      expect((await tiers(req)).map((t) => t.open)).toEqual([true, true, true]);
    });

    it('opens T2 at "told" when the Member at Large seat is vacant, and T3 72 h later with the President seated', async () => {
      await seat('member-at-large', 'vacant');
      await seat('president', 'active');
      const req = await request(await edition());
      await told(req, 1);
      expect((await tiers(req)).map((t) => [t.tier, t.open, t.reason])).toEqual([
        [1, true, 'holder'],
        [2, true, 'vacant'],
        [3, false, 'no_answer'],
      ]);
    });

    it('never opens T3 at minute 1 with only the President vacant (B3): T2 and T3 both wait 72 h', async () => {
      await seat('member-at-large', 'active');
      await seat('president', 'vacant');
      const req = await request(await edition());
      await told(req, 0);
      expect((await tiers(req)).map((t) => [t.tier, t.open, t.hours])).toEqual([
        [1, true, 0],
        [2, false, 73],
        [3, false, 73],
      ]);
      await told(req, 73);
      expect((await tiers(req)).map((t) => [t.tier, t.open, t.reason])).toEqual([
        [1, true, 'holder'],
        [2, true, 'no_answer'],
        [3, true, 'vacant'],
      ]);
    });

    it('reads a seat with no term, an inactive office, or a vacant term beside an active one as NOT vacant (S-3)', async () => {
      await seat('president', 'active');
      for (const setup of [
        () => seat('member-at-large'),
        () => seat('member-at-large', 'vacant', 'active'),
        async () => {
          await seat('member-at-large', 'vacant');
          await owner.query(`UPDATE office SET active = false WHERE slug = 'member-at-large'`);
        },
      ]) {
        await setup();
        const req = await request(await edition());
        await told(req, 1);
        expect((await tiers(req))[1], String(setup)).toMatchObject({ open: false, reason: 'no_answer' });
        await owner.query(`UPDATE office SET active = true WHERE slug = 'member-at-large'`);
      }
      await seat('member-at-large');
      expect((await one<{ s: string }>(app, `SELECT signoff_seat('member-at-large') AS s`)).s).toBe('none');
      await seat('member-at-large', 'vacant', 'active');
      expect((await one<{ s: string }>(app, `SELECT signoff_seat('member-at-large') AS s`)).s).toBe('filled');
    });

    it("opens T2 at once on the Member at Large's away (until a day not past) or stand-aside, told or not", async () => {
      await seat('member-at-large', 'active');
      await seat('president', 'active');
      for (const [kind, until, open] of [
        ['stood_aside', null, true],
        ['declared_away', '2999-01-01', true],
        ['declared_away', '2000-01-01', false],
      ] as const) {
        const ed = await edition();
        const req = await request(ed);
        await app.query(`INSERT INTO signoff_away (id, edition_id, kind, away_until, declared_by_sub) VALUES ($1, $2, $3, $4, 'made-up-mal')`, [randomUUID(), ed, kind, until]);
        expect((await tiers(req))[1], `${kind} ${String(until)}`).toMatchObject({ open, reason: open ? kind : null });
      }
    });

    it('bars every later tier from a pair an earlier tier sent back, in any request, unless that seat is vacant (B2)', async () => {
      await seat('member-at-large', 'active');
      await seat('president', 'active');
      const ed = await edition();
      const first = await request(ed);
      expect(await decide(first, ed, 'sent_back', 1, 'p', 'Made-up: wrong date')).toBe('ok');
      await close(first, 'sent_back');
      const again = await request(ed);
      await told(again, 200);
      expect((await tiers(again)).map((t) => [t.tier, t.open, t.barred])).toEqual([
        [1, true, false],
        [2, true, true],
        [3, true, true],
      ]);
      await seat('member-at-large', 'vacant');
      expect((await tiers(again)).map((t) => t.barred)).toEqual([false, false, false]);
      await seat('member-at-large', 'active');
      // Another pair is not barred.
      await close(again, 'superseded');
      const other = await request(ed, 'changed');
      await told(other, 200);
      expect((await tiers(other)).map((t) => t.barred)).toEqual([false, false, false]);
    });
  });

  describe('PUBLISH', () => {
    it('publishes a frozen, signed issue: both files, published, one 0016 row per copy', async () => {
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public)).toBe('ok');
      expect(await hosted(r.ed)).toEqual({ status: 'published', public_pdf_file_id: r.public, members_pdf_file_id: r.members });
      expect(await ledger(r.public)).toEqual([{ audience: 'public', served: true, open: true }]);
      expect(await ledger(r.members)).toEqual([{ audience: 'members', served: true, open: true }]);
      expect(await publish(r.ed, r.members, r.public)).toBe(NOT_IN_STATE);
    });

    it('refuses while an older final of the edition is still queued, even with a newer one of its copy stored (S-2)', async () => {
      const { ed } = await frozenSigned();
      const older = await queue(ed, 'public', 'older, still being made');
      await claimJob(older);
      const members = await final(ed, 'members');
      const pub = await final(ed, 'public');
      expect(await publish(ed, members, pub)).toBe(NOT_IN_STATE);
      expect((await hosted(ed)).status).toBe('proof');
    });

    it('refuses a caller outside the Webmaster and the Admin, by its groups', async () => {
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public, ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'])).toBe(NOT_PERMITTED);
      expect(await publish(r.ed, r.members, r.public, ['nwfl-admin'])).toBe('ok');
    });

    it('refuses an open edition, a queued final, a send-back, a superseded sign-off, another pair, and finals not ready', async () => {
      const open = await edition();
      expect(await publish(open, null, null)).toBe(NOT_IN_STATE);

      const queued = await ready();
      await queue(queued.ed, 'public', 'later');
      expect(await publish(queued.ed, queued.members, queued.public)).toBe(NOT_IN_STATE);

      const sent = await edition();
      const req = await request(sent);
      expect(await decide(req, sent, 'sent_back', 1, 'p', 'Made-up no')).toBe('ok');
      await close(req, 'sent_back');
      expect(await freezePinned(sent)).toBe(NOT_IN_STATE);
      await freezeBare(sent);
      expect(await publish(sent, await final(sent, 'members'), await final(sent, 'public'))).toBe(NOT_IN_STATE);

      // A signed request superseded by a newer one (asked again while open) is never pinned.
      const superseded = await edition();
      const first = await request(superseded);
      expect(await decide(first, superseded, 'signed')).toBe('ok');
      await close(first, 'superseded');
      await request(superseded, 'p', 'made-up-admin');
      expect(await freezePinned(superseded)).toBe(NOT_IN_STATE);
      await freezeBare(superseded);
      expect(await publish(superseded, await final(superseded, 'members'), await final(superseded, 'public'))).toBe(NOT_IN_STATE);

      const otherPair = await edition();
      const signed = await request(otherPair, 'signed pair');
      expect(await decide(signed, otherPair, 'signed', 1, 'signed pair')).toBe('ok');
      await close(signed, 'signed');
      expect(await freezePinned(otherPair, 'frozen pair')).toBe(NOT_IN_STATE);
      await freezeBare(otherPair, 'frozen pair');
      expect(await publish(otherPair, await final(otherPair, 'members'), await final(otherPair, 'public'))).toBe(NOT_IN_STATE);

      const notReady = await ready();
      expect(await publish(notReady.ed, notReady.members, notReady.members)).toBe(NOT_IN_STATE);
      expect(await publish(notReady.ed, notReady.public, notReady.public)).toBe(NOT_IN_STATE);
      const refused = await queue(notReady.ed, 'public', 'refused');
      expect(await finish(refused, await claimJob(refused), null, 'gate')).toBe(true);
      expect(await publish(notReady.ed, notReady.members, notReady.public)).toBe(NOT_IN_STATE);
      for (const ed of [open, queued.ed, sent, superseded, otherPair, notReady.ed]) expect((await hosted(ed)).public_pdf_file_id).toBeNull();
    });
  });

  describe('PIN (S-1, fix round 1)', () => {
    it('pins the signed request at the freeze, once; the app role can neither unpin nor re-point it, nor rewrite the frozen pair', async () => {
      const { ed, req } = await frozenSigned();
      expect(await one(owner, `SELECT signoff_request_id, frozen_members_input_sha256 = $2 AS m FROM edition WHERE id = $1`, [ed, sha('p/members')])).toEqual({ signoff_request_id: req, m: true });
      expect(await sqlstate(app, `UPDATE edition SET signoff_request_id = NULL WHERE id = $1`, [ed])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE edition SET frozen_members_input_sha256 = $2 WHERE id = $1`, [ed, sha('other')])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE edition SET frozen_public_input_sha256 = $2 WHERE id = $1`, [ed, sha('other')])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `SELECT edition_freeze_signoff($1, $2, $3)`, [ed, sha('p/members'), sha('p/public')])).toBe(NOT_IN_STATE);
      expect(await sqlstate(worker, `SELECT edition_freeze_signoff($1, $2, $3)`, [ed, sha('p/members'), sha('p/public')])).toBe(NOT_PERMITTED);
      const { rows } = await owner.query(
        `SELECT has_function_privilege('public', 'edition_freeze_signoff(uuid, bytea, bytea)', 'EXECUTE') AS public, (SELECT prosecdef FROM pg_proc WHERE proname = 'edition_freeze_signoff') AS definer`,
      );
      expect(rows[0]).toEqual({ public: false, definer: true });
    });

    it('pins nothing on an open edition, an unsigned one, or a pair other than the one signed', async () => {
      const open = await edition();
      expect(await sqlstate(app, `SELECT edition_freeze_signoff($1, $2, $3)`, [open, sha('p/members'), sha('p/public')])).toBe(NOT_IN_STATE);
      const unsigned = await edition();
      await request(unsigned);
      expect(await freezePinned(unsigned)).toBe(NOT_IN_STATE);
      expect(await one(owner, `SELECT signoff_request_id FROM edition WHERE id = $1`, [unsigned])).toEqual({ signoff_request_id: null });
    });

    it('sets the pin and the frozen pair once: neither the app role nor the worker may UPDATE them (A35 B-2 (2))', async () => {
      const { rows } = await owner.query(
        `SELECT r.role, c.col, has_column_privilege(r.role, 'edition', c.col, 'UPDATE') AS upd, has_column_privilege(r.role, 'edition', c.col, 'INSERT') AS ins
           FROM unnest(ARRAY['nwfl', 'nwfl_worker']) r(role), unnest(ARRAY['signoff_request_id', 'frozen_members_input_sha256', 'frozen_public_input_sha256', 'published_at', 'public_pdf_file_id', 'members_pdf_file_id']) c(col)
          WHERE has_column_privilege(r.role, 'edition', c.col, 'UPDATE') OR has_column_privilege(r.role, 'edition', c.col, 'INSERT')`,
      );
      expect(rows).toEqual([]);
      // A38: frozen_at too: only the freeze's pin sets it (with the pin, in the freeze's transaction).
      const frozenAt = await owner.query(`SELECT has_column_privilege('nwfl', 'edition', 'frozen_at', 'UPDATE') AS app, has_column_privilege('nwfl_worker', 'edition', 'frozen_at', 'UPDATE') AS worker`);
      expect(frozenAt.rows[0]).toEqual({ app: false, worker: false });
      const { ed } = await frozenSigned();
      expect(await one(owner, `SELECT frozen_at IS NOT NULL AS dated FROM edition WHERE id = $1`, [ed])).toEqual({ dated: true });
      expect(await sqlstate(app, `UPDATE edition SET frozen_at = now() WHERE id = $1`, [ed])).toBe(NOT_PERMITTED);
      const again = await edition();
      const req = await request(again);
      expect(await decide(req, again, 'signed')).toBe('ok');
      await close(req, 'signed');
      // The pin of one edition is refused for another (the key names the edition too).
      expect(await sqlstate(owner, `UPDATE edition SET signoff_request_id = $2 WHERE id = $1`, [ed, req])).toBe('23503');
    });

    it('takes no request, decision or away, and changes no request, for an edition that is not open (probe P12)', async () => {
      const { ed, req } = await frozenSigned();
      const late = await edition();
      const waiting = await request(late);
      await freezeBare(late);
      expect(await sqlstate(app, `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $4, 'made-up')`, [randomUUID(), ed, sha('p/members'), sha('p/public')])).toBe(NOT_PERMITTED);
      expect(await decide(waiting, late, 'signed')).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `INSERT INTO signoff_away (id, edition_id, kind, declared_by_sub) VALUES ($1, $2, 'stood_aside', 'made-up')`, [randomUUID(), ed])).toBe(NOT_PERMITTED);
      const changed = await app.query(`UPDATE signoff_request SET status = 'superseded', closed_at = now() WHERE id = $1`, [req]);
      expect(changed.rowCount).toBe(0);
      expect(await one(owner, `SELECT status FROM signoff_request WHERE id = $1`, [req])).toEqual({ status: 'signed' });
      // The owner too: the tables are forced.
      expect(await sqlstate(owner, `INSERT INTO signoff_request (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) VALUES ($1, $2, $3, $4, 'made-up')`, [randomUUID(), ed, sha('p/members'), sha('p/public')])).toBe(NOT_PERMITTED);
    });

    it('publishes under the pinned request only: unpinned, or pinned to a pair other than the frozen one, it is refused', async () => {
      const r = await ready();
      await owner.query(`UPDATE edition SET signoff_request_id = NULL WHERE id = $1`, [r.ed]);
      expect(await publish(r.ed, r.members, r.public)).toBe(NOT_IN_STATE);
      // Only the owner (nwfl_migrator, A35's owner exception: migrations) can move the frozen pair under a pin; Publish
      // still compares them (C05).
      const moved = await ready();
      await owner.query(`UPDATE edition SET frozen_public_input_sha256 = $2 WHERE id = $1`, [moved.ed, sha('moved')]);
      expect(await publish(moved.ed, moved.members, moved.public)).toBe(NOT_IN_STATE);
    });
  });

  describe('GUARD (A35 S-10, A36)', () => {
    const loaderShaped = async (client: pg.Client): Promise<void> => {
      // The issue loader (MLOGIN S3) stores an issue as a document item with its PDFs on the version; no edition row.
      const office = (await client.query<{ id: string }>(`INSERT INTO office (slug, title, kind) VALUES ('loader-office', 'Loader office', 'appointed') RETURNING id`)).rows[0]?.id;
      const item = (await client.query<{ id: string }>(`INSERT INTO content_item (slug, kind, office_id) VALUES ('pensa-mensa-2026-12', 'document', $1) RETURNING id`, [office])).rows[0]?.id;
      const version = (
        await client.query<{ id: string }>(
          `INSERT INTO content_version (item_id, n, title, visibility, created_by_sub, acting_office_id, target_website, target_newsletter, target_email)
           VALUES ($1, 1, 'December 2026-January 2027', 'public', 'system:issue-loader', $2, true, false, false) RETURNING id`,
          [item, office],
        )
      ).rows[0]?.id;
      await client.query(
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, 'loaded.pdf', 'loaded.pdf', 'application/pdf', 10, sha256('loaded'), 'public')`,
        [version],
      );
      // And an edition published before 0042 by hand (a hosted PDF, never frozen by the site).
      await client.query(`INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2018-03', 'Made-up hosted issue', 'regular', '2018-03-01', '2018-03-31', 'published')`);
    };
    const below = async (name: string, seed: (client: pg.Client) => Promise<void>): Promise<{ code: number; stderr: string; db: string }> => {
      const db = await freshDatabase(name);
      const first = await migrate(db, await treeBelow(`${db}-below`, 42));
      if (first.code !== 0) throw new Error(`migrate below 0042 failed: ${first.stderr}`);
      const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
      await client.connect();
      try {
        await seed(client);
      } finally {
        await client.end();
      }
      return { ...(await migrate(db)), db };
    };

    it('applies over loader-made issues and an edition published by hand, never frozen by the site', async () => {
      const run = await below('nwfl_sign0042_loaded', loaderShaped);
      expect([run.code, run.stderr]).toEqual([0, expect.not.stringContaining('ERROR') as unknown]);
      await dropDatabase(run.db);
    }, 180_000);

    it('refuses to apply over an edition frozen through the site without a sign-off, naming only the count', async () => {
      const run = await below('nwfl_sign0042_stranded', async (client) => {
        await loaderShaped(client);
        await client.query(`INSERT INTO edition (slug, title, kind, period_start, period_end, status, frozen_at) VALUES ('2033-11', 'Made-up canary frozen issue', 'regular', '2033-11-01', '2033-11-30', 'proof', now())`);
        await client.query(
          `INSERT INTO edition (slug, title, kind, period_start, period_end, status, frozen_public_input_sha256) VALUES ('2033-12', 'Made-up canary hashed issue', 'regular', '2033-12-01', '2033-12-31', 'published', sha256('x'))`,
        );
      });
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain('0042 refuses to apply: 2 editions were frozen through the site with no sign-off');
      expect(run.stderr).not.toMatch(/canary|2033-1|[0-9a-f]{8}-[0-9a-f]{4}-/);
      const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, run.db) });
      await client.connect();
      try {
        expect((await client.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE filename LIKE '0042_%'`)).rows).toEqual([{ n: 0 }]);
      } finally {
        await client.end();
      }
      await dropDatabase(run.db);
    }, 180_000);
  });

  describe('PUBLISHED (N-12, fix round 1)', () => {
    it('reaches published only through edition_publish; the app role cannot insert the file columns', async () => {
      expect(
        await sqlstate(app, `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2034-99', 'Made-up', 'regular', '2034-01-01', '2034-01-31', 'published')`),
      ).toBe(CHECK_VIOLATION);
      const ed = await edition();
      expect(await sqlstate(app, `UPDATE edition SET status = 'published' WHERE id = $1`, [ed])).toBe(CHECK_VIOLATION);
      expect(await sqlstate(app, `UPDATE edition SET published_at = now() WHERE id = $1`, [ed])).toBe(NOT_PERMITTED);
      for (const column of ['public_pdf_file_id', 'members_pdf_file_id', 'published_at', 'signoff_request_id', 'frozen_members_input_sha256']) {
        expect(await sqlstate(app, `INSERT INTO edition (slug, title, kind, period_start, period_end, ${column}) VALUES ('2034-98', 'Made-up', 'regular', '2034-01-01', '2034-01-31', NULL)`), column).toBe(NOT_PERMITTED);
      }
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public)).toBe('ok');
      expect(await one(owner, `SELECT status, published_at IS NOT NULL AS dated FROM edition WHERE id = $1`, [r.ed])).toEqual({ status: 'published', dated: true });
    });
  });

  describe('LET GO (N-5, fix round 1)', () => {
    const signoffJob = async (ed: string, input: string): Promise<string> => {
      const id = randomUUID();
      await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'signoff', 'members', $3)`, [id, ed, sha(input)]);
      await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds) VALUES ($1, '{}', 1)`, [id]);
      expect(await finish(id, await claimJob(id), Buffer.from('%PDF-1.7 signoff'))).toBe(true);
      return id;
    };
    const letGo = async (job: string, now: string): Promise<boolean> => (await one<{ gone: boolean }>(app, `SELECT render_job_let_go($1, $2) AS gone`, [job, sha(now)])).gone;
    const kept = async (job: string): Promise<boolean> => (await one<{ kept: boolean }>(owner, `SELECT pdf IS NOT NULL AS kept FROM render_payload WHERE job_id = $1`, [job])).kept;

    it("keeps an open edition's sign-off proofs, stale or not (RS-1), and lets go any of a frozen one; never a final", async () => {
      const ed = await edition();
      const current = await signoffJob(ed, 'pair now');
      expect(await letGo(current, 'pair now')).toBe(false);
      expect(await kept(current)).toBe(true);
      expect(await letGo(current, 'pair later')).toBe(false);
      expect(await kept(current)).toBe(true);
      const frozen = await signoffJob(ed, 'pair frozen');
      await freezeBare(ed);
      expect(await letGo(frozen, 'pair frozen')).toBe(true);
      const r = await ready();
      const finalJob = (await one<{ id: string }>(owner, `SELECT id FROM render_job WHERE file_id = $1`, [r.public])).id;
      expect(await letGo(finalJob, 'anything')).toBe(false);
    });
  });

  describe('FINISH (A26 S8)', () => {
    it('before Publish stores a final and points nothing', async () => {
      const r = await ready();
      expect(await hosted(r.ed)).toEqual({ status: 'proof', public_pdf_file_id: null, members_pdf_file_id: null });
      expect(await ledger(r.public)).toEqual([]);
    });

    it('after Publish re-points each copy to its newer final, with 0016 rows for the new file and the old', async () => {
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public)).toBe('ok');
      const pub = await final(r.ed, 'public', 'tightened');
      const mem = await final(r.ed, 'members', 'tightened');
      expect(await hosted(r.ed)).toEqual({ status: 'published', public_pdf_file_id: pub, members_pdf_file_id: mem });
      expect(await ledger(r.public)).toEqual([
        { audience: 'public', served: true, open: false },
        { audience: 'public', served: false, open: true },
      ]);
      expect(await ledger(pub)).toEqual([{ audience: 'public', served: true, open: true }]);
      expect(await ledger(mem)).toEqual([{ audience: 'members', served: true, open: true }]);
    });

    it('withdraws the hosted copy when the gate refuses its re-render after Publish (N-12)', async () => {
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public)).toBe('ok');
      const job = await queue(r.ed, 'public', 'gate refuses');
      expect(await finish(job, await claimJob(job), null, 'gate')).toBe(true);
      expect(await hosted(r.ed)).toEqual({ status: 'published', public_pdf_file_id: null, members_pdf_file_id: r.members });
      expect(await ledger(r.public)).toEqual([
        { audience: 'public', served: true, open: false },
        { audience: 'public', served: false, open: true },
      ]);
    });

    it('leaves the hosted copy to a newer final when an older one finishes last, and to a refusal that is not the gate', async () => {
      const r = await ready();
      expect(await publish(r.ed, r.members, r.public)).toBe('ok');
      const older = await queue(r.ed, 'public', 'older');
      const olderClaim = await claimJob(older);
      const newer = await final(r.ed, 'public', 'newer');
      expect(await finish(older, olderClaim, Buffer.from('%PDF-1.7 older'))).toBe(true);
      expect((await hosted(r.ed)).public_pdf_file_id).toBe(newer);
      const busy = await queue(r.ed, 'public', 'busy');
      expect(await finish(busy, await claimJob(busy), null, 'unavailable')).toBe(true);
      expect((await hosted(r.ed)).public_pdf_file_id).toBe(newer);
    });
  });
});
