// A PDF answered from memory at its reader's pace, over a real connection and Astro's own writer.
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { writeResponse } from 'astro/app/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FILE_MAX_BYTES } from './api/client';
import { PROOF_MAX_BYTES } from './api/editor';
import { createSiteServer } from '../../server/siteServer.mjs';
import { IDLE_MS, PDF_MEMORY, WHOLE_MS, patience, pdfAnswer, pdfBytesHeld, wholeTime } from './pdf-answer';

const MIB = 1024 * 1024;
const servers: http.Server[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
  await vi.waitFor(() => expect(pdfBytesHeld()).toEqual({ all: 0, signedOut: 0 }));
});

/** Bytes told by their place: byte n is n % 251. */
const PATTERN = Uint8Array.from({ length: 60_000 }, (_, i) => i % 251);

/** A file as the API sends it: `size` bytes in pieces, each byte told by its place; what became of the stream. */
function file(size: number, opts: { broken?: boolean; endless?: boolean } = {}) {
  const seen = { read: 0, ended: false, letGo: false };
  let at = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        if (opts.endless && at > 0) return new Promise(() => undefined);
        if (opts.broken && at > 0) return c.error(new Error('the api broke off'));
        const piece = PATTERN.slice(at % 251, (at % 251) + Math.min(50_000, size - at));
        at += piece.length;
        seen.read = at;
        if (piece.length > 0) c.enqueue(piece);
        if (at >= size) {
          seen.ended = true;
          c.close();
        }
      },
      cancel() {
        seen.letGo = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { size, body, seen };
}
const bytes = (size: number) => Buffer.alloc(size, PATTERN.subarray(0, 251));

/** The site's server, answering every request with `make`'s file as Astro would. */
async function serve(make: () => ReturnType<typeof file>, signedIn = false): Promise<number> {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const server = createSiteServer(async (req, res) => {
    const made = make();
    const answered = await pdfAnswer(made, { 'Content-Type': 'application/pdf', 'Content-Length': String(made.size) }, signedIn);
    // As Astro does for a HEAD request.
    const answer = answered ?? new Response('busy', { status: 503 });
    await writeResponse(req.method === 'HEAD' ? new Response(null, answer) : answer, res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
}

/** A connection that asks `times` over and reads nothing. */
async function idle(port: number, times = 1): Promise<net.Socket> {
  const s = net.connect(port, '127.0.0.1');
  sockets.push(s);
  s.pause();
  s.on('error', () => undefined);
  await once(s, 'connect');
  s.write('GET /a.pdf HTTP/1.1\r\nHost: localhost\r\n\r\n'.repeat(times));
  return s;
}

const get = (port: number, method = 'GET') =>
  new Promise<{ status: number | undefined; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http
      .request({ port, host: '127.0.0.1', path: '/a.pdf', method, agent: false }, (res) => {
        const got: Buffer[] = [];
        res.on('data', (d: Buffer) => got.push(d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(got) }));
        res.on('error', reject);
      })
      .on('error', reject)
      .end();
  });

describe('pdfAnswer', () => {
  it('gives a reader the whole file, byte for byte, and its bytes back', async () => {
    const port = await serve(() => file(3 * MIB + 17));
    const got = await get(port);
    expect(got.status).toBe(200);
    expect(got.headers['content-length']).toBe(String(3 * MIB + 17));
    expect(got.body.equals(bytes(3 * MIB + 17))).toBe(true);
    await vi.waitFor(() => expect(pdfBytesHeld()).toEqual({ all: 0, signedOut: 0 }));
  });

  it('answers HEAD with the same headers, and lets the file go unread, at once', async () => {
    const made: Array<ReturnType<typeof file>> = [];
    const port = await serve(() => (made.push(file(2 * MIB)), made.at(-1)!));
    const whole = await get(port);
    const head = await get(port, 'HEAD');
    // All but the date and whether the connection stays open.
    const same = (headers: http.IncomingHttpHeaders) => Object.entries(headers).filter(([name]) => !['date', 'connection', 'keep-alive'].includes(name));
    expect(head.status).toBe(200);
    expect(same(head.headers)).toEqual(same(whole.headers));
    expect(head.body).toHaveLength(0);
    expect(made[1]!.seen).toEqual({ read: 0, ended: false, letGo: true });
  });

  it('finishes with the API at once for a reader who takes nothing, and writes no more than the connection takes', async () => {
    const made = file(9 * MIB);
    let answer: http.ServerResponse | undefined;
    const port = await serve(() => made);
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    await idle(port);
    await vi.waitFor(() => expect(made.seen.ended).toBe(true));
    expect(pdfBytesHeld()).toEqual({ all: 9 * MIB, signedOut: 9 * MIB });
    await new Promise((r) => setTimeout(r, 200));
    expect(answer!.writableNeedDrain).toBe(true);
    // One piece at most waits in the answer: the rest is not written until the reader takes it.
    expect(answer!.writableLength).toBeLessThanOrEqual(128 * 1024);
  });

  it('gives the bytes back at once when the reader leaves, the answers waiting their turn on the connection too', async () => {
    const port = await serve(() => file(8 * MIB));
    const s = await idle(port, 3);
    await vi.waitFor(() => expect(pdfBytesHeld().all).toBe(24 * MIB));
    s.destroy();
    await vi.waitFor(() => expect(pdfBytesHeld().all).toBe(0), { timeout: 900 });
  });

  it('counts a file until its reader has taken the end of it, however little was left to write', async () => {
    const size = 200_000;
    const port = await serve(() => file(size));
    const s = await idle(port, 1);
    let answer: http.ServerResponse | undefined;
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    const other = await idle(port);
    await vi.waitFor(() => expect(answer?.writableFinished).toBe(true));
    await new Promise((r) => setTimeout(r, 300));
    expect(pdfBytesHeld().all).toBe(2 * size);
    // This one reads it all: the connection ends with it, and its bytes are given back.
    let got = 0;
    s.on('data', (d: Buffer) => (got += d.length));
    s.resume();
    await once(s, 'end');
    expect(got).toBeGreaterThan(size);
    await vi.waitFor(() => expect(pdfBytesHeld().all).toBe(size));
    other.destroy();
  });

  it('lets a reader go who never takes the end of a file, and what the connection holds with it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const size = 200 * 1024;
    const port = await serve(() => file(size));
    let answer: http.ServerResponse | undefined;
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    const s = await idle(port);
    const failed = new Promise((resolve) => s.once('close', resolve));
    while (!answer?.writableFinished) await new Promise(setImmediate);
    await new Promise(setImmediate);
    // Ten seconds more than the usual, for the 200 KB at the slowest pace.
    await vi.advanceTimersByTimeAsync(IDLE_MS + 9_000);
    expect(pdfBytesHeld().all).toBe(size);
    await vi.advanceTimersByTimeAsync(1_500);
    while (pdfBytesHeld().all > 0) await new Promise(setImmediate);
    s.resume();
    await failed;
  });

  it('holds nothing for a reader who left before their file came, and the next reader is served', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const made: Array<ReturnType<typeof file>> = [];
    let left = 0;
    const server = createSiteServer(async (req, res) => {
      // As for a reader who waits for a place, and leaves meanwhile: the file comes once the connection is gone.
      if (req.url === '/left.pdf') await new Promise((resolve) => req.socket.once('close', () => setImmediate(resolve)));
      made.push(file(8 * MIB));
      const answered = await pdfAnswer(made.at(-1)!, {}, false);
      if (req.url === '/left.pdf') left++;
      await writeResponse(answered ?? new Response('busy', { status: 503 }), res);
    });
    servers.push(server);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const port = (server.address() as net.AddressInfo).port;
    // More of them than there is room for, had each kept its bytes.
    for (let n = 0; n < 7; n++) {
      const s = net.connect(port, '127.0.0.1');
      sockets.push(s);
      await once(s, 'connect');
      const asked = once(server, 'request');
      s.write('GET /left.pdf HTTP/1.1\r\nHost: localhost\r\n\r\n');
      await asked;
      s.destroy();
    }
    await vi.waitFor(() => expect(left).toBe(7));
    expect(pdfBytesHeld()).toEqual({ all: 0, signedOut: 0 });
    expect(made.map(({ seen }) => seen)).toEqual(made.map(() => ({ read: 0, ended: false, letGo: true })));
    expect((await get(port)).status).toBe(200);
  });

  it('gives the memory back once all is written, though the bytes still count until the reader has them', async () => {
    const alloc = vi.spyOn(Buffer, 'allocUnsafeSlow');
    const size = 200_000;
    const port = await serve(() => file(size));
    let answer: http.ServerResponse | undefined;
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    await idle(port);
    await vi.waitFor(() => expect(answer?.writableFinished).toBe(true));
    const memory = alloc.mock.results.map((r) => r.value as Buffer).find((b) => b.byteLength === size || b.buffer.byteLength === 0)!;
    expect(memory).toBeDefined();
    await vi.waitFor(() => expect(memory.buffer.byteLength).toBe(0));
    expect(pdfBytesHeld()).toEqual({ all: size, signedOut: size });
  });

  it('gives the bytes back once only, however often an answer ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const ended = (await pdfAnswer(file(MIB), {}, false))!;
    await vi.advanceTimersByTimeAsync(patience(MIB) - 1000);
    const other = (await pdfAnswer(file(MIB), {}, false))!;
    await vi.advanceTimersByTimeAsync(1000);
    // Let go for taking nothing, and then ended by its own side too.
    expect(pdfBytesHeld()).toEqual({ all: MIB, signedOut: MIB });
    await ended.body!.cancel();
    expect(pdfBytesHeld()).toEqual({ all: MIB, signedOut: MIB });
    await other.body!.cancel();
    expect(pdfBytesHeld()).toEqual({ all: 0, signedOut: 0 });
  });

  it('lets the API go when the reader leaves while the file is still coming', async () => {
    const made = file(MIB, { endless: true });
    const port = await serve(() => made);
    const s = await idle(port);
    await vi.waitFor(() => expect(made.seen.read).toBeGreaterThan(0));
    s.destroy();
    await vi.waitFor(() => expect(made.seen.letGo).toBe(true));
    expect(pdfBytesHeld().all).toBe(0);
  });

  it('leaves room, past what signed-out readers may hold, for the biggest file there is (a proof, 20 MiB)', () => {
    expect(PDF_MEMORY.all - PDF_MEMORY.signedOut).toBeGreaterThanOrEqual(PROOF_MAX_BYTES);
    expect(PDF_MEMORY.signedOut).toBeGreaterThanOrEqual(40 * 1_000_000);
  });

  it('has no answer past the total, nor for signed-out readers past their part; the file is let go', async () => {
    const answers: Response[] = [];
    const size = 4 * MIB;
    const take = async (signedIn: boolean) => {
      const made = file(size);
      const got = await pdfAnswer(made, {}, signedIn);
      if (got) answers.push(got);
      else expect(made.seen).toEqual({ read: 0, ended: false, letGo: true });
      return got !== undefined;
    };
    for (let held = 0; held + size <= PDF_MEMORY.signedOut; held += size) expect(await take(false)).toBe(true);
    expect(await take(false)).toBe(false);
    for (let held = PDF_MEMORY.signedOut; held + size <= PDF_MEMORY.all; held += size) expect(await take(true)).toBe(true);
    expect(await take(true)).toBe(false);
    // One reader done makes room for one.
    expect((await answers.shift()!.arrayBuffer()).byteLength).toBe(size);
    expect(await take(true)).toBe(true);
    for (const a of answers) await a.body!.cancel();
    expect(pdfBytesHeld()).toEqual({ all: 0, signedOut: 0 });
  });

  it('has no answer past the visitor’s own share either: the file is let go unread, and others have theirs', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const size = 10 * MIB;
    const made: ReturnType<typeof file>[] = [];
    const server = createSiteServer(
      async (_req, res) => {
        const f = file(size);
        made.push(f);
        const answered = await pdfAnswer(f, { 'Content-Type': 'application/pdf', 'Content-Length': String(size) }, false);
        await writeResponse(answered ?? new Response('busy', { status: 503 }), res);
      },
      { connections: { shares: true } },
    );
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as net.AddressInfo;
    const from = (ip: string) => ({ 'l5d-client-id': 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example', 'cf-connecting-ip': ip });
    const hold = async (ip: string) => {
      const s = net.connect(port, '127.0.0.1');
      sockets.push(s);
      s.on('error', () => undefined);
      s.pause();
      s.write(`GET / HTTP/1.1\r\nHost: x\r\n${Object.entries(from(ip)).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
      await once(s, 'connect');
    };
    await hold('192.0.2.1');
    await hold('192.0.2.1');
    await vi.waitFor(() => expect(pdfBytesHeld().all).toBe(2 * size));
    const mine = await fetch(`http://127.0.0.1:${port}/`, { headers: from('192.0.2.1') });
    expect(mine.status).toBe(503);
    expect(made[2]!.seen).toMatchObject({ read: 0, letGo: true });
    expect(pdfBytesHeld().all).toBe(2 * size);
    const other = await fetch(`http://127.0.0.1:${port}/`, { headers: from('192.0.2.2') });
    expect(other.status).toBe(200);
    expect((await other.arrayBuffer()).byteLength).toBe(size);
  });

  it('counts once: in its own total and its visitor’s share, never in the total of the other large answers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const size = 10 * MIB;
    const script = Buffer.alloc(MIB);
    const server = createSiteServer(
      async (req, res) => {
        if (req.url === '/script') return void res.end(script);
        const answered = await pdfAnswer(file(size), { 'Content-Type': 'application/pdf', 'Content-Length': String(size) }, false);
        await writeResponse(answered ?? new Response('busy', { status: 503 }), res);
      },
      // Room for one other large answer, and none for a PDF.
      { connections: { shares: true, budget: MIB } },
    );
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as net.AddressInfo;
    const from = { 'l5d-client-id': 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example', 'cf-connecting-ip': '192.0.2.1' };
    const idle = net.connect(port, '127.0.0.1').on('error', () => undefined);
    sockets.push(idle);
    idle.pause();
    idle.write(`GET / HTTP/1.1\r\nHost: x\r\n${Object.entries(from).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
    await vi.waitFor(() => expect(pdfBytesHeld().all).toBe(size));
    expect((await fetch(`http://127.0.0.1:${port}/script`, { headers: from })).status).toBe(200);
    // A share of 24 MB: a second of 10 fits beside the first, as it would not if either counted twice.
    const second = await fetch(`http://127.0.0.1:${port}/`, { headers: from });
    expect([second.status, (await second.arrayBuffer()).byteLength]).toEqual([200, size]);
  });

  it('fails, with nothing sent and nothing held, when the file breaks off or is not its size', async () => {
    await expect(pdfAnswer(file(MIB, { broken: true }), {}, false)).rejects.toThrow('the api broke off');
    await expect(pdfAnswer({ ...file(MIB), size: MIB + 1 }, {}, false)).rejects.toThrow('not the size');
    expect(pdfBytesHeld().all).toBe(0);
  });

  it('gives each reader their own bytes', async () => {
    const [a, b] = await Promise.all([pdfAnswer(file(1000), {}, false), pdfAnswer(file(1000), {}, true)]);
    const [x, y] = [(await a!.body!.getReader().read()).value!, (await b!.body!.getReader().read()).value!];
    expect(x.buffer).not.toBe(y.buffer);
    x.fill(0);
    expect(Buffer.from(y).equals(bytes(1000))).toBe(true);
  });

  it('waits 30 seconds, and the time a slow but steady reader needs for what the connection takes at once', () => {
    expect(patience(0)).toBe(IDLE_MS);
    expect(patience(200 * 1024)).toBe(IDLE_MS + 10_000);
    expect(patience(10 * MIB)).toBe(IDLE_MS + 76_800);
    // The end: as long as the whole file takes.
    expect(patience(10 * MIB, true)).toBe(IDLE_MS + 512_000);
  });

  it('lets a reader go who takes nothing, and the connection with it', async () => {
    const port = await serve(() => file(9 * MIB));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const s = await idle(port);
    const closed = new Promise((resolve) => s.once('close', resolve));
    while (pdfBytesHeld().all === 0 || !servers[0]!.listening) await new Promise(setImmediate);
    // Until what fits the connection is written, each piece starts the wait again.
    for (let i = 0; i < 200; i++) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync(patience(9 * MIB) - 1);
    expect(pdfBytesHeld().all).toBe(9 * MIB);
    await vi.advanceTimersByTimeAsync(1);
    while (pdfBytesHeld().all > 0) await new Promise(setImmediate);
    s.resume();
    await closed;
  });

  it('gives a slow but steady reader the whole of the biggest files there are', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const size of [FILE_MAX_BYTES, PROOF_MAX_BYTES]) {
      const reader = (await pdfAnswer(file(size), {}, true))!.body!.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        await vi.advanceTimersByTimeAsync((value.length / (20 * 1024)) * 1000);
      }
      expect(got).toBe(size);
    }
  });

  it('has a longer whole time for a big file only', () => {
    expect(wholeTime(1_000_000)).toBe(WHOLE_MS);
    expect(wholeTime(FILE_MAX_BYTES)).toBe(IDLE_MS + 512_000);
  });

  it('lets a reader go once the whole time is up, however steadily they read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = (await pdfAnswer(file(2 * MIB), {}, false))!.body!.getReader();
    for (let t = 0; t + 20_000 < WHOLE_MS; t += 20_000) {
      expect((await reader.read()).done).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(pdfBytesHeld().all).toBe(2 * MIB);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pdfBytesHeld().all).toBe(0);
    await expect(reader.read()).rejects.toThrow('let go');
  });
});
