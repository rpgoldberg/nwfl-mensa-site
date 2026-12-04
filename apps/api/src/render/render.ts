// ============================================================================
// NEWS-RENDER R0: one issue render, from issue-render/1 input to PDF bytes,
// or a named refusal.
//
// Each render has a job directory of its own in the scratch folder (in the
// sidecar, a memory-backed emptyDir), mode 0700, removed afterwards, pass or
// fail:
//   job-XXXX/root/       Typst's --root: issue.json, issue.typ (the shipped
//                        template) and img/<uuid>.png for each image given,
//                        nothing else; the listing is checked before the
//                        compile (item 3);
//   job-XXXX/packages/   the package path and cache, empty, mode 0555 (item 4).
// The PDF comes back on Typst's stdout, capped as it streams (typst.ts); Typst
// writes no file. The fonts are read from their own folder (fonts.ts),
// outside the root.
//
// Refusal codes: input (prepare.ts refused it; Typst never ran), timeout,
// output (over the cap), limit (killed by a limit: memory, CPU), typst (it
// failed or wrote no PDF), aborted (the caller hung up), unavailable (the
// binary or prlimit could not start), root (the listing was not what was
// written). The warnings are kept on a refusal too.
// ============================================================================
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FONTS_DIR, type Coverage, loadCoverage } from './fonts.js';
import { type RenderImage, type RenderWarning, RenderInputError, RenderLimitError, prepareIssue } from './prepare.js';
import { DEFAULT_LIMITS, type TypstLimits, type TypstRun, runTypst, typstArgs } from './typst.js';

/** The shipped template, from src/render or dist/render alike. */
export const TEMPLATE = fileURLToPath(new URL('../../render/issue.typ', import.meta.url));
export const DEFAULT_TYPST = '/usr/local/bin/typst';

/** `busy`: the sidecar already holds as many requests as it may (service.ts); the worker retries later. */
export type RefusalCode = 'input' | 'timeout' | 'output' | 'limit' | 'typst' | 'aborted' | 'unavailable' | 'root' | 'busy';
export type RenderOutcome = { kind: 'pdf'; pdf: Buffer; warnings: RenderWarning[] } | { kind: 'refused'; code: RefusalCode; warnings: RenderWarning[]; detail?: string };

export interface RenderConfig {
  typst: string;
  /** Where job directories are made (the sidecar's memory-backed scratch). */
  scratch: string;
  limits?: TypstLimits;
  prlimit?: string;
  fonts?: string;
  template?: string;
  coverage?: Coverage;
  /** Milliseconds; Date.now unless a test says otherwise. */
  clock?: () => number;
  /** Tests only: runs on the written root before its listing is checked (N6's planted file). */
  inspectRoot?: (root: string) => void;
}

export interface RenderRequest {
  images: readonly RenderImage[];
  /** The PDF's creation time, seconds since 1970: the edition's frozen_at, so a re-render is identical (item 13). */
  creationSeconds: number;
  config: RenderConfig;
  signal?: AbortSignal;
}

let shipped: Coverage | undefined;

/** Every file and folder under `root`, relative, sorted. */
export function rootListing(root: string, at = ''): string[] {
  return readdirSync(path.join(root, at), { withFileTypes: true })
    .flatMap((entry) => {
      const rel = at === '' ? entry.name : `${at}/${entry.name}`;
      return entry.isDirectory() ? [rel, ...rootListing(root, rel)] : [rel];
    })
    .sort();
}

function refusedBy(run: TypstRun): RefusalCode | null {
  if (!run.started) return 'unavailable';
  if (run.aborted) return 'aborted';
  if (run.timedOut) return 'timeout';
  if (run.overflowed || run.signal === 'SIGXFSZ') return 'output';
  if (run.signal !== null) return 'limit';
  if (run.code === 126 || run.code === 127) return 'unavailable';
  if (run.code !== 0 || run.stdout === null || run.stdout.length === 0) return 'typst';
  return null;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** S4: a refusal's detail is counts and template locations only, never a diagnostic's message. */
function diagnosed(run: TypstRun): { detail?: string } {
  if (run.errors === 0 && run.warnings === 0) return {};
  const counts = `${plural(run.errors, 'error')}, ${plural(run.warnings, 'warning')}`;
  return { detail: run.diagnostics.length > 0 ? `${counts}: ${run.diagnostics.join('; ')}` : counts };
}

export async function renderIssue(input: unknown, request: RenderRequest): Promise<RenderOutcome> {
  const { config } = request;
  const limits = config.limits ?? DEFAULT_LIMITS;
  const clock = config.clock ?? Date.now;
  // S1: the wall time covers preparing the input too; Typst gets what is left.
  const deadline = clock() + limits.timeoutMs;
  const late: RenderOutcome = { kind: 'refused', code: 'limit', warnings: [], detail: new RenderLimitError().message };
  let prepared;
  try {
    prepared = prepareIssue(input, { coverage: config.coverage ?? (shipped ??= loadCoverage()), images: request.images, deadline, now: clock });
  } catch (error) {
    if (error instanceof RenderInputError) return { kind: 'refused', code: 'input', warnings: [], detail: error.message };
    if (error instanceof RenderLimitError) return late;
    throw error;
  }
  const left = deadline - clock();
  if (left <= 0) return late;
  const { warnings } = prepared;
  const job = path.join(config.scratch, `job-${randomBytes(9).toString('base64url')}`);
  const root = path.join(job, 'root');
  const packages = path.join(job, 'packages');
  try {
    mkdirSync(job, { mode: 0o700 });
    for (const sub of [root, path.join(root, 'img'), packages]) mkdirSync(sub, { mode: 0o700 });
    chmodSync(packages, 0o555);
    writeFileSync(path.join(root, 'issue.json'), JSON.stringify(prepared.data), { mode: 0o600 });
    copyFileSync(config.template ?? TEMPLATE, path.join(root, 'issue.typ'));
    chmodSync(path.join(root, 'issue.typ'), 0o600);
    for (const [id, bytes] of prepared.images) writeFileSync(path.join(root, 'img', `${id}.png`), bytes, { mode: 0o600 });
    config.inspectRoot?.(root);
    const expected = ['img', 'issue.json', 'issue.typ', ...[...prepared.images.keys()].map((id) => `img/${id}.png`)].sort();
    if (rootListing(root).join('\n') !== expected.join('\n')) return { kind: 'refused', code: 'root', warnings };
    const run = await runTypst({
      typst: config.typst,
      args: typstArgs({ root, fonts: config.fonts ?? FONTS_DIR, packages, creationSeconds: request.creationSeconds }),
      cwd: job,
      limits: { ...limits, timeoutMs: left },
      ...(config.prlimit === undefined ? {} : { prlimit: config.prlimit }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    const refused = refusedBy(run);
    if (refused !== null) return { kind: 'refused', code: refused, warnings, ...diagnosed(run) };
    return { kind: 'pdf', pdf: run.stdout as Buffer, warnings };
  } finally {
    rmSync(job, { recursive: true, force: true });
  }
}
