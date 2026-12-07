// NEWS-RENDER R5b-1 (0041): the stored final PDFs. Exercised as the APPLICATION role, the WORKER role and the owner.
//   AS WRITTEN  the F3 note in its header; lock_timeout first; no trigger, rule, domain, key action or new default;
//               nothing in it writes edition.public_pdf_file_id (R5b-2's Publish does).
//   APPLY       0041 applies fresh and on top of the tree below it, recorded once; it adds no table (the finals are
//               render_job rows of kind 'final', their bytes in render_payload, already LISTED: RLS forced).
//   KINDS       a job is a proof or a final; a final may be refused by the PDF gate ('gate') or superseded.
//   QUOTES      a job's gate quotes (what the copy must not print) are queued with it, read by the worker only
//               under its claim, and let go when the job ends, as its input is.
//   SUPERSEDE   a queued job that a newer queued job of the same edition, kind and copy, built from another input,
//               replaces is refused 'superseded' at the next claim and never rendered (A23 N-3).
//   CLAIM       a final is claimed once under racing claims.
//   KEEP        only the newest done final per edition and copy keeps its bytes (proofs keep 3).
//   FILE (A25)  each done final is a stored_file of its edition (its copy's audience, role primary, its size and
//               sha256), named on its job (render_job.file_id, NO ACTION); a proof or a refused final is none;
//               nothing sets edition.public_pdf_file_id.
//   LET GO      render_job_let_go (the app role's): clears the bytes of a done job of a FROZEN edition whose input
//               hash is not the one given (a withheld final, an out-of-date proof: A21.5, A23 N-4); never an open
//               edition's, never one still current; the worker cannot call it.
// Every subject and value here is made up.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0041_final_pdfs.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const NOT_PERMITTED = '42501';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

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

describe('0041 as written', () => {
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
    expect(header).toMatch(/[Nn]o (new )?table/);
    expect(header).toMatch(/LISTED/);
    expect(header).toMatch(/public_pdf_file_id/);
    expect(header).toMatch(/stored_file/);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain, table, key action, and only a constant default', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|PROCEDURE)/i);
    expect(body).not.toMatch(/CREATE\s+TABLE/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
    expect(body.match(/DEFAULT\s+('[^']*'|[a-z_]+\(\)|\d+|false|true)/gi)?.map((d) => d.trim())).toEqual(["DEFAULT false", "DEFAULT '{}'"]);
  });

  it('never writes edition.public_pdf_file_id, in its statements or its functions', () => {
    const statements = sql().replace(/--[^\n]*/g, '');
    expect(statements).not.toMatch(/public_pdf_file_id/);
  });
});

describe.skipIf(!live)('schema after NEWS-RENDER R5b-1 (0041)', () => {
  let fresh: string;
  let upgraded: string;
  let app: pg.Pool;
  let worker: pg.Pool;
  let owner: pg.Client;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (status = 'collecting'): Promise<string> => {
    n += 1;
    const { id } = await one<{ id: string }>(
      app,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 41, $2, 'Made-up issue', 'regular', '2033-02-01', '2033-03-31', 'collecting') RETURNING id`,
      [`2033-${String(n).padStart(2, '0')}`, n],
    );
    if (status !== 'collecting') {
      await owner.query(`UPDATE edition SET status = $2, frozen_at = now(), published_at = CASE WHEN $2 = 'published' THEN now() END WHERE id = $1`, [id, status]);
    }
    return id;
  };
  const sha = (value: string): Buffer => createHash('sha256').update(value).digest();
  /** A queued job with its payload, as the API queues it. */
  const queue = async (editionId: string, options: { kind?: string; audience?: string; input?: string; quotes?: string[] } = {}): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, $3, $4, $5)`, [id, editionId, options.kind ?? 'final', options.audience ?? 'members', sha(options.input ?? 'x')]);
    await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds, quotes) VALUES ($1, $2, 4070908800, $3)`, [id, JSON.stringify({ schema: 'issue-render/1', title: 'Made-up' }), options.quotes ?? []]);
    return id;
  };
  const claim = (lease = 60): Promise<{ job_id: string; claim: string; attempts: number } | undefined> =>
    worker.query<{ job_id: string; claim: string; attempts: number }>(`SELECT job_id, claim, attempts FROM render_job_claim($1)`, [lease]).then((r) => r.rows[0]);
  const finish = (job: string, held: string, pdf: Buffer | null, pages: number | null, refusal: string | null = null): Promise<boolean> =>
    worker.query<{ done: boolean }>(`SELECT render_job_finish($1, $2, $3, $4, '[]', $5) AS done`, [job, held, pdf, pages, refusal]).then((r) => r.rows[0]?.done === true);
  /** Ends every queued job (refused 'input'), so a test starts from an empty queue. */
  const drain = async (): Promise<void> => {
    for (let got = await claim(); got !== undefined; got = await claim()) await finish(got.job_id, got.claim, null, null, 'input');
  };
  /** Claims until `job` is the one held (other jobs are finished refused on the way). */
  const claimJob = async (job: string): Promise<{ claim: string; attempts: number }> => {
    for (let i = 0; i < 50; i++) {
      const got = await claim();
      if (got === undefined) break;
      if (got.job_id === job) return got;
      await finish(got.job_id, got.claim, null, null, 'input');
    }
    throw new Error('the job was never claimed');
  };
  const done = async (job: string, bytes: string): Promise<void> => {
    const held = await claimJob(job);
    expect(await finish(job, held.claim, Buffer.from(`%PDF-1.7 ${bytes}`), 1)).toBe(true);
  };
  const kept = async (jobs: string[]): Promise<boolean[]> => {
    const { rows } = await owner.query<{ job_id: string; kept: boolean }>(`SELECT job_id, pdf IS NOT NULL AS kept FROM render_payload WHERE job_id = ANY($1)`, [jobs]);
    const of = new Map(rows.map((r) => [r.job_id, r.kept]));
    return jobs.map((j) => of.get(j) as boolean);
  };

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_final0041_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`fresh migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_final0041_up');
    const before = await migrate(upgraded, await treeBelow(`${upgraded}-below`, 41));
    if (before.code !== 0) throw new Error(`migrate below 0041 failed: ${before.stderr}`);
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate to 0041 failed: ${up.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    worker = new pg.Pool({ connectionString: urlFor(WORKER, WORKER_PW, upgraded), max: 8 });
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
    it('applies fresh and on top of the tree below it, recorded once, and adds no table', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE filename LIKE '0041_%'`);
          expect(rows.map((r) => r.filename)).toEqual([FILE]);
        } finally {
          await client.end();
        }
      }
      // R5b-2: compared as the tree stood with 0041 its newest file (below 0042), so a later file's tables do not count.
      const below = await freshDatabase('nwfl_final0041_below');
      const at = await freshDatabase('nwfl_final0041_at');
      try {
        expect((await migrate(below, await treeBelow(`${below}-tree`, 41))).code).toBe(0);
        expect((await migrate(at, await treeBelow(`${at}-tree`, 42))).code).toBe(0);
        const tables = async (client: pg.Client | pg.Pool): Promise<string[]> =>
          (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, below) });
        const withIt = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, at) });
        await client.connect();
        await withIt.connect();
        try {
          expect(await tables(withIt)).toEqual(await tables(client));
        } finally {
          await client.end();
          await withIt.end();
        }
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${below}-* /tmp/${at}-*`]);
        await dropDatabase(below);
        await dropDatabase(at);
      }
      // The finals' bytes and quotes live in render_payload: RLS enabled and forced, 0037's one policy.
      expect(await one(owner, `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'render_payload'`)).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }, 180_000);
  });

  describe('KINDS', () => {
    it('takes a proof or a final, and nothing else', async () => {
      const ed = await edition();
      for (const kind of ['proof', 'final']) {
        expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, $3, 'public', sha256('k'))`, [randomUUID(), ed, kind])).toBe('ok');
      }
      expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'publish', 'public', sha256('k'))`, [randomUUID(), ed])).toBe(CHECK_VIOLATION);
    });

    it('ends a final refused by the gate, with its audit row naming the kind', async () => {
      await drain();
      const ed = await edition('proof');
      const job = await queue(ed, { audience: 'public' });
      const held = await claimJob(job);
      expect(await finish(job, held.claim, null, null, 'gate')).toBe(true);
      expect(await one(owner, `SELECT status, refusal FROM render_job WHERE id = $1`, [job])).toEqual({ status: 'refused', refusal: 'gate' });
      const audit = await one<{ payload: Record<string, unknown> }>(owner, `SELECT payload FROM audit_event WHERE action = 'render' AND payload ->> 'job' = $1`, [job]);
      expect(audit.payload).toEqual({ job, kind: 'final', audience: 'public', pages: null, size_bytes: null, sha256: null, refusal: 'gate' });
    });
  });

  describe('QUOTES', () => {
    it('are queued with the job by the app role, which cannot read them back; the worker reads them only under its claim', async () => {
      await drain();
      const ed = await edition('proof');
      const job = await queue(ed, { audience: 'public', quotes: ['Made-up members passage'] });
      expect(await sqlstate(app, `SELECT quotes FROM render_payload WHERE job_id = $1`, [job])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `UPDATE render_payload SET quotes = '{}' WHERE job_id = $1`, [job])).toBe(NOT_PERMITTED);
      const held = await claimJob(job);
      expect((await worker.query(`SELECT kind, audience, quotes FROM render_job_input($1, $2)`, [job, held.claim])).rows).toEqual([{ kind: 'final', audience: 'public', quotes: ['Made-up members passage'] }]);
      expect(await sqlstate(worker, `SELECT * FROM render_job_input($1, $2)`, [job, randomUUID()])).toBe(NOT_PERMITTED);
      expect(await finish(job, held.claim, Buffer.from('%PDF-1.7 q'), 1)).toBe(true);
      expect(await one(owner, `SELECT quotes FROM render_payload WHERE job_id = $1`, [job])).toEqual({ quotes: [] });
    });

    it('are at most 4096, refused by a CHECK with no DETAIL (the table is forced)', async () => {
      const ed = await edition();
      const job = randomUUID();
      await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'final', 'public', sha256('q'))`, [job, ed]);
      try {
        await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds, quotes) VALUES ($1, '{}', 1, $2)`, [job, Array.from({ length: 4097 }, (_, i) => `Made-up canary ${i}`)]);
        expect.unreachable();
      } catch (error) {
        const e = error as { code?: string; constraint?: string; detail?: string };
        expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'render_payload_quotes', undefined]);
      }
    });
  });

  describe('SUPERSEDE (A23 N-3)', () => {
    it('refuses an older queued job of the same edition, kind and copy built from another input, and claims only the newest', async () => {
      await drain();
      const ed = await edition('proof');
      const old = await queue(ed, { input: 'before the mark' });
      const same = await queue(ed, { kind: 'proof', input: 'before the mark' });
      const other = await queue(ed, { audience: 'public', input: 'before the mark' });
      const newer = await queue(ed, { input: 'after the mark' });
      const claimed: string[] = [];
      for (let got = await claim(); got !== undefined; got = await claim()) {
        claimed.push(got.job_id);
        await finish(got.job_id, got.claim, null, null, 'input');
      }
      expect(claimed.sort()).toEqual([same, other, newer].sort());
      expect(await one(owner, `SELECT status, refusal, attempts, finished_at IS NOT NULL AS over FROM render_job WHERE id = $1`, [old])).toEqual({ status: 'refused', refusal: 'superseded', attempts: 0, over: true });
      expect(await one(owner, `SELECT input, quotes, pdf FROM render_payload WHERE job_id = $1`, [old])).toEqual({ input: {}, quotes: [], pdf: null });
    });

    it('leaves queued jobs built from the same input alone', async () => {
      await drain();
      const ed = await edition('proof');
      const jobs = [await queue(ed, { input: 'same' }), await queue(ed, { input: 'same' })];
      const claimed: string[] = [];
      for (let got = await claim(); got !== undefined; got = await claim()) {
        claimed.push(got.job_id);
        await finish(got.job_id, got.claim, null, null, 'input');
      }
      expect(claimed.sort()).toEqual([...jobs].sort());
    });
  });

  describe('CLAIM', () => {
    it('claims each final once under 20 rounds of 12 racing claims', async () => {
      await drain();
      let doubles = 0;
      for (let round = 0; round < 20; round++) {
        const jobs = await Promise.all(Array.from({ length: 4 }, async () => queue(await edition('proof'), { input: `round ${round}` })));
        const held = (await Promise.all(Array.from({ length: 12 }, () => claim()))).filter((r) => r !== undefined);
        const ids = held.map((h) => h.job_id);
        doubles += ids.length - new Set(ids).size;
        expect(ids.sort(), `round ${round}`).toEqual([...jobs].sort());
        for (const h of held) await finish(h.job_id, h.claim, null, null, 'input');
      }
      expect(doubles).toBe(0);
    }, 120_000);
  });

  describe('KEEP', () => {
    it('keeps the bytes of the newest done final per edition and copy only; proofs keep 3', async () => {
      await drain();
      const ed = await edition('proof');
      const finals: string[] = [];
      for (let i = 0; i < 3; i++) {
        const job = await queue(ed, { input: `final ${i}` });
        await done(job, `final ${i}`);
        finals.push(job);
      }
      const pub = await queue(ed, { audience: 'public' });
      await done(pub, 'public final');
      const proofs: string[] = [];
      for (let i = 0; i < 3; i++) {
        const job = await queue(ed, { kind: 'proof' });
        await done(job, `proof ${i}`);
        proofs.push(job);
      }
      expect(await kept(finals)).toEqual([false, false, true]);
      expect(await kept([pub])).toEqual([true]);
      expect(await kept(proofs)).toEqual([true, true, true]);
    });

    // Fix round 1, B-2 and N-2: the newest final is the one queued last, not the one finished last.
    it('never lets a stale final that finishes last take the place of a newer one stored before it', async () => {
      await drain();
      const ed = await edition('proof');
      const stale = await queue(ed, { input: 'before the takedown' });
      const held = await claimJob(stale);
      const newer = await queue(ed, { input: 'after the takedown' });
      await done(newer, 'newer');
      expect(await finish(stale, held.claim, Buffer.from('%PDF-1.7 stale'), 1)).toBe(true);
      expect(await kept([stale, newer])).toEqual([false, true]);
    });
  });

  describe('NAME (fix round 1, B-3)', () => {
    it('names a final’s file within the filename CHECK for any slug the slug CHECK allows: the longest -xtra-<digits> ones', async () => {
      await drain();
      for (const digits of [190, 5000]) {
        const slug = `2051-02-xtra-${'9'.repeat(digits)}`;
        const { id } = await one<{ id: string }>(
          app,
          `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 41, 99, 'Made-up issue', 'xtra', '2051-02-01', '2051-02-28', 'collecting') RETURNING id`,
          [slug],
        );
        await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [id]);
        const job = await queue(id, { audience: 'public' });
        await done(job, `long slug ${digits}`);
        const file = await one<{ filename: string }>(owner, `SELECT f.filename FROM stored_file f JOIN render_job j ON j.file_id = f.id WHERE j.id = $1`, [job]);
        expect(file.filename.length).toBeLessThanOrEqual(200);
        expect(file.filename).toMatch(/^2051-02-xtra-9+-public\.pdf$/);
      }
    });
  });

  describe('ASKED (fix round 1, B-3)', () => {
    it('lets the app role queue a final the Editor asked for again (asked = true); a job is not asked by default', async () => {
      const ed = await edition('proof');
      const id = randomUUID();
      expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience, input_sha256, asked) VALUES ($1, $2, 'final', 'public', sha256('a'), true)`, [id, ed])).toBe('ok');
      expect(await one(owner, `SELECT asked FROM render_job WHERE id = $1`, [id])).toEqual({ asked: true });
      expect(await one(owner, `SELECT asked FROM render_job WHERE id = $1`, [await queue(ed)])).toEqual({ asked: false });
      expect(await sqlstate(app, `UPDATE render_job SET asked = false WHERE id = $1`, [id])).toBe(NOT_PERMITTED);
    });
  });

  describe('FILE (A25)', () => {
    const fileOf = (job: string) =>
      one<{ file_id: string | null }>(owner, `SELECT file_id FROM render_job WHERE id = $1`, [job]).then((r) => r.file_id);

    it('makes each done final a stored_file of its edition, of its copy’s audience, named on its job; nothing else', async () => {
      await drain();
      const ed = await edition('proof');
      const { slug } = await one<{ slug: string }>(owner, `SELECT slug FROM edition WHERE id = $1`, [ed]);
      const members = await queue(ed);
      await done(members, 'members final');
      const pub = await queue(ed, { audience: 'public' });
      await done(pub, 'public final');
      for (const [job, audience, bytes] of [[members, 'members', 'members final'], [pub, 'public', 'public final']] as const) {
        const file = await fileOf(job);
        const pdf = Buffer.from(`%PDF-1.7 ${bytes}`);
        expect(await one(owner, `SELECT edition_id, version_id, audience, role, mime_type, size_bytes::int AS size, sha256, filename, object_key, public_copy_of FROM stored_file WHERE id = $1`, [file])).toEqual({
          edition_id: ed,
          version_id: null,
          audience,
          role: 'primary',
          mime_type: 'application/pdf',
          size: pdf.length,
          sha256: sha(pdf.toString()),
          filename: `${slug}-${audience}.pdf`,
          object_key: `render-final/${job}`,
          public_copy_of: null,
        });
      }
      const audit = await one<{ payload: Record<string, unknown> }>(owner, `SELECT payload FROM audit_event WHERE action = 'render' AND payload ->> 'job' = $1`, [pub]);
      expect(audit.payload['file']).toBe(await fileOf(pub));
      const proof = await queue(ed, { kind: 'proof' });
      await done(proof, 'proof');
      const refused = await queue(ed, { input: 'refused' });
      const held = await claimJob(refused);
      expect(await finish(refused, held.claim, null, null, 'gate')).toBe(true);
      expect([await fileOf(proof), await fileOf(refused)]).toEqual([null, null]);
      expect(await one(owner, `SELECT count(*)::int AS n FROM stored_file WHERE edition_id = $1`, [ed])).toEqual({ n: 2 });
      // R5b-2's Publish points public_pdf_file_id at a stored public final; nothing here does.
      expect(await one(owner, `SELECT public_pdf_file_id FROM edition WHERE id = $1`, [ed])).toEqual({ public_pdf_file_id: null });
    });

    it('keeps the file row of a final whose bytes were replaced; the app role cannot name a file on a job', async () => {
      await drain();
      const ed = await edition('proof');
      const first = await queue(ed, { input: 'first' });
      await done(first, 'first');
      const second = await queue(ed, { input: 'second' });
      await done(second, 'second');
      expect(await kept([first, second])).toEqual([false, true]);
      expect(await fileOf(first)).not.toBeNull();
      expect(await fileOf(second)).not.toBe(await fileOf(first));
      expect(await sqlstate(app, `UPDATE render_job SET file_id = NULL WHERE id = $1`, [second])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `INSERT INTO render_job (id, edition_id, kind, audience, input_sha256, file_id) VALUES ($1, $2, 'final', 'public', sha256('f'), $3)`, [randomUUID(), ed, await fileOf(first)])).toBe(NOT_PERMITTED);
      // Only a done final names a file (the owner, past every grant, is held by the CHECK).
      expect(await sqlstate(owner, `UPDATE render_job SET file_id = $1 WHERE id = (SELECT id FROM render_job WHERE kind = 'proof' LIMIT 1)`, [await fileOf(first)])).toBe(CHECK_VIOLATION);
    });

    it('gives the new key NO ACTION both ways', async () => {
      expect(await one(owner, `SELECT confdeltype::text AS del, confupdtype::text AS upd, confrelid::regclass::text AS target FROM pg_constraint WHERE contype = 'f' AND conrelid = 'render_job'::regclass AND conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'render_job'::regclass AND attname = 'file_id')]`)).toEqual({ del: 'a', upd: 'a', target: 'stored_file' });
    });
  });

  describe('LET GO (A21.5, A23 N-4)', () => {
    const letGo = (client: pg.Pool | pg.Client, job: string, now: Buffer): Promise<boolean> =>
      client.query<{ gone: boolean }>(`SELECT render_job_let_go($1, $2) AS gone`, [job, now]).then((r) => r.rows[0]?.gone === true);

    it('clears the bytes of a done PROOF of a frozen edition whose input is not the current one, and only that', async () => {
      await drain();
      const frozen = await edition('proof');
      const open = await edition();
      const stale = await queue(frozen, { kind: 'proof', input: 'then' });
      await done(stale, 'stale');
      const current = await queue(frozen, { kind: 'proof', audience: 'public', input: 'now' });
      await done(current, 'current');
      const openProof = await queue(open, { kind: 'proof', input: 'then' });
      await done(openProof, 'open');
      expect(await letGo(app, current, sha('now'))).toBe(false);
      expect(await letGo(app, openProof, sha('now'))).toBe(false);
      expect(await letGo(app, stale, sha('now'))).toBe(true);
      expect(await letGo(app, stale, sha('now'))).toBe(false);
      expect(await kept([stale, current, openProof])).toEqual([false, true, true]);
      expect(await one(owner, `SELECT status, sha256 IS NOT NULL AS hashed FROM render_job WHERE id = $1`, [stale])).toEqual({ status: 'done', hashed: true });
    });

    // Fix round 1, B-2: the app role never lets a final go, whatever hash it passes: only the worker's finish clears one.
    it('never clears a final, current or not, frozen or published', async () => {
      await drain();
      const frozen = await edition('proof');
      const published = await edition('published');
      const finals = [await queue(frozen, { input: 'then' }), await queue(published, { audience: 'public', input: 'then' })];
      for (const job of finals) await done(job, job);
      for (const job of finals) expect(await letGo(app, job, sha('a hash the app made up'))).toBe(false);
      expect(await kept(finals)).toEqual([true, true]);
    });

    it('is the app role’s alone: SECURITY DEFINER with a fixed search_path, not PUBLIC’s or the worker’s, and checks its hash', async () => {
      const { rows } = await owner.query<{ definer: boolean; config: string[] | null; pub: boolean; app: boolean; worker: boolean }>(
        `SELECT p.prosecdef AS definer, p.proconfig AS config,
                (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS pub,
                has_function_privilege('nwfl', p.oid, 'EXECUTE') AS app,
                has_function_privilege('nwfl_worker', p.oid, 'EXECUTE') AS worker
           FROM pg_proc p WHERE p.proname = 'render_job_let_go'`,
      );
      expect(rows).toEqual([{ definer: true, config: ['search_path=pg_catalog, public, pg_temp'], pub: false, app: true, worker: false }]);
      expect(await sqlstate(worker, `SELECT render_job_let_go($1, sha256('x'))`, [randomUUID()])).toBe(NOT_PERMITTED);
      expect(await sqlstate(app, `SELECT render_job_let_go($1, '\\x00')`, [randomUUID()])).toBe('22023');
      // The app role still cannot write a PDF itself.
      expect(await sqlstate(app, `UPDATE render_payload SET pdf = NULL`)).toBe(NOT_PERMITTED);
    });
  });
});
