// ============================================================================
// NEWS-RENDER R5a: the worker process (pdf/worker.ts runWorker) runs the render
// job when NEWS_RENDER_SOCKET names the render sidecar's socket (R0's client,
// socket-render.ts), as its own role, beside the PDF job; without it, no
// render job runs; a socket outside /run/news-render is refused at start.
// The sidecar here is the real one with the real Typst, on the host, on a
// benign synthetic edition. Every value here is made up.
// ============================================================================
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runWorker } from '../../src/pdf/worker.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { WORKER, WORKER_PW, live, url } from '../helpers/pg.js';
import { GATE_CHILD_SOURCE, NODE_FLAGS, RENDER_SIDECAR_ENTRY, type Spawned, listening, socketDir, spawnSidecar } from '../helpers/sidecar.js';
import { images, syntheticEdition } from './fixture.js';
import { CREATED, HAVE_TYPST, TYPST, scratchDir } from './inspect.js';

describe.skipIf(!live || !HAVE_TYPST)('the worker process runs the render job through the render sidecar', () => {
  let api: Api;
  let database: string;
  let edition: string;
  let sidecar: Spawned;
  let sock: ReturnType<typeof socketDir>;
  let scratch: ReturnType<typeof scratchDir>;

  const env = (extra: Record<string, string> = {}) => {
    const target = new URL(url as string);
    // The test Postgres listens on a unix socket (?host=), else on a host and port.
    return { PGHOST: target.searchParams.get('host') ?? target.hostname, PGPORT: target.port, PGDATABASE: database, PGUSER: WORKER, PGPASSWORD: WORKER_PW, ...extra };
  };
  const queue = async (): Promise<string> => {
    const id = randomUUID();
    await api.pool.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', 'members', sha256('x'))`, [id, edition]);
    const pics = images();
    await api.pool.query(`INSERT INTO render_payload (job_id, input, creation_seconds, image_ids, images) VALUES ($1, $2, $3, $4, $5)`, [id, JSON.stringify(syntheticEdition()), CREATED, pics.map((p) => p.id), pics.map((p) => p.bytes)]);
    return id;
  };
  let slugs = 60;
  /** R5b-1: a final of the public copy, with the gate's quotes. */
  const queueFinal = async (quotes: string[]): Promise<string> => {
    const id = randomUUID();
    // An edition of its own: a newer final of the same copy would supersede it (0041).
    const ownEdition = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end) VALUES ($1, 43, 2, 'Made-up', 'regular', '2035-04-01', '2035-05-31') RETURNING id`,
      [`20${String(slugs++).padStart(2, '0')}-06`],
    );
    const input = syntheticEdition();
    input['audience'] = 'public';
    input['treasurer'] = null;
    input['membership'] = null;
    await api.pool.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'final', 'public', sha256($3::bytea))`, [id, ownEdition, Buffer.from(id)]);
    await api.pool.query(`INSERT INTO render_payload (job_id, input, creation_seconds, quotes) VALUES ($1, $2, $3, $4)`, [id, JSON.stringify(input), CREATED, quotes]);
    return id;
  };
  const refusal = async (id: string): Promise<string | null> => (await api.pool.query<{ refusal: string | null }>(`SELECT refusal FROM render_job WHERE id = $1`, [id])).rows[0]?.refusal ?? null;
  const status = async (id: string): Promise<string> => (await api.pool.query<{ status: string }>(`SELECT status FROM render_job WHERE id = $1`, [id])).rows[0]?.status as string;

  beforeAll(async () => {
    api = await startApi('nwfl_worker_render');
    database = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    edition = await insertId(api.pool, `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end) VALUES ('2035-02', 43, 1, 'Made-up', 'regular', '2035-02-01', '2035-03-31') RETURNING id`);
    sock = socketDir('render.sock');
    scratch = scratchDir();
    sidecar = spawnSidecar(['--socket', sock.socket, '--typst', TYPST as string, '--scratch', scratch.dir], { entry: RENDER_SIDECAR_ENTRY });
    await listening(sidecar, sock.socket);
  }, 120_000);

  afterAll(async () => {
    await sidecar?.stop();
    sock?.remove();
    scratch?.remove();
    await api?.close();
  });

  it('renders a queued proof with NEWS_RENDER_SOCKET set, and stops cleanly', async () => {
    const id = await queue();
    const errors: unknown[] = [];
    const job = runWorker({ env: env({ NEWS_RENDER_SOCKET: sock.socket }), renderSocketDirs: [path.dirname(sock.socket)], intervalMs: 20, renderIntervalMs: 20, onError: (error) => errors.push(error) });
    const deadline = Date.now() + 30_000;
    while ((await status(id)) === 'queued' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    await job.stop();
    expect(errors).toEqual([]);
    expect(await status(id)).toBe('done');
  }, 60_000);

  it('runs no render job without NEWS_RENDER_SOCKET', async () => {
    const id = await queue();
    const job = runWorker({ env: env(), intervalMs: 20, renderIntervalMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await job.stop();
    expect(await status(id)).toBe('queued');
    await api.pool.query(`SELECT 1`);
  });

  // FIX-R5a-1 S-1: as the deployment starts it, with the job's own interval and no error hook.
  it('renders with the render job’s default interval when none is given', async () => {
    const id = await queue();
    const job = runWorker({ env: env({ NEWS_RENDER_SOCKET: sock.socket }), renderSocketDirs: [path.dirname(sock.socket)], intervalMs: 20 });
    const deadline = Date.now() + 30_000;
    while ((await status(id)) === 'queued' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    await job.stop();
    expect(await status(id)).toBe('done');
  }, 60_000);

  // R5b-1, item 7: the worker gives its render job its gate (workerText: the capped child here, the sidecar when
  // PDF_GATE_SOCKET is set), so a final is stored only through it.
  it('passes each final through the worker’s own gate: a clean one is stored, one printing a quote is refused', async () => {
    const clean = await queueFinal(['Quillfeather Made-up Canary']);
    const leaked = await queueFinal(['Games Night']);
    // Fix round 1 (B-1): a quote only in a link's target (the page prints the link's words, not its URI).
    const offPage = await queueFinal(['https://example.org/minutes']);
    const errors: unknown[] = [];
    const job = runWorker({
      env: env({ NEWS_RENDER_SOCKET: sock.socket }),
      renderSocketDirs: [path.dirname(sock.socket)],
      gateChild: GATE_CHILD_SOURCE,
      gateNodeFlags: NODE_FLAGS,
      intervalMs: 20,
      renderIntervalMs: 20,
      onError: (error) => errors.push(error),
    });
    const deadline = Date.now() + 60_000;
    while (((await status(clean)) === 'queued' || (await status(leaked)) === 'queued' || (await status(offPage)) === 'queued') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    await job.stop();
    expect(errors).toEqual([]);
    expect([await status(clean), await refusal(clean)]).toEqual(['done', null]);
    expect([await status(leaked), await refusal(leaked)]).toEqual(['refused', 'gate']);
    expect([await status(offPage), await refusal(offPage)]).toEqual(['refused', 'gate']);
  }, 90_000);

  it('refuses to start with a render socket outside /run/news-render', () => {
    expect(() => runWorker({ env: env({ NEWS_RENDER_SOCKET: sock.socket }), intervalMs: 20 })).toThrow('NEWS_RENDER_SOCKET must be an absolute path directly in /run/news-render');
  });
});
