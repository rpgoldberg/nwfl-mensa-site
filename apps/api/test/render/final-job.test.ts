// ============================================================================
// NEWS-RENDER R5b-1: the worker's side of a final PDF (render-job.ts), on a
// live Postgres, as the WORKER role, against 0041's functions. The API's side
// is queued here by hand, as the app role queues it.
//
//   item 7   a final counts as stored only once the existing PDF gate (the
//            gate's text check, gate-text.ts, in its capped child or its
//            sidecar) has read it for the copy's quotes and passed it; a
//            refusal, a gate that answers for other bytes, or no gate at all
//            stores no final, and leaves a named warning (gate-refused);
//   retry    a gate that cannot be reached is retried like the renderer, then
//            the job is given up;
//   proof    a proof is never sent to the gate (it is the Editor's alone);
//   item 21  each final render writes its one audit row (kind final), and an
//            audit row that cannot be written refuses it;
//   real     with Typst and the gate's own text check: a public final that
//            prints a members passage is refused, a clean one is stored.
// Every value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { textReply } from '../../src/pdf/gate-text.js';
import { RetryableEngineError } from '../../src/pdf/regenerate.js';
import type { TextRequest } from '../../src/pdf/text-protocol.js';
import { MAX_RENDER_ATTEMPTS, drainRenderJobs, localRender, renderOne } from '../../src/render/render-job.js';
import type { Texter } from '../../src/search/pages.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, urlFor } from '../helpers/pg.js';
import { para, syntheticEdition, text, tree } from './fixture.js';
import { CREATED, HAVE_TYPST, TYPST, scratchDir } from './inspect.js';
import { tinyPdf } from './tiny-pdf.js';

const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const pass: Texter = (job) => Promise.resolve({ sha256: sha(Buffer.from(job.copy)), pages: [{ text: 'page', extra: '' }] });

describe.skipIf(!live)('a final PDF, as the worker renders it (NEWS-RENDER R5b-1)', () => {
  let db: string;
  let app: pg.Pool;
  let worker: pg.Pool;
  let owner: pg.Client;
  let edition: string;

  /** Queues a job as the API does: the job, then its payload with the gate's quotes. */
  const queue = async (options: { kind?: 'proof' | 'final'; audience?: 'members' | 'public'; quotes?: string[]; input?: unknown } = {}): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, $3, $4, sha256($5::bytea))`, [
      id,
      edition,
      options.kind ?? 'final',
      options.audience ?? 'public',
      Buffer.from(id),
    ]);
    await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds, quotes) VALUES ($1, $2, $3, $4)`, [
      id,
      JSON.stringify(options.input ?? { schema: 'issue-render/1', made: 'up' }),
      CREATED,
      options.quotes ?? [],
    ]);
    return id;
  };
  const job = (id: string): Promise<Record<string, unknown>> =>
    owner.query(`SELECT kind, status, refusal, pages, attempts FROM render_job WHERE id = $1`, [id]).then((r) => r.rows[0] as Record<string, unknown>);
  const payload = (id: string): Promise<{ warnings: unknown; pdf: Buffer | null }> =>
    app.query<{ warnings: unknown; pdf: Buffer | null }>(`SELECT warnings, pdf FROM render_payload WHERE job_id = $1`, [id]).then((r) => r.rows[0] as { warnings: unknown; pdf: Buffer | null });
  const audits = (id: string): Promise<Array<Record<string, unknown>>> =>
    owner.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE action = 'render' AND payload ->> 'job' = $1`, [id]).then((r) => r.rows.map((row) => row.payload));
  const settle = (): Promise<number> => drainRenderJobs(worker, { render: () => Promise.resolve({ kind: 'refused', code: 'input', warnings: [] }) });
  const tiny = () => Promise.resolve({ kind: 'pdf' as const, pdf: tinyPdf(3), warnings: [] });

  beforeAll(async () => {
    db = await freshDatabase('nwfl_finaljob');
    const run = await migrate(db);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, db), max: 4 });
    worker = new pg.Pool({ connectionString: urlFor(WORKER, WORKER_PW, db), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
    await owner.connect();
    edition = (
      await app.query<{ id: string }>(
        `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end) VALUES ('2035-02', 43, 1, 'Made-up issue', 'regular', '2035-02-01', '2035-03-31') RETURNING id`,
      )
    ).rows[0]?.id as string;
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await worker?.end();
    await owner?.end();
    if (db !== undefined) await dropDatabase(db);
  });

  it('item 7: stores a final only once the gate has read those very bytes for the copy’s quotes and passed them', async () => {
    await settle();
    const id = await queue({ quotes: ['Made-up members passage'] });
    const asked: TextRequest[] = [];
    const run = await renderOne(worker, {
      render: tiny,
      gate: (request) => {
        asked.push(request);
        return pass(request);
      },
    });
    expect(run).toEqual({ jobId: id, result: 'done' });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.quotes).toEqual(['Made-up members passage']);
    expect(Buffer.from(asked[0]?.copy as Uint8Array)).toEqual(tinyPdf(3));
    expect(asked[0]?.sha256).toBe(sha(tinyPdf(3)));
    expect(await job(id)).toEqual({ kind: 'final', status: 'done', refusal: null, pages: 3, attempts: 1 });
    expect((await payload(id)).pdf).toEqual(tinyPdf(3));
    // A25: the stored final is a stored_file of the edition, named in the audit row.
    const file = (await owner.query<{ file_id: string }>(`SELECT file_id FROM render_job WHERE id = $1`, [id])).rows[0]?.file_id;
    expect(file).toMatch(/^[0-9a-f-]{36}$/);
    expect(await audits(id)).toEqual([{ job: id, kind: 'final', audience: 'public', pages: 3, size_bytes: tinyPdf(3).length, sha256: sha(tinyPdf(3)), refusal: null, file }]);
  });

  it('gates the members final too, with its own quotes (B1: the gate on both copies)', async () => {
    await settle();
    const id = await queue({ audience: 'members', quotes: ['Made-up marked address'] });
    const asked: string[][] = [];
    expect(await renderOne(worker, { render: tiny, gate: (request) => (asked.push([...request.quotes]), pass(request)) })).toEqual({ jobId: id, result: 'done' });
    expect(asked).toEqual([['Made-up marked address']]);
  });

  it.each([
    ['finds a quote in it', 'withheld', (): ReturnType<Texter> => Promise.resolve({ sha256: sha(tinyPdf(3)), code: 'withheld' })],
    ['could not read it', 'unfinished', (): ReturnType<Texter> => Promise.resolve({ sha256: null, code: 'unfinished' })],
    ['found it over its caps', 'over-cap', (): ReturnType<Texter> => Promise.resolve({ sha256: sha(tinyPdf(3)), code: 'over-cap' })],
    ['passed other bytes', 'mismatch', (): ReturnType<Texter> => Promise.resolve({ sha256: sha(tinyPdf(4)), pages: [{ text: 'other', extra: '' }] })],
  ])('refuses the final as gate when the gate %s: no bytes kept, a named warning, its audit row', async (_why, detail, gate) => {
    await settle();
    const id = await queue({ quotes: ['Made-up members passage'] });
    expect(await renderOne(worker, { render: tiny, gate })).toEqual({ jobId: id, result: 'refused' });
    expect(await job(id)).toMatchObject({ status: 'refused', refusal: 'gate', pages: null });
    expect(await payload(id)).toEqual({ warnings: [{ code: 'gate-refused', count: 1, detail }], pdf: null });
    expect((await audits(id)).map((a) => a['refusal'])).toEqual(['gate']);
  });

  it('refuses a final when the worker has no gate: never stored unchecked', async () => {
    await settle();
    const id = await queue();
    expect(await renderOne(worker, { render: tiny })).toEqual({ jobId: id, result: 'refused' });
    expect(await job(id)).toMatchObject({ status: 'refused', refusal: 'gate' });
    expect(await payload(id)).toEqual({ warnings: [{ code: 'gate-refused', count: 1, detail: 'no-gate' }], pdf: null });
  });

  it('never sends a proof to the gate', async () => {
    await settle();
    const id = await queue({ kind: 'proof' });
    expect(await renderOne(worker, { render: tiny, gate: () => expect.unreachable() })).toEqual({ jobId: id, result: 'done' });
  });

  it('a refused render is not sent to the gate', async () => {
    await settle();
    const id = await queue();
    expect(await renderOne(worker, { render: () => Promise.resolve({ kind: 'refused', code: 'typst', warnings: [] }), gate: () => expect.unreachable() })).toEqual({ jobId: id, result: 'refused' });
    expect(await job(id)).toMatchObject({ refusal: 'typst' });
  });

  it('retries a gate that cannot be reached, then gives the final up: never stored unchecked', async () => {
    await settle();
    const id = await queue();
    const down: Texter = () => Promise.reject(new RetryableEngineError('the gate sidecar is not there'));
    for (let attempt = 1; attempt < MAX_RENDER_ATTEMPTS; attempt++) {
      expect(await renderOne(worker, { render: tiny, gate: down })).toEqual({ jobId: id, result: 'retry' });
      await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
    }
    expect(await renderOne(worker, { render: tiny, gate: down })).toEqual({ jobId: id, result: 'refused' });
    expect(await job(id)).toMatchObject({ status: 'refused', refusal: 'gave_up', attempts: MAX_RENDER_ATTEMPTS });
    expect((await payload(id)).pdf).toBeNull();
  });

  it('lets any other gate failure through to the caller, the job left queued', async () => {
    await settle();
    const id = await queue();
    await expect(renderOne(worker, { render: tiny, gate: () => Promise.reject(new TypeError('a bug')) })).rejects.toThrow('a bug');
    expect(await job(id)).toMatchObject({ status: 'queued' });
    await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
  });

  it('item 21: refuses the final when its audit row cannot be written: nothing is stored, the job stays queued', async () => {
    await settle();
    const id = await queue();
    await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT r5b1_refuse_render CHECK (action <> 'render') NOT VALID`);
    try {
      await expect(renderOne(worker, { render: tiny, gate: pass })).rejects.toMatchObject({ code: '23514' });
    } finally {
      await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT r5b1_refuse_render`);
    }
    expect(await job(id)).toMatchObject({ status: 'queued' });
    expect((await payload(id)).pdf).toBeNull();
    expect(await audits(id)).toEqual([]);
    await owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
  });

  describe.skipIf(!HAVE_TYPST)('with Typst and the gate’s own text check', () => {
    const scratch = scratchDir();
    const gate: Texter = (request) => textReply({ kind: 'text', copy: request.copy, quotes: request.quotes });
    const LEAK = 'Made-up members-only passage about the Quillfeather picnic';
    const publicInput = (body: string): unknown => {
      const input = syntheticEdition();
      input['audience'] = 'public';
      input['treasurer'] = null;
      input['membership'] = null;
      const pieces = input['pieces'] as Array<Record<string, unknown>>;
      (pieces[0] as Record<string, unknown>)['tree'] = tree(para(text(body)));
      return input;
    };

    it('item 7 leak mutant: a public final that prints a members passage is refused by the gate; the clean one is stored', async () => {
      await settle();
      const render = localRender({ typst: TYPST as string, scratch: scratch.dir });
      const leaked = await queue({ input: publicInput(`${LEAK}, printed where it must not be.`), quotes: [LEAK] });
      expect(await renderOne(worker, { render, gate })).toEqual({ jobId: leaked, result: 'refused' });
      const refused = await payload(leaked);
      expect(refused.pdf).toBeNull();
      expect(refused.warnings).toContainEqual({ code: 'gate-refused', count: 1, detail: 'withheld' });
      const clean = await queue({ input: publicInput('A public piece everyone may read.'), quotes: [LEAK] });
      expect(await renderOne(worker, { render, gate })).toEqual({ jobId: clean, result: 'done' });
      expect((await payload(clean)).pdf?.subarray(0, 5).toString()).toBe('%PDF-');
      scratch.remove();
    }, 120_000);
  });
});
