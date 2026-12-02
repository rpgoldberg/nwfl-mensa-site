// NEWS-RENDER R0: the render sidecar's own code, in this process, with stand-in "typst" scripts (shell
// builtins and exec only: under RLIMIT_NPROC=1 a script cannot fork). The real entry as PID 1 of a
// capped container, with the real binary, is test/render/sidecar.test.ts.
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { images, syntheticEdition } from '../../test/render/fixture.js';
import { RetryableEngineError } from '../pdf/regenerate.js';
import { encodeFrame } from '../pdf/engine-protocol.js';
import type { Sidecar } from '../pdf/sidecar.js';
import { RENDER_REQUEST_MAGIC, encodeRenderReply } from './protocol.js';
import { DEFAULT_RENDER_SOCKET, RENDER_SCRATCH, RENDER_SOCKET_DIR, renderSidecarMain, startRenderSidecar } from './service.js';
import { renderSocketPath, socketRender } from './socket-render.js';
import { DEFAULT_LIMITS } from './typst.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});
const SHARED = ['--shared-pid-namespace'];

function place(): { dir: string; socket: string; scratch: string; bin: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-rs-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ['sock', 'scratch', 'bin']) mkdirSync(path.join(dir, sub));
  return { dir, socket: path.join(dir, 'sock', 'render.sock'), scratch: path.join(dir, 'scratch'), bin: path.join(dir, 'bin') };
}
/** A stand-in typst in `bin`: what it prints on stdout is the PDF. */
function standIn(bin: string, name: string, body: string): string {
  const file = path.join(bin, name);
  writeFileSync(file, ['#!/bin/sh', body, ''].join('\n'));
  chmodSync(file, 0o700);
  return file;
}
const message = () => ({ issue: syntheticEdition(), creationSeconds: 4070908800, images: images() });

async function started(body: string, limits = DEFAULT_LIMITS): Promise<{ sidecar: Sidecar; socket: string; scratch: string; logged: string[] }> {
  const at = place();
  const logged: string[] = [];
  const sidecar = await startRenderSidecar({ path: at.socket, log: (line) => void logged.push(line), render: { typst: standIn(at.bin, 'typst', body), scratch: at.scratch, limits } });
  cleanup.push(() => sidecar.close());
  return { sidecar, socket: at.socket, scratch: at.scratch, logged };
}

describe('startRenderSidecar', () => {
  it('renders each request on a 0660 socket and answers with the PDF and its warnings', async () => {
    const { socket, scratch } = await started(`printf '%%PDF-1.7 stand-in'`);
    expect(lstatSync(socket).mode & 0o777).toBe(0o660);
    expect(await socketRender({ path: socket })(message())).toEqual({ kind: 'pdf', pdf: Buffer.from('%PDF-1.7 stand-in'), warnings: [] });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('answers a refusal, and keeps serving after a render that hit a limit', async () => {
    const { socket, logged } = await started('kill -ABRT $$');
    expect(await socketRender({ path: socket })(message())).toEqual({ kind: 'refused', code: 'limit', warnings: [] });
    expect(await socketRender({ path: socket })({ ...message(), issue: { schema: 'nope' } })).toMatchObject({ kind: 'refused', code: 'input' });
    expect(logged).toContain('a render was refused (limit)');
    expect(logged.filter((line) => line.includes('(input)'))).toEqual([]);
  });

  it('answers unavailable when its scratch folder is gone', async () => {
    const { socket, scratch } = await started('exit 0');
    rmSync(scratch, { recursive: true });
    expect(await socketRender({ path: socket })(message())).toEqual({ kind: 'refused', code: 'unavailable', warnings: [] });
  });

  it('holds at most 2 requests: a third is answered busy unread, and the worker gets a retryable error (S1)', async () => {
    const { socket, logged } = await started(`printf '%%PDF-1.7 slow'; exec sleep 1`);
    const ask = socketRender({ path: socket });
    const first = ask(message());
    const second = ask(message());
    await new Promise((resolve) => setTimeout(resolve, 300));
    await expect(ask(message())).rejects.toThrow(new RetryableEngineError('the render sidecar is busy: 2 requests held'));
    expect(await first).toMatchObject({ kind: 'pdf' });
    expect(await second).toMatchObject({ kind: 'pdf' });
    expect(await ask(message())).toMatchObject({ kind: 'pdf' });
    expect(logged).toContain('answered busy: 2 requests held');
  });

  it('drops a malformed request without a reply, and keeps serving', async () => {
    const { socket, logged } = await started(`printf '%%PDF-1.7 x'`);
    const conn = net.createConnection({ path: socket });
    conn.on('error', () => {});
    const closed = new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      conn.on('data', (c: Buffer) => chunks.push(c));
      conn.on('close', () => resolve(Buffer.concat(chunks)));
    });
    conn.write(encodeFrame(RENDER_REQUEST_MAGIC, { v: 1, issue: {}, creationSeconds: 0, images: [], extra: 'x' }));
    expect((await closed).length).toBe(0);
    expect(logged.some((line) => line.startsWith('refused a request: not a render request'))).toBe(true);
    expect(await socketRender({ path: socket })(message())).toMatchObject({ kind: 'pdf' });
  });
});

describe('socketRender (the worker side)', () => {
  it('fails retryably when the sidecar cannot be reached', async () => {
    const at = place();
    await expect(socketRender({ path: at.socket })(message())).rejects.toBeInstanceOf(RetryableEngineError);
  });

  it('refuses as input, without asking, an input over the header cap', async () => {
    const at = place();
    expect(await socketRender({ path: at.socket })({ ...message(), issue: 'x'.repeat(5 * 1024 * 1024) })).toEqual({ kind: 'refused', code: 'input', warnings: [], detail: 'the input is over the header cap' });
  });

  it('refuses as input, without asking, a request over the frame caps', async () => {
    const at = place();
    const big = { id: images()[0]?.id as string, bytes: Buffer.alloc(33 * 1024 * 1024) };
    expect(await socketRender({ path: at.socket })({ ...message(), images: [big] })).toEqual({ kind: 'refused', code: 'input', warnings: [], detail: 'the images are over the body cap' });
  });

  it('fails retryably on a reply it cannot use', async () => {
    const at = place();
    const server = net.createServer((conn) => conn.end(encodeFrame(Buffer.from('NRA1', 'latin1'), { v: 9 })));
    await new Promise<void>((resolve) => server.listen(at.socket, resolve));
    cleanup.push(() => void server.close());
    await expect(socketRender({ path: at.socket, timeoutMs: 5_000 })(message())).rejects.toThrow(/no usable reply: not a render reply/);
  });

  it('fails retryably on a busy reply that gives no count', async () => {
    const at = place();
    const server = net.createServer((conn) => conn.end(encodeRenderReply({ kind: 'refused', code: 'busy', warnings: [] })));
    await new Promise<void>((resolve) => server.listen(at.socket, resolve));
    cleanup.push(() => void server.close());
    await expect(socketRender({ path: at.socket, timeoutMs: 5_000 })(message())).rejects.toThrow(new RetryableEngineError('the render sidecar is busy: try again'));
  });

  it('reads NEWS_RENDER_SOCKET only directly in /run/news-render', () => {
    expect(renderSocketPath({})).toBeUndefined();
    expect(renderSocketPath({ NEWS_RENDER_SOCKET: '/run/news-render/render.sock' })).toBe('/run/news-render/render.sock');
    expect(() => renderSocketPath({ NEWS_RENDER_SOCKET: '/run/pdf-gate/gate.sock' })).toThrow(/NEWS_RENDER_SOCKET must be an absolute path directly in \/run\/news-render/);
  });
});

describe("renderSidecarMain (the render entry's logic)", () => {
  it('binds by default at /run/news-render/render.sock, its scratch /run/news-render-scratch', () => {
    expect(DEFAULT_RENDER_SOCKET).toBe(`${RENDER_SOCKET_DIR}/render.sock`);
    expect(RENDER_SOCKET_DIR).toBe('/run/news-render');
    expect(RENDER_SCRATCH).toBe('/run/news-render-scratch');
  });

  it('refuses an environment off the allow-list, unknown arguments and bad settings, exit 2', async () => {
    const at = place();
    const lines: string[] = [];
    expect(await renderSidecarMain([], { PGPASSWORD: 'canary' }, (line) => void lines.push(line))).toEqual({ code: 2 });
    expect(lines.join('\n')).toContain('PGPASSWORD');
    expect(lines.join('\n')).not.toContain('canary');
    const common = ['--socket-dir', path.dirname(at.socket), ...SHARED];
    for (const argv of [
      ['--bogus'],
      ['--scratch', 'relative'],
      ['--scratch', `${at.scratch}/../x`],
      ['--scratch', path.join(at.dir, 'missing')],
      ['--typst', 'typst'],
      ['--max-memory-mb', '0'],
      ['--max-memory-mb', '4097'],
      ['--timeout-ms', 'x'],
    ]) {
      expect(await renderSidecarMain([...argv, ...common, ...(argv[0] === '--scratch' ? [] : ['--scratch', at.scratch])], {}, () => {}), argv.join(' ')).toEqual({ code: 2 });
    }
  });

  it('starts with its binary, scratch, wall time and memory cap from its arguments, clears what a dead sidecar left in its scratch, and says it is listening', async () => {
    const at = place();
    mkdirSync(path.join(at.scratch, 'job-left-behind'));
    const typst = standIn(at.bin, 'typst', 'exec cat /proc/self/limits');
    const lines: string[] = [];
    const result = await renderSidecarMain(['--socket-dir', path.dirname(at.socket), ...SHARED, '--typst', typst, '--scratch', at.scratch, '--timeout-ms', '7000', '--max-memory-mb', '300'], {}, (line) => void lines.push(line));
    if (!('sidecar' in result)) throw new Error(lines.join('\n'));
    cleanup.push(() => result.sidecar.close());
    expect(lines).toContain('removed from its scratch folder before listening: job-left-behind');
    expect(lines.some((line) => line.startsWith('render sidecar listening'))).toBe(true);
    const outcome = await socketRender({ path: at.socket })(message());
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    const limits = outcome.pdf.toString('utf8');
    expect(limits).toMatch(/Max address space\s+314572800\s+314572800/);
    expect(limits).toMatch(/Max cpu time\s+8\s+8/);
  });

  it('exits 1 when it cannot listen', async () => {
    const at = place();
    expect(await renderSidecarMain(['--socket-dir', path.join(at.dir, 'none'), ...SHARED, '--scratch', at.scratch], {}, () => {})).toEqual({ code: 1 });
  });
});
