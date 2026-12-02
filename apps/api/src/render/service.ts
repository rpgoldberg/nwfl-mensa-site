// ============================================================================
// NEWS-RENDER R0, D6: the issue renderer as a sidecar process of its own,
// `node --disable-sigusr1 dist/render/render-sidecar.js`, from the same
// image as the API and the worker, meant for a container of its own in the
// worker's pod (fc's manifest; README, "The render sidecar"): its own uid,
// no Secret, a read-only root, no ports, its own emptyDir at /run/news-render
// that only it and the worker mount, a memory-backed emptyDir at
// /run/news-render-scratch (160 Mi) for its job folders, and a 960 Mi memory
// limit (README: 1.5 times the measured peak).
// It is served by the PDF sidecars' code (pdf/sidecar.ts): the same
// allow-listed environment, directory rule, framing, caps, socket watch,
// PID-1 rule and namespace clearing before every reply.
//
// Per connection: one render request (protocol.ts). The input, the creation
// time and the images go to render.ts renderIssue, which runs Typst under
// its limits (typst.ts); the reply is the PDF and its warnings, or a named
// refusal. A render that hits a limit is refused and the sidecar serves the
// next one: Typst is a child, and only the child is killed. It holds at
// most MAX_HELD requests, the one rendering included; a connection past
// that is answered busy, unread (S1).
// ============================================================================
import { readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { type MainOptions, type ServeOptions, type Sidecar, type SidecarSpec, prepareSidecar, serveFrames, startPrepared, wholeArgument } from '../pdf/sidecar.js';
import { MAX_RENDER_BODY_BYTES, MAX_RENDER_HEADER_BYTES, RENDER_REQUEST_MAGIC, decodeRenderRequest, encodeRenderReply } from './protocol.js';
import { DEFAULT_TYPST, type RenderConfig, type RenderOutcome, renderIssue } from './render.js';
import { DEFAULT_LIMITS } from './typst.js';

export const RENDER_SOCKET_DIR = '/run/news-render';
export const DEFAULT_RENDER_SOCKET = `${RENDER_SOCKET_DIR}/render.sock`;
export const RENDER_SCRATCH = '/run/news-render-scratch';
const MAX_MEMORY_MB = 4096;
/** Requests held at once, the one rendering included (S1): a third is answered busy, unread. */
export const MAX_HELD = 2;

export interface RenderSidecarOptions extends ServeOptions {
  render: RenderConfig;
}

/** The render sidecar: one render per connection, Typst a child of its own under its limits. */
export function startRenderSidecar(options: RenderSidecarOptions): Promise<Sidecar> {
  return serveFrames(options, {
    magic: RENDER_REQUEST_MAGIC,
    maxHeader: MAX_RENDER_HEADER_BYTES,
    maxBody: MAX_RENDER_BODY_BYTES,
    decode: decodeRenderRequest,
    held: { max: MAX_HELD, busy: (held) => encodeRenderReply({ kind: 'refused', code: 'busy', warnings: [], detail: `${held} requests held` }) },
    run: async (message, signal) => {
      let outcome: RenderOutcome;
      try {
        outcome = await renderIssue(message.issue, { images: message.images, creationSeconds: message.creationSeconds, config: options.render, signal });
      } catch {
        outcome = { kind: 'refused', code: 'unavailable', warnings: [] };
      }
      if (outcome.kind === 'refused' && outcome.code !== 'input') options.log(`a render was refused (${outcome.code})`);
      return encodeRenderReply(outcome);
    },
  });
}

const RENDER_SPEC: SidecarSpec = {
  what: 'render',
  dir: RENDER_SOCKET_DIR,
  file: 'render.sock',
  options: { typst: { type: 'string' }, scratch: { type: 'string' }, 'max-memory-mb': { type: 'string' } },
  usage: 'render-sidecar [--socket <path in /run/news-render>] [--timeout-ms <ms>] [--max-memory-mb <MiB>] [--typst <binary>] [--scratch <dir>] [--socket-dir <dir>] [--shared-pid-namespace]',
};

const absolute = (value: string): boolean => path.posix.isAbsolute(value) && path.posix.normalize(value) === value && !value.endsWith('/');

/**
 * The render entry's logic (render-sidecar.ts): pdf/sidecar.ts prepareSidecar's checks (exit 2), then its
 * own: --typst <binary> (absolute; default /usr/local/bin/typst), --scratch <dir> (absolute, an existing
 * folder; default /run/news-render-scratch, emptied before it listens: a dead sidecar's job folders),
 * --max-memory-mb <MiB> (Typst's address space, default 256), --timeout-ms (each render's wall time,
 * default 20000). Then listen (exit 1 when it cannot).
 */
export async function renderSidecarMain(argv: readonly string[], env: NodeJS.ProcessEnv, log: (line: string) => void, options: MainOptions = {}): Promise<{ code: number } | { sidecar: Sidecar }> {
  const prepared = prepareSidecar(RENDER_SPEC, argv, env, log, options);
  if ('code' in prepared) return prepared;
  const typst = (prepared.values['typst'] as string | undefined) ?? DEFAULT_TYPST;
  const scratch = (prepared.values['scratch'] as string | undefined) ?? RENDER_SCRATCH;
  if (!absolute(typst)) {
    log('--typst must be an absolute path');
    return { code: 2 };
  }
  let isFolder: boolean;
  try {
    isFolder = absolute(scratch) && statSync(scratch).isDirectory();
  } catch {
    isFolder = false;
  }
  if (!isFolder) {
    log('--scratch must be the absolute path of an existing folder');
    return { code: 2 };
  }
  const memory = wholeArgument(prepared.values['max-memory-mb'], MAX_MEMORY_MB);
  if (Number.isNaN(memory)) {
    log(`--max-memory-mb must be a whole number from 1 to ${MAX_MEMORY_MB}`);
    return { code: 2 };
  }
  const left = readdirSync(scratch).sort();
  for (const name of left) rmSync(path.join(scratch, name), { recursive: true, force: true });
  if (left.length > 0) log(`removed from its scratch folder before listening: ${left.join(', ')}`);
  const limits = {
    ...DEFAULT_LIMITS,
    ...(prepared.timeoutMs === undefined ? {} : { timeoutMs: prepared.timeoutMs }),
    ...(memory === undefined ? {} : { maxMemoryBytes: memory * 1024 * 1024 }),
  };
  return startPrepared('render', prepared, log, () =>
    startRenderSidecar({
      path: prepared.socket,
      log,
      onFatal: prepared.onFatal,
      ...(prepared.sweep === undefined ? {} : { sweep: prepared.sweep }),
      render: { typst, scratch, limits },
    }),
  );
}
