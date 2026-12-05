// NEWS-RENDER R0, items 4 and 5: how Typst is run. Stand-in "typst" scripts here (shell builtins and
// exec only: under RLIMIT_NPROC=1 a script cannot fork) show the limits, the environment and the
// outcomes; the real binary is run by test/render/*.test.ts.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CHOOM, DEFAULT_LIMITS, TYPST_ENV, prlimitArgs, runTypst, typstArgs } from './typst.js';

const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-typst-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const script = (name: string, body: string): string => {
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o700);
  return file;
};
const run = (typst: string, extra: Partial<Parameters<typeof runTypst>[0]> = {}) => runTypst({ typst, args: [], cwd: dir, limits: DEFAULT_LIMITS, ...extra });

describe('typstArgs', () => {
  it('compiles with one job, PDF/UA-1, the shipped fonts only, a fixed creation time and empty package folders', () => {
    expect(typstArgs({ root: '/j/root', fonts: '/f', packages: '/j/packages', creationSeconds: 4073587200 })).toEqual([
      'compile',
      '--root', '/j/root',
      '--font-path', '/f',
      '--ignore-system-fonts',
      '--package-path', '/j/packages',
      '--package-cache-path', '/j/packages',
      '--jobs', '1',
      '--pdf-standard', 'ua-1',
      '--creation-timestamp', '4073587200',
      '--diagnostic-format', 'short',
      '--format', 'pdf',
      '/j/root/issue.typ',
      '-',
    ]);
  });

  it('refuses a creation time that is not a whole number of seconds from 0', () => {
    for (const bad of [-1, 1.5, Number.NaN]) expect(() => typstArgs({ root: '/r', fonts: '/f', packages: '/p', creationSeconds: bad })).toThrow(/creation/);
  });
});

describe('prlimitArgs (item 5)', () => {
  it('caps address space, processes (no thread, no fork), file writes (none: the PDF goes to stdout), CPU time, open files and core dumps (1:1, not 0:0: a piped core_pattern ignores 0 and still dumps, A27)', () => {
    expect(prlimitArgs({ timeoutMs: 20_000, maxOutputBytes: 20 * 1024 * 1024, maxMemoryBytes: 1024 ** 3 })).toEqual([
      '--as=1073741824:1073741824',
      '--nproc=1:1',
      '--fsize=0:0',
      '--cpu=21:21',
      '--nofile=64:64',
      '--core=1:1',
      '--',
    ]);
  });

  it('defaults to a 20 s wall time, a 20 MB output and 256 MiB of address space (inside a 960 Mi container with the sidecar and its scratch)', () => {
    expect(DEFAULT_LIMITS).toEqual({ timeoutMs: 20_000, maxOutputBytes: 20 * 1024 * 1024, maxMemoryBytes: 256 * 1024 * 1024 });
  });
});

describe('runTypst', () => {
  it('runs it at oom_score_adj 1000, through choom by absolute path: a memory shortage kills Typst, not the sidecar\u2019s node (A9 F1)', async () => {
    expect(CHOOM).toBe('/usr/bin/choom');
    const run1 = await run(script('oom', 'exec cat /proc/self/oom_score_adj'));
    expect((run1.stdout as Buffer).toString('utf8').trim()).toBe('1000');
    expect(readFileSync('/proc/self/oom_score_adj', 'utf8').trim()).not.toBe('1000');
  });

  it('runs under the limits, with only the no-network environment (a stand-in reports both on stdout: it may write no file)', async () => {
    const limitsRun = await run(script('limits', 'exec cat /proc/self/limits'));
    expect(limitsRun).toMatchObject({ code: 0, timedOut: false, aborted: false });
    const limits = (limitsRun.stdout as Buffer).toString('utf8');
    expect(limits).toMatch(/Max processes\s+1\s+1/);
    expect(limits).toMatch(/Max file size\s+0\s+0/);
    expect(limits).toMatch(/Max address space\s+268435456\s+268435456/);
    // A27: 1 byte, not 0 (a piped core_pattern ignores 0).
    expect(limits).toMatch(/Max core file size\s+1\s+1/);
    const envRun = await run(script('env', 'exec env'));
    const seen: Record<string, string> = Object.fromEntries((envRun.stdout as Buffer).toString('utf8').trim().split('\n').map((line) => line.split(/=(.*)/s).slice(0, 2) as [string, string]));
    delete seen['PWD'];
    expect(seen).toEqual(TYPST_ENV);
  });

  it('points every proxy variable at a closed local port, so a download attempt never leaves the machine', () => {
    expect(TYPST_ENV).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', http_proxy: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', all_proxy: 'http://127.0.0.1:9', NO_PROXY: '', no_proxy: '' });
  });

  it('turns off Typst\u2019s embedded fonts by its environment, not a flag: a build without them (the image) has no such flag (S8)', () => {
    expect(TYPST_ENV['TYPST_IGNORE_EMBEDDED_FONTS']).toBe('true');
    expect(Object.keys(TYPST_ENV).sort()).toEqual(['ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'TYPST_IGNORE_EMBEDDED_FONTS', 'all_proxy', 'http_proxy', 'https_proxy', 'no_proxy']);
  });

  it('kills it at the wall timeout', async () => {
    const started = Date.now();
    const result = await run(script('slow', 'exec sleep 30'), { limits: { ...DEFAULT_LIMITS, timeoutMs: 300 } });
    expect(result).toMatchObject({ timedOut: true, signal: 'SIGKILL' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('kills it when the caller aborts', async () => {
    const controller = new AbortController();
    const pending = run(script('slow2', 'exec sleep 30'), { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await pending).toMatchObject({ aborted: true, signal: 'SIGKILL' });
    const already = new AbortController();
    already.abort();
    expect(await run(script('never', 'exit 0'), { signal: already.signal })).toMatchObject({ aborted: true });
  });

  it('hands back what it writes to stdout: the PDF', async () => {
    expect(await run(script('pdf', `printf '%%PDF-1.7 stand-in'`))).toMatchObject({ code: 0, overflowed: false, stdout: Buffer.from('%PDF-1.7 stand-in') });
  });

  it('kills it as soon as stdout passes the output cap (S7), keeping none of it', async () => {
    const result = await run(script('big', 'exec head -c 1000000 /dev/zero'), { limits: { ...DEFAULT_LIMITS, maxOutputBytes: 1024 } });
    expect(result).toMatchObject({ overflowed: true, signal: 'SIGKILL', stdout: null });
  });

  it('lets it write no file at all (SIGXFSZ)', async () => {
    const result = await run(script('file', `exec head -c 10 /dev/zero > "${path.join(dir, 'file.out')}"`));
    expect(result.signal).toBe('SIGXFSZ');
  });

  it('keeps only where a diagnostic points in the template and its severity, never its message (which can quote the data)', async () => {
    const typst = script('fail', [`echo '/j/root/issue.typ:12:3: error: the text "Kestrel Ambry" could not be displayed' >&2`, `echo 'warning: something about "Kestrel Ambry"' >&2`, `echo '/j/root/issue.typ:40:1: warning: unused' >&2`, 'exit 1'].join('\n'));
    const result = await run(typst);
    expect(result).toMatchObject({ code: 1, errors: 1, warnings: 2, diagnostics: ['issue.typ:12:3 error', 'issue.typ:40:1 warning'] });
    expect(JSON.stringify(result)).not.toContain('Kestrel');
  });

  it('keeps at most 20 diagnostics and 64 KiB of stderr', async () => {
    const typst = script('noisy', `i=0; while [ $i -lt 5000 ]; do echo "/r/issue.typ:$i:1: error: x" >&2; i=$((i+1)); done; exit 1`);
    const result = await run(typst);
    expect(result.diagnostics).toHaveLength(20);
    expect(result.errors).toBeGreaterThan(20);
    expect(result.errors).toBeLessThan(5000);
  });

  it('reports a binary it cannot start as not started', async () => {
    expect(await run(path.join(dir, 'missing'))).toMatchObject({ code: 127 });
    expect(await run('/bin/true', { prlimit: path.join(dir, 'no-prlimit') })).toMatchObject({ code: null, started: false });
  });
});
