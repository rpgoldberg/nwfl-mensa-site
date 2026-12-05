// ============================================================================
// NEWS-RENDER R0, items 4 and 5: one Typst compile, run as a child under hard
// limits.
//
//   - Arguments (typstArgs): one job; --pdf-standard ua-1, so the build fails
//     on any PDF/UA-1 violation (item 8); the shipped fonts only, no system
//     or embedded font; the creation time fixed (item 13); the package path
//     and its cache both an empty, read-only folder (item 4).
//   - oom_score_adj 1000 (A9 F1), set by util-linux choom before it execs
//     Typst: if the container's memory runs out, the kernel picks Typst, not
//     the sidecar's node.
//   - Limits (prlimitArgs), set by util-linux prlimit on itself before it
//     execs Typst: address space, RLIMIT_NPROC 1 (no thread, no process: the
//     kernel counts the uid's tasks, and the caller already has some), output
//     file size 0 (Typst writes the PDF to stdout and no file), CPU
//     seconds, open files, no core file (a 1-byte limit: A27). The 20 MB output cap holds on
//     stdout as it streams: past it the child is killed (S7). A wall timeout kills it (SIGKILL),
//     and so does the caller's abort. The container's own memory limit is the
//     outer bound (fc's manifest; README, "The render sidecar").
//   - Environment (TYPST_ENV): nothing but TYPST_IGNORE_EMBEDDED_FONTS and
//     every proxy variable pointed at a closed local port. Typst's only
//     network use is fetching an
//     @preview package; the template imports none and the data cannot write
//     markup, and if one were asked for, the fetch fails on this machine.
//   - stderr (S4): at most 64 KiB is read, and only the count of errors and
//     warnings and where each located one points in the template
//     (issue.typ:line:col) with its severity are kept: a diagnostic's message
//     can quote the data it failed on.
// ============================================================================
import { spawn } from 'node:child_process';

export interface TypstLimits {
  timeoutMs: number;
  maxOutputBytes: number;
  maxMemoryBytes: number;
}

/**
 * 256 MiB of address space. Measured with 0.15.1: the synthetic edition peaks at 13 MB resident, a
 * 100,000-character piece at 53 MB, a 100,000-character event title (one calendar cell) at 169 MB; a
 * 10,000-event edition needs about 580 MB and is refused (it aborts on the failed allocation, before any
 * cgroup OOM). With the sidecar's node and its memory-backed scratch: a 960 Mi container limit, 1.5 times the
 * 625 MiB peak measured in R0's fix round 1 (README, "The sidecar"; fc's manifest).
 */
export const DEFAULT_LIMITS: TypstLimits = { timeoutMs: 20_000, maxOutputBytes: 20 * 1024 * 1024, maxMemoryBytes: 256 * 1024 * 1024 };
export const PRLIMIT = '/usr/bin/prlimit';
/** util-linux choom, by absolute path (A9 F1, the PDF children's pattern, pdf/no-fork.ts). */
export const CHOOM = '/usr/bin/choom';
/** Typst's oom_score_adj: the kernel's first pick if the container's memory runs out, so the sidecar's node lives. */
export const TYPST_OOM_SCORE_ADJ = 1000;
const CLOSED = 'http://127.0.0.1:9';
export const TYPST_ENV: Readonly<Record<string, string>> = {
  HTTPS_PROXY: CLOSED,
  https_proxy: CLOSED,
  HTTP_PROXY: CLOSED,
  http_proxy: CLOSED,
  ALL_PROXY: CLOSED,
  all_proxy: CLOSED,
  NO_PROXY: '',
  no_proxy: '',
  // S8: the release binary (CI) embeds fonts and reads this; the image's build has none and no such
  // option, so it is set here rather than passed as --ignore-embedded-fonts, which that build refuses.
  TYPST_IGNORE_EMBEDDED_FONTS: 'true',
};
const MAX_STDERR = 64 * 1024;
const MAX_DIAGNOSTICS = 20;

export interface TypstPaths {
  root: string;
  fonts: string;
  packages: string;
  creationSeconds: number;
}

export function typstArgs(p: TypstPaths): string[] {
  if (!Number.isSafeInteger(p.creationSeconds) || p.creationSeconds < 0) throw new Error('the creation time must be a whole number of seconds from 0');
  return [
    'compile',
    '--root', p.root,
    '--font-path', p.fonts,
    '--ignore-system-fonts',
    '--package-path', p.packages,
    '--package-cache-path', p.packages,
    '--jobs', '1',
    '--pdf-standard', 'ua-1',
    '--creation-timestamp', String(p.creationSeconds),
    '--diagnostic-format', 'short',
    '--format', 'pdf',
    `${p.root}/issue.typ`,
    '-',
  ];
}

export function prlimitArgs(limits: TypstLimits): string[] {
  const pair = (n: number): string => `${n}:${n}`;
  // A27: the core limit is 1 byte, not 0. With a piped core_pattern (systemd-coredump on many nodes, WSL's crash
  // capture) the kernel ignores a limit of 0 and dumps anyway; only 1 skips the dump. A Typst core holds the issue's
  // text, members-only included, so none may ever be written.
  return [`--as=${pair(limits.maxMemoryBytes)}`, '--nproc=1:1', '--fsize=0:0', `--cpu=${pair(Math.ceil(limits.timeoutMs / 1000) + 1)}`, '--nofile=64:64', '--core=1:1', '--'];
}

export interface TypstRun {
  /** False when prlimit itself could not be started. */
  started: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  /** What it wrote to stdout (the PDF), or null when that passed the output cap and it was killed. */
  stdout: Buffer | null;
  overflowed: boolean;
  /** Errors and warnings in the stderr kept (the first 64 KiB). */
  errors: number;
  warnings: number;
  /** "issue.typ:<line>:<col> <severity>", at most 20. */
  diagnostics: string[];
}

const DIAGNOSTIC = /^(?:.*\/)?(issue\.typ:\d+:\d+): (error|warning)\b/;
const SEVERITY = /^(?:.*?: )?(error|warning):/;

export interface RunOptions {
  typst: string;
  args: readonly string[];
  cwd: string;
  limits: TypstLimits;
  prlimit?: string;
  signal?: AbortSignal;
  /** Another environment than TYPST_ENV: for tests only (item 4's proxy probe). */
  env?: Readonly<Record<string, string>>;
}

export function runTypst(options: RunOptions): Promise<TypstRun> {
  return new Promise((resolve) => {
    const outcome = { timedOut: false, aborted: false, overflowed: false };
    if (options.signal?.aborted) {
      resolve({ started: false, code: null, signal: null, ...outcome, aborted: true, stdout: null, errors: 0, warnings: 0, diagnostics: [] });
      return;
    }
    // prlimit sets the limits on itself and execs choom, which sets oom_score_adj and execs Typst: one pid, no fork.
    const child = spawn(options.prlimit ?? PRLIMIT, [...prlimitArgs(options.limits), CHOOM, '-n', String(TYPST_OOM_SCORE_ADJ), '--', options.typst, ...options.args], { cwd: options.cwd, env: { ...(options.env ?? TYPST_ENV) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let started = true;
    const out: Buffer[] = [];
    let outBytes = 0;
    // S7: the cap holds on the stream; past it the child is killed and nothing it wrote is kept.
    child.stdout.on('data', (chunk: Buffer) => {
      if (outcome.overflowed) return;
      outBytes += chunk.length;
      if (outBytes > options.limits.maxOutputBytes) {
        outcome.overflowed = true;
        out.length = 0;
        kill();
      } else out.push(chunk);
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR) stderr = (stderr + chunk).slice(0, MAX_STDERR);
    });
    const kill = (): void => void child.kill('SIGKILL');
    const timer = setTimeout(() => {
      outcome.timedOut = true;
      kill();
    }, options.limits.timeoutMs);
    const onAbort = (): void => {
      outcome.aborted = true;
      kill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', () => {
      started = false;
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      const lines = stderr.split('\n');
      const found = lines.flatMap((line) => {
        const m = DIAGNOSTIC.exec(line);
        return m ? [`${m[1]} ${m[2]}`] : [];
      });
      const severities = lines.flatMap((line) => SEVERITY.exec(line)?.[1] ?? []);
      resolve({
        started,
        code: started ? code : null,
        signal,
        ...outcome,
        stdout: outcome.overflowed ? null : Buffer.concat(out),
        errors: severities.filter((x) => x === 'error').length,
        warnings: severities.filter((x) => x === 'warning').length,
        diagnostics: found.slice(0, MAX_DIAGNOSTICS),
      });
    });
  });
}
