// ============================================================================
// NEWS-RENDER R5a: the worker's render job (0040). The API queues a job with
// its payload (the issue-render/1 input it built through the audience's lens,
// the creation time and the pictures); the worker, as nwfl_worker, claims one
// job at a time with a lease (render_job_claim), reads its input under that
// claim (render_job_input), has it rendered, and ends it (render_job_finish):
// done with the PDF and its page count, or refused with a code. The finish
// writes the render's one audit row in the same statement, so an audit row
// that cannot be written refuses the render: the run fails, nothing is
// stored, and the job is claimed again after its lease (item 21).
//
// The renderer is R0's socket client to the render sidecar
// (socket-render.ts) in the deployment; localRender is R0's local path
// (render.ts renderIssue in this process), for tests and the local stack. A
// renderer that cannot be reached (RetryableEngineError: the socket missing,
// the sidecar busy, dead or late) leaves the job queued under its lease, to
// be claimed again; on the job's MAX_RENDER_ATTEMPTS-th claim it is refused
// gave_up instead. Claims are counted in the database, so a worker that dies
// mid-render has counted too, and 0040 refuses a job claimed 6 times without
// finishing. A run whose claim was taken over (its lease ran out) writes
// nothing. One render at a time: a run ends before the next is claimed.
//
// R5b-1: a FINAL (0041, kind 'final') counts as stored only once the existing
// PDF gate has read the very bytes the renderer made, for the quotes the API
// queued with it (what the copy must not print), and passed them (item 7):
// the gate's text check (pdf/gate-text.ts) in its capped child or its sidecar,
// the worker's `gate` (pdf/worker.ts workerText), never a parse in this
// process. A gate that finds a quote, cannot read the file, answers for other
// bytes, or is not there at all refuses the final as 'gate', with a named
// warning (gate-refused) and no bytes kept; a gate that cannot be reached is
// retried as the renderer is. A proof is the Editor's alone and is not gated.
// ============================================================================
import type { Db } from '../db/pool.js';
import { sha256Hex } from '../pdf/engine-protocol.js';
import { RetryableEngineError } from '../pdf/regenerate.js';
import type { Texter } from '../search/pages.js';
import { pdfPageCount } from './pdf-pages.js';
import type { RenderMessage } from './protocol.js';
import { type RenderConfig, type RenderOutcome, renderIssue } from './render.js';

type Query = Pick<Db, 'query'>;

export type Renderer = (message: RenderMessage) => Promise<RenderOutcome>;

/** A job whose renderer could not be reached on this many claims is refused gave_up. */
export const MAX_RENDER_ATTEMPTS = 5;
/** A render gets 20 s and the reply 10 s more (socket-render.ts): a lease of 2 minutes covers it. */
export const RENDER_LEASE_SECONDS = 120;

export interface RenderJobOptions {
  render: Renderer;
  /** The PDF gate's text check every final passes before it is stored (item 7); without it no final is stored. */
  gate?: Texter;
  leaseSeconds?: number;
}

/** Why the gate refused a final: its own code, 'mismatch' (it answered for other bytes) or 'no-gate'. */
async function gateRefusal(gate: Texter | undefined, pdf: Buffer, quotes: readonly string[]): Promise<string | null> {
  if (gate === undefined) return 'no-gate';
  const sha256 = sha256Hex(pdf);
  // Fix round 1 (B-1): the whole file, not its page text alone.
  const reply = await gate({ copy: pdf, sha256, quotes, whole: true });
  if ('code' in reply) return reply.code;
  return reply.sha256 === sha256 ? null : 'mismatch';
}

export interface RenderJobRun {
  jobId: string;
  /** done or refused: the job ended; retry: left queued for a later claim; lost: another run holds it now. */
  result: 'done' | 'refused' | 'retry' | 'lost';
}

/** R0's local path: the render in this process (tests and the local stack; the deployment asks the sidecar). */
export function localRender(config: RenderConfig): Renderer {
  return (message) => renderIssue(message.issue, { images: message.images, creationSeconds: message.creationSeconds, config });
}

/** A render's warnings, and the job's own: gate-refused (R5b-1) names why the gate refused a final. */
type JobWarning = RenderOutcome['warnings'][number] | { code: 'gate-refused'; count: 1; detail: string };
type Ending = { pdf: Buffer; pages: number; warnings: JobWarning[] } | { refusal: string; warnings: JobWarning[] };

/** The job's end for a renderer's answer: a PDF whose page tree cannot be read is refused unreadable. */
function endingOf(outcome: RenderOutcome): Ending {
  if (outcome.kind === 'refused') return { refusal: outcome.code === 'busy' ? 'unavailable' : outcome.code, warnings: outcome.warnings };
  const pages = pdfPageCount(outcome.pdf);
  return pages === null ? { refusal: 'unreadable', warnings: outcome.warnings } : { pdf: outcome.pdf, pages, warnings: outcome.warnings };
}

/** One run: null when nothing is queued. */
export async function renderOne(db: Query, options: RenderJobOptions): Promise<RenderJobRun | null> {
  const claimed = await db.query<{ job_id: string; claim: string; attempts: number }>(`SELECT job_id, claim, attempts FROM render_job_claim($1)`, [options.leaseSeconds ?? RENDER_LEASE_SECONDS]);
  const row = claimed.rows[0];
  if (row === undefined) return null;
  const { job_id: jobId, claim, attempts } = row;
  const finish = async (ending: Ending): Promise<RenderJobRun> => {
    const done = await db.query<{ done: boolean }>(`SELECT render_job_finish($1, $2, $3, $4, $5, $6) AS done`, [
      jobId,
      claim,
      'pdf' in ending ? ending.pdf : null,
      'pdf' in ending ? ending.pages : null,
      JSON.stringify(ending.warnings),
      'pdf' in ending ? null : ending.refusal,
    ]);
    if (done.rows[0]?.done !== true) return { jobId, result: 'lost' };
    return { jobId, result: 'pdf' in ending ? 'done' : 'refused' };
  };
  // Past the cap, earlier runs died before they finished: the renderer is not asked again.
  if (attempts > MAX_RENDER_ATTEMPTS) return finish({ refusal: 'gave_up', warnings: [] });
  const input = await db.query<{ input: unknown; creation_seconds: string; image_ids: string[]; images: Buffer[]; kind: string; quotes: string[] }>(
    `SELECT input, creation_seconds, image_ids, images, kind, quotes FROM render_job_input($1, $2)`,
    [jobId, claim],
  );
  const payload = input.rows[0];
  if (payload === undefined) return finish({ refusal: 'input', warnings: [] });
  let ending: Ending;
  try {
    const outcome = await options.render({
      issue: payload.input,
      creationSeconds: Number(payload.creation_seconds),
      images: payload.image_ids.map((id, i) => ({ id, bytes: payload.images[i] as Buffer })),
    });
    ending = endingOf(outcome);
    if (payload.kind === 'final' && 'pdf' in ending) {
      const refused = await gateRefusal(options.gate, ending.pdf, payload.quotes);
      if (refused !== null) ending = { refusal: 'gate', warnings: [...ending.warnings, { code: 'gate-refused', count: 1, detail: refused }] };
    }
  } catch (error) {
    if (!(error instanceof RetryableEngineError)) throw error;
    if (attempts < MAX_RENDER_ATTEMPTS) return { jobId, result: 'retry' };
    return finish({ refusal: 'gave_up', warnings: [] });
  }
  return finish(ending);
}

/** Runs until nothing is queued (at most `max` runs, a retry ending the drain); returns how many jobs ended. */
export async function drainRenderJobs(db: Query, options: RenderJobOptions & { max?: number }): Promise<number> {
  let ended = 0;
  for (let runs = 0; runs < (options.max ?? 100); runs++) {
    const run = await renderOne(db, options);
    if (run === null || run.result === 'retry') break;
    if (run.result !== 'lost') ended++;
  }
  return ended;
}

/** Drains the queue every `intervalMs` (default 2 s) until stopped; `onError` hears a failed drain, and the next still runs. */
export function startRenderJobs(options: RenderJobOptions & { db: Query; intervalMs?: number; onError?: (error: unknown) => void }): { stop(): Promise<void> } {
  const interval = options.intervalMs ?? 2_000;
  let stopped = false;
  let current: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const schedule = (): void => {
    timer = setTimeout(tick, interval);
    timer.unref();
  };
  function tick(): void {
    current = drainRenderJobs(options.db, options).then(
      () => undefined,
      (error: unknown) => options.onError?.(error),
    );
    void current.then(() => {
      if (!stopped) schedule();
    });
  }
  schedule();
  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await current;
    },
  };
}
