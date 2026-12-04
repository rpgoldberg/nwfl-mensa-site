// ============================================================================
// NEWS-RENDER R5a: the worker's render job (src/render/render-job.ts) on a live
// Postgres, as the WORKER role, against 0040's functions. The API's side is
// queued here by hand, as the app role queues it.
//
//   - a queued job is rendered once, through the renderer the worker is given
//     (R0's socket client to a real render sidecar, or the local path), and
//     stored done with its page count, or refused by its code;
//   - two runs racing for one job render it once;
//   - a renderer that cannot be reached is retried, MAX_RENDER_ATTEMPTS at
//     most, then the job is refused gave_up; a run whose claim was taken over
//     writes nothing;
//   - an audit row that cannot be written refuses the render (item 21);
//   - the same input renders the same bytes (item 13).
// Every value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RetryableEngineError } from '../../src/pdf/regenerate.js';
import type { RenderMessage } from '../../src/render/protocol.js';
import type { RenderOutcome } from '../../src/render/render.js';
import { MAX_RENDER_ATTEMPTS, type Renderer, drainRenderJobs, localRender, renderOne, startRenderJobs } from '../../src/render/render-job.js';
import { socketRender } from '../../src/render/socket-render.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, urlFor } from '../helpers/pg.js';
import { RENDER_SIDECAR_ENTRY, listening, socketDir, spawnSidecar } from '../helpers/sidecar.js';
import { images, syntheticEdition } from './fixture.js';
import { tinyPdf } from './tiny-pdf.js';
import { CREATED, HAVE_TYPST, TYPST, inspect, scratchDir } from './inspect.js';

const PICTURE = '5b1c2d3e-4f50-4a61-8b72-9c83d4e5f601';

describe.skipIf(!live)('the render job, as the worker role', () => {
  let db: string;
  let app: pg.Pool;
  let worker: pg.Pool;
  let owner: pg.Client;
  let edition: string;
  let n = 0;

  /** Queues a proof job as the API does: the job, then its payload. */
  const queue = async (input: unknown = { schema: 'issue-render/1', made: 'up' }, pictures: Array<{ id: string; bytes: Buffer }> = []): Promise<string> => {
    const id = randomUUID();
    await app.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', 'members', sha256('x'))`, [id, edition]);
    await app.query(`INSERT INTO render_payload (job_id, input, creation_seconds, image_ids, images, warnings) VALUES ($1, $2, $3, $4, $5, '[{"code":"pending","count":1}]')`, [
      id,
      JSON.stringify(input),
      CREATED,
      pictures.map((p) => p.id),
      pictures.map((p) => p.bytes),
    ]);
    return id;
  };
  const job = (id: string): Promise<Record<string, unknown>> =>
    owner.query(`SELECT status, refusal, pages, size_bytes, sha256, attempts, claim IS NOT NULL AS held FROM render_job WHERE id = $1`, [id]).then((r) => r.rows[0] as Record<string, unknown>);
  const payload = (id: string): Promise<{ warnings: unknown; pdf: Buffer | null }> => app.query<{ warnings: unknown; pdf: Buffer | null }>(`SELECT warnings, pdf FROM render_payload WHERE job_id = $1`, [id]).then((r) => r.rows[0] as { warnings: unknown; pdf: Buffer | null });
  const audits = (id: string): Promise<number> => owner.query(`SELECT 1 FROM audit_event WHERE action = 'render' AND payload ->> 'job' = $1`, [id]).then((r) => r.rowCount ?? 0);
  /** Drains every job queued before this test, refused by a renderer that refuses everything. */
  const settle = (): Promise<number> => drainRenderJobs(worker, { render: () => Promise.resolve({ kind: 'refused', code: 'input', warnings: [] }) });
  const expire = (id: string): Promise<unknown> => owner.query(`UPDATE render_job SET claimed_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);

  beforeAll(async () => {
    db = await freshDatabase('nwfl_renderjob');
    const run = await migrate(db);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, db), max: 4 });
    worker = new pg.Pool({ connectionString: urlFor(WORKER, WORKER_PW, db), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
    await owner.connect();
    n += 1;
    edition = (
      await app.query<{ id: string }>(
        `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end) VALUES ($1, 41, 1, 'Made-up issue', 'regular', '2033-02-01', '2033-03-31') RETURNING id`,
        [`2033-0${n}`],
      )
    ).rows[0]?.id as string;
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await worker?.end();
    await owner?.end();
    if (db !== undefined) await dropDatabase(db);
  });

  it('finds nothing to do on an empty queue', async () => {
    await settle();
    expect(await renderOne(worker, { render: () => expect.unreachable() })).toBeNull();
  });

  it('renders a queued job once: the input, the creation time and the pictures go to the renderer; done with its pages, warnings and audit row', async () => {
    await settle();
    const input = { schema: 'issue-render/1', title: 'Made-up proof' };
    const id = await queue(input, [{ id: PICTURE, bytes: Buffer.from([1, 2, 3]) }]);
    const seen: RenderMessage[] = [];
    const pdf = tinyPdf(7);
    const run = await renderOne(worker, {
      render: (message) => {
        seen.push(message);
        return Promise.resolve({ kind: 'pdf', pdf, warnings: [{ code: 'long-word', count: 2 }] });
      },
    });
    expect(run).toEqual({ jobId: id, result: 'done' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.issue).toEqual(input);
    expect(seen[0]?.creationSeconds).toBe(CREATED);
    expect(seen[0]?.images.map((image) => [image.id, Buffer.from(image.bytes)])).toEqual([[PICTURE, Buffer.from([1, 2, 3])]]);
    expect(await job(id)).toMatchObject({ status: 'done', pages: 7, size_bytes: pdf.length, sha256: createHash('sha256').update(pdf).digest(), held: false });
    expect(await payload(id)).toEqual({
      warnings: [
        { code: 'pending', count: 1 },
        { code: 'long-word', count: 2 },
      ],
      pdf,
    });
    expect(await audits(id)).toBe(1);
    expect(await renderOne(worker, { render: () => expect.unreachable() })).toBeNull();
  });

  it('stores a refusal by its code, and a PDF whose pages cannot be read as unreadable', async () => {
    await settle();
    const refused = await queue();
    expect(await renderOne(worker, { render: () => Promise.resolve({ kind: 'refused', code: 'timeout', warnings: [{ code: 'glyph-missing', count: 1, detail: 'U+1F989' }] }) })).toEqual({
      jobId: refused,
      result: 'refused',
    });
    expect(await job(refused)).toMatchObject({ status: 'refused', refusal: 'timeout', pages: null });
    expect((await payload(refused)).warnings).toEqual([
      { code: 'pending', count: 1 },
      { code: 'glyph-missing', count: 1, detail: 'U+1F989' },
    ]);
    const unreadable = await queue();
    expect(await renderOne(worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: Buffer.from('%PDF-1.7 not a page tree'), warnings: [] }) })).toEqual({ jobId: unreadable, result: 'refused' });
    expect(await job(unreadable)).toMatchObject({ status: 'refused', refusal: 'unreadable' });
    expect((await payload(unreadable)).pdf).toBeNull();
    expect(await audits(unreadable)).toBe(1);
  });

  it('renders a job once when two runs race for it', async () => {
    await settle();
    const id = await queue();
    let renders = 0;
    const render: Renderer = async () => {
      renders += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { kind: 'pdf', pdf: tinyPdf(1), warnings: [] };
    };
    const runs = await Promise.all([renderOne(worker, { render }), renderOne(worker, { render }), renderOne(worker, { render })]);
    expect(renders).toBe(1);
    expect(runs.filter((r) => r !== null)).toEqual([{ jobId: id, result: 'done' }]);
    expect(await audits(id)).toBe(1);
  });

  it(`retries a renderer that cannot be reached, ${MAX_RENDER_ATTEMPTS} attempts at most, then refuses the job gave_up`, async () => {
    await settle();
    const id = await queue();
    let asked = 0;
    const unreachable: Renderer = () => {
      asked += 1;
      return Promise.reject(new RetryableEngineError('the render sidecar is busy'));
    };
    for (let attempt = 1; attempt < MAX_RENDER_ATTEMPTS; attempt++) {
      expect(await renderOne(worker, { render: unreachable })).toEqual({ jobId: id, result: 'retry' });
      expect(await job(id)).toMatchObject({ status: 'queued', attempts: attempt, held: true });
      expect(await renderOne(worker, { render: unreachable })).toBeNull();
      await expire(id);
    }
    expect(await renderOne(worker, { render: unreachable })).toEqual({ jobId: id, result: 'refused' });
    expect(asked).toBe(MAX_RENDER_ATTEMPTS);
    expect(await job(id)).toMatchObject({ status: 'refused', refusal: 'gave_up', attempts: MAX_RENDER_ATTEMPTS });
  });

  it('gives up without asking again on a claim past the cap (an earlier run died mid-job)', async () => {
    await settle();
    const id = await queue();
    await owner.query(`UPDATE render_job SET attempts = $2 WHERE id = $1`, [id, MAX_RENDER_ATTEMPTS]);
    expect(await renderOne(worker, { render: () => expect.unreachable() })).toEqual({ jobId: id, result: 'refused' });
    expect(await job(id)).toMatchObject({ status: 'refused', refusal: 'gave_up' });
  });

  it('writes nothing when its claim was taken over mid-render', async () => {
    await settle();
    const id = await queue();
    const run = await renderOne(worker, {
      render: async () => {
        await owner.query(`UPDATE render_job SET claim = gen_random_uuid() WHERE id = $1`, [id]);
        return { kind: 'pdf', pdf: tinyPdf(2), warnings: [] };
      },
    });
    expect(run).toEqual({ jobId: id, result: 'lost' });
    expect(await job(id)).toMatchObject({ status: 'queued', pages: null });
    expect(await audits(id)).toBe(0);
  });

  it('refuses the render when its audit row cannot be written: no PDF is stored and the job stays queued', async () => {
    await settle();
    const id = await queue();
    await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT r5a_refuse_render CHECK (action <> 'render') NOT VALID`);
    try {
      await expect(renderOne(worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(3), warnings: [] }) })).rejects.toMatchObject({ code: '23514' });
    } finally {
      await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT r5a_refuse_render`);
    }
    expect(await job(id)).toMatchObject({ status: 'queued', sha256: null });
    expect((await payload(id)).pdf).toBeNull();
    expect(await audits(id)).toBe(0);
  });

  it('drains in a loop until stopped, one render at a time, and hears a failed drain', async () => {
    await settle();
    const ids = [await queue(), await queue(), await queue()];
    let running = 0;
    let most = 0;
    const errors: unknown[] = [];
    const loop = startRenderJobs({
      db: worker,
      intervalMs: 10,
      onError: (error) => errors.push(error),
      render: async (): Promise<RenderOutcome> => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        return { kind: 'pdf', pdf: tinyPdf(1), warnings: [] };
      },
    });
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && (await Promise.all(ids.map(job))).some((row) => row['status'] !== 'done')) await new Promise((resolve) => setTimeout(resolve, 20));
    await loop.stop();
    expect((await Promise.all(ids.map(job))).map((row) => row['status'])).toEqual(['done', 'done', 'done']);
    expect(most).toBe(1);
    expect(errors).toEqual([]);
    const broken = startRenderJobs({ db: { query: async () => Promise.reject(Object.assign(new Error('down'), { code: '57P01' })) }, intervalMs: 5, render: () => expect.unreachable(), onError: (error) => errors.push(error) });
    while (errors.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await broken.stop();
    expect(errors[0]).toMatchObject({ code: '57P01' });
  });

  describe.skipIf(!HAVE_TYPST)('with the real Typst', () => {
    it('renders through the render sidecar (R0 socket client), and the same input gives the same bytes (item 13)', async () => {
      await settle();
      const sock = socketDir('render.sock');
      const socket = sock.socket;
      const scratch = scratchDir();
      const sidecar = spawnSidecar(['--socket', socket, '--typst', TYPST as string, '--scratch', scratch.dir], { entry: RENDER_SIDECAR_ENTRY });
      try {
        await listening(sidecar, socket);
        const render = socketRender({ path: socket });
        const a = await queue(syntheticEdition(), images());
        const b = await queue(syntheticEdition(), images());
        expect(await drainRenderJobs(worker, { render })).toBe(2);
        const [ja, jb] = [await job(a), await job(b)];
        expect(ja).toMatchObject({ status: 'done' });
        expect(jb['sha256']).toEqual(ja['sha256']);
        const pdf = (await payload(a)).pdf as Buffer;
        expect((await inspect(pdf)).pages).toBe(ja['pages']);
      } finally {
        await sidecar.stop();
        sock.remove();
        scratch.remove();
      }
    }, 120_000);

    it('renders through the local path the same way', async () => {
      await settle();
      const scratch = scratchDir();
      try {
        const id = await queue(syntheticEdition(), images());
        expect(await drainRenderJobs(worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) })).toBe(1);
        const row = await job(id);
        expect(row).toMatchObject({ status: 'done' });
        expect((await inspect((await payload(id)).pdf as Buffer)).pages).toBe(row['pages']);
      } finally {
        scratch.remove();
      }
    }, 120_000);
  });
});
