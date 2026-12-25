// A PDF answered from the copy in memory at its reader's pace, over a real connection and Astro's own writer.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { writeResponse } from 'astro/app/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiUnavailable, FILE_MAX_BYTES } from './api/client';
import { PROOF_MAX_BYTES } from './api/editor';
import { SPARE_CONNECTIONS } from '../../server/connection-limit.mjs';
import { createSiteServer } from '../../server/siteServer.mjs';
import type { Asker } from './file-room';
import { CALM_IDLE_MS, GRACE_MS, IDLE_MS, LEAST_MS, SLOWEST, calmTime, patience, pdfAnswer, readerGone, wholeTime } from './pdf-answer';
import { openFile, openOwn, sharedFiles } from './shared-files';

const MIB = 1024 * 1024;
const servers: http.Server[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const over of waits.splice(0)) over();
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
  await vi.waitFor(() => expect(readers()).toBe(0));
  sharedFiles.forget();
});

const readers = () => sharedFiles.held().readers;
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

/** Somebody waits for a place that no reader's leaving gives them, until the function answered is called. */
async function somebodyWaits(): Promise<() => void> {
  const { end } = sharedFiles.fill();
  const gone = new AbortController();
  const named = { kind: 'pdf' as const, filename: 'w.pdf', size: MIB, sha256: '0', audience: 'public' as const, token: false };
  void openFile({ id: 'w', head: () => Promise.resolve(named), read: () => Promise.reject(new Error('not read')) }, { who: 'person waits', signedIn: true }, gone.signal, 24 * 3_600_000);
  while (sharedFiles.held().waiting === 0) await new Promise(setImmediate);
  const over = () => {
    if (gone.signal.aborted) return;
    gone.abort();
    end();
  };
  waits.push(over);
  return over;
}
const waits: (() => void)[] = [];

let people = 0;
/** The file read into memory and answered, as somebody new each time (or `asker`); undefined when there was no room, or they left. */
async function answered(made: { size: number; body: ReadableStream<Uint8Array> }, headers: Record<string, string> = {}, asker: Asker = { who: `person ${++people}`, signedIn: true }): Promise<Response | undefined> {
  const file = await openOwn({ kind: 'pdf', filename: 'x.pdf', ...made }, asker, readerGone());
  return file.kind === 'pdf' ? pdfAnswer(file, headers) : undefined;
}

/** The site's server, answering every request with `make`'s file as Astro would. */
async function serve(make: () => ReturnType<typeof file>, asker?: () => Asker, connections?: { max: number }): Promise<number> {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const server = createSiteServer(async (_req, res) => {
    const made = make();
    await writeResponse((await answered(made, { 'Content-Type': 'application/pdf', 'Content-Length': String(made.size) }, asker?.())) ?? new Response('busy', { status: 503 }), res);
  }, connections && { connections });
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
    await vi.waitFor(() => expect(readers()).toBe(0));
  });

  it('finishes with the API at once for a reader who takes nothing, and writes no more than the connection takes', async () => {
    const made = file(9 * MIB);
    let answer: http.ServerResponse | undefined;
    const port = await serve(() => made);
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    await idle(port);
    await vi.waitFor(() => expect(made.seen.ended).toBe(true));
    expect(readers()).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(answer!.writableNeedDrain).toBe(true);
    // One piece at most waits in the answer: the rest is not written until the reader takes it.
    expect(answer!.writableLength).toBeLessThanOrEqual(128 * 1024);
  });

  it('gives the bytes back at once when the reader leaves, the answers waiting their turn on the connection too', async () => {
    const port = await serve(() => file(8 * MIB));
    const s = await idle(port, 3);
    await vi.waitFor(() => expect(readers()).toBe(3));
    s.destroy();
    await vi.waitFor(() => expect(readers()).toBe(0), { timeout: 900 });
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
    expect(readers()).toBe(2);
    // This one reads it all: the connection ends with it, and its bytes are given back.
    let got = 0;
    s.on('data', (d: Buffer) => (got += d.length));
    s.resume();
    await once(s, 'end');
    expect(got).toBeGreaterThan(size);
    await vi.waitFor(() => expect(readers()).toBe(1));
    other.destroy();
  });

  it('lets a reader go who never takes the end of a file, and what the connection holds with it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const size = 200 * 1024;
    const port = await serve(() => file(size));
    let answer: http.ServerResponse | undefined;
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    const s = await idle(port);
    const failed = new Promise((resolve) => s.once('close', resolve));
    while (!answer?.writableFinished) await new Promise(setImmediate);
    await new Promise(setImmediate);
    // Whether they take it slowly does not show here, so they have the time every file has.
    await somebodyWaits();
    await vi.advanceTimersByTimeAsync(LEAST_MS - 5_000);
    expect(readers()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    while (readers() > 0) await new Promise(setImmediate);
    s.resume();
    await failed;
  });

  it('gives a slow reader longer for the end of a file, which shows here only when all of it is taken', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const size = 2 * MIB;
    const port = await serve(() => file(size));
    let answer: http.ServerResponse | undefined;
    servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => (answer = res));
    const s = await idle(port);
    while (!answer?.writableFinished) await new Promise(setImmediate);
    await new Promise(setImmediate);
    await somebodyWaits();
    await vi.advanceTimersByTimeAsync(LEAST_MS - 5_000);
    expect(readers()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    while (readers() > 0) await new Promise(setImmediate);
    s.destroy();
  });

  it('holds nothing for a reader who left before their file came, and the next reader is served', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const made: Array<ReturnType<typeof file>> = [];
    let left = 0;
    const server = createSiteServer(async (req, res) => {
      // As for a reader who waits for a place, and leaves meanwhile: the file comes once the connection is gone.
      if (req.url === '/left.pdf') await new Promise((resolve) => req.socket.once('close', () => setImmediate(resolve)));
      made.push(file(8 * MIB));
      const given = await answered(made.at(-1)!);
      if (req.url === '/left.pdf') left++;
      await writeResponse(given ?? new Response('busy', { status: 503 }), res);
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
    expect(sharedFiles.held().bytes).toBe(0);
    expect(made.map(({ seen }) => seen)).toEqual(made.map(() => ({ read: 0, ended: false, letGo: true })));
    expect((await get(port)).status).toBe(200);
  });

  it('gives the bytes back once only, however often an answer ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const ended = (await answered(file(MIB)))!;
    await vi.advanceTimersByTimeAsync(patience(MIB) - 1000);
    const other = (await answered(file(MIB)))!;
    const over = await somebodyWaits();
    await vi.advanceTimersByTimeAsync(GRACE_MS);
    // Let go for taking nothing, and then ended by its own side too.
    expect(readers()).toBe(1);
    await ended.body!.cancel();
    expect(readers()).toBe(1);
    await other.body!.cancel();
    over();
    expect(sharedFiles.held().bytes).toBe(0);
  });

  it('lets the API go when the reader leaves while the file is still coming', async () => {
    const made = file(MIB, { endless: true });
    const port = await serve(() => made);
    const s = await idle(port);
    await vi.waitFor(() => expect(made.seen.read).toBeGreaterThan(0));
    s.destroy();
    await vi.waitFor(() => expect(made.seen.letGo).toBe(true));
    expect(sharedFiles.held().bytes).toBe(0);
  });

  it('counts in the room for files alone, never in the server’s total of the other large answers', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const size = 10 * MIB;
    const script = Buffer.alloc(MIB);
    const server = createSiteServer(
      async (req, res) => {
        if (req.url === '/script') return void res.end(script);
        const given = await answered(file(size), { 'Content-Type': 'application/pdf', 'Content-Length': String(size) }, { who: 'address 192.0.2.1', signedIn: false });
        await writeResponse(given ?? new Response('busy', { status: 503 }), res);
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
    await vi.waitFor(() => expect(readers()).toBe(1));
    expect((await fetch(`http://127.0.0.1:${port}/script`, { headers: from })).status).toBe(200);
    // A second fits into the same visitor's share beside the first.
    const second = await fetch(`http://127.0.0.1:${port}/`, { headers: from });
    expect([second.status, (await second.arrayBuffer()).byteLength]).toEqual([200, size]);
  });

  it('fails, with nothing sent and nothing held, when the file breaks off or is not its size', async () => {
    await expect(answered(file(MIB, { broken: true }))).rejects.toThrow('the api broke off');
    await expect(answered({ ...file(MIB), size: MIB + 1 })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(answered({ ...file(MIB), size: MIB - 1 })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(sharedFiles.held().bytes).toBe(0);
  });

  it('lets a reader go who takes nothing, and the connection with it', async () => {
    const port = await serve(() => file(9 * MIB));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const s = await idle(port);
    const closed = new Promise((resolve) => s.once('close', resolve));
    while (readers() === 0 || !servers[0]!.listening) await new Promise(setImmediate);
    // Until what fits the connection is written, each piece starts the wait again.
    for (let i = 0; i < 200; i++) await new Promise(setImmediate);
    await somebodyWaits();
    await vi.advanceTimersByTimeAsync(patience(9 * MIB) - 1);
    expect(readers()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    while (readers() > 0) await new Promise(setImmediate);
    s.resume();
    await closed;
  });


  it('gives its memory back once the reader is done with it', async () => {
    const alloc = vi.spyOn(Buffer, 'allocUnsafeSlow');
    const size = 200_000;
    const port = await serve(() => file(size));
    expect((await get(port)).body).toHaveLength(size);
    const memory = alloc.mock.results.map((r) => r.value as Buffer).find((b) => b.byteLength === size || b.buffer.byteLength === 0)!;
    await vi.waitFor(() => expect(memory.buffer.byteLength).toBe(0));
  });

  it('waits a while, and the time a slow but steady reader needs for what the connection takes at once', () => {
    expect(patience(0)).toBe(IDLE_MS);
    expect(patience(200_000)).toBe(IDLE_MS + 4_000);
    expect(patience(10 * MIB)).toBe(IDLE_MS + (1.5 * MIB * 1000) / SLOWEST);
    // The end: as long as what the connection held may take, however big the file.
    expect(patience(200_000, true)).toBe(IDLE_MS + 4_000);
    expect(patience(10 * MIB, true)).toBe(patience(20 * MIB, true));
    expect(patience(10 * MIB, true)).toBeGreaterThan(IDLE_MS + 80_000);
  });

  it('gives more time for a larger file, and a least time for any', () => {
    expect(wholeTime(9_500_000)).toBe(220_000);
    expect(wholeTime(950_000)).toBe(LEAST_MS);
    // An issue of the usual size, over a slow line.
    expect(950_000 / (LEAST_MS / 1000)).toBeLessThan(6_000);
  });

  it('gives a slow but steady reader the whole of the biggest files there are', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    for (const size of [FILE_MAX_BYTES, PROOF_MAX_BYTES]) {
      const reader = (await answered(file(size)))!.body!.getReader();
      const over = await somebodyWaits();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        await vi.advanceTimersByTimeAsync((value.length / SLOWEST) * 1000);
      }
      expect(got).toBe(size);
      over();
    }
  });

  it('lets a reader go once the whole time is up, however steadily they read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const reader = (await answered(file(2 * MIB)))!.body!.getReader();
    await somebodyWaits();
    for (let t = 0; t + 10_000 < LEAST_MS; t += 10_000) {
      expect((await reader.read()).done).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(readers()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(readers()).toBe(0);
    await expect(reader.read()).rejects.toThrow('let go');
  });

  describe('while nobody waits for a place', () => {
    /** `count` readers over connections, whose files are all with their connections, and who take nothing. */
    const silent = async (count: number, size: number) => {
      const port = await serve(() => file(size));
      const answers: http.ServerResponse[] = [];
      servers[0]!.prependListener('request', (_req, res: http.ServerResponse) => answers.push(res));
      for (let i = 0; i < count; i++) await idle(port);
      while (answers.length < count || answers.some((a) => !a.writableFinished)) await new Promise(setImmediate);
      await new Promise(setImmediate);
      return port;
    };
    const settle = async () => {
      for (let i = 0; i < 50; i++) await new Promise(setImmediate);
    };

    it('leaves a slow reader their place, far slower than one who keeps others waiting may be', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const size = 4_100_000;
      const reader = (await answered(file(size)))!.body!.getReader();
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
        await vi.advanceTimersByTimeAsync(value.length / 10);
      }
      expect(got).toBe(size);
      expect(calmTime(size)).toBeGreaterThan(2 * wholeTime(size));
    });

    it('leaves a silent reader their place for long, and not for ever', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      await silent(1, MIB);
      await vi.advanceTimersByTimeAsync(calmTime(MIB) - 1_000);
      await settle();
      expect(readers()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await settle();
      expect(readers()).toBe(0);
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const stopped = (await answered(file(9 * MIB)))!;
      await vi.advanceTimersByTimeAsync(CALM_IDLE_MS - 1);
      expect(readers()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readers()).toBe(0);
      await stopped.body!.cancel();
    });

    it('lets one go once somebody comes and waits, not at that very moment, and no more than it takes', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      await silent(3, MIB);
      // It is looked every GRACE_MS: here the next time comes before the grace is over.
      await vi.advanceTimersByTimeAsync(LEAST_MS + 6.4 * GRACE_MS);
      await settle();
      expect(readers()).toBe(3);
      const over = await somebodyWaits();
      await vi.advanceTimersByTimeAsync(GRACE_MS - 1);
      await settle();
      expect(readers()).toBe(3);
      for (let t = 0; t < 2 * GRACE_MS && readers() === 3; t += 500) {
        await vi.advanceTimersByTimeAsync(500);
        await settle();
      }
      // The first to go makes room for whoever waited.
      expect(readers()).toBe(2);
      over();
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(readers()).toBe(2);
    });

    it('gives the place of a silent reader to one who waits for it, and leaves a stranger theirs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const size = 5_000_000;
      const one: Asker = { who: 'person one', signedIn: true };
      const askers = [{ who: 'person two', signedIn: true }, one, one, one, one];
      const port = await serve(() => file(size), () => askers.shift()!);
      const connections: net.Socket[] = [];
      servers[0]!.prependListener('request', (req) => connections.push(req.socket));
      for (let i = 0; i < 5; i++) await idle(port);
      while (readers() < 5) await new Promise(setImmediate);
      await settle();
      await vi.advanceTimersByTimeAsync(LEAST_MS + 60_000);
      await settle();
      expect(readers()).toBe(5);
      const named = { kind: 'pdf' as const, filename: 'w.pdf', size, sha256: createHash('sha256').update(bytes(size)).digest('hex'), audience: 'public' as const, token: false };
      let given: string | undefined;
      const { body } = file(size);
      const opened = openFile({ id: 'w', head: () => Promise.resolve(named), read: () => Promise.resolve({ ...named, body }) }, one).then((got) => ((given = got.kind), got));
      for (let t = 0; t < 3 * GRACE_MS && given === undefined; t += 500) {
        await vi.advanceTimersByTimeAsync(500);
        await settle();
      }
      expect(given).toBe('pdf');
      const [stranger, ...theirs] = connections.map((c) => c.destroyed);
      const got = await opened;
      if (got.kind === 'pdf') got.leave();
      expect([stranger, theirs.filter(Boolean).length]).toEqual([false, 1]);
    });

    it('counts whom the server itself has no place for as waiting, while all its places are taken', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const port = await serve(() => file(200_000), undefined, { max: SPARE_CONNECTIONS + 3 });
      const connections: net.Socket[] = [];
      servers[0]!.prependListener('request', (req) => connections.push(req.socket));
      for (let i = 0; i < 3; i++) await idle(port);
      while (readers() < 3) await new Promise(setImmediate);
      await settle();
      await vi.advanceTimersByTimeAsync(LEAST_MS + 6.4 * GRACE_MS);
      await settle();
      expect(readers()).toBe(3);
      expect((await get(port)).status).toBe(503);
      await vi.advanceTimersByTimeAsync(GRACE_MS - 500);
      await settle();
      expect(readers()).toBe(3);
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      await settle();
      // One place is free by now, and the others keep theirs.
      expect(readers()).toBe(2);
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
      expect(readers()).toBe(2);
      expect((await get(port)).status).toBe(200);
    });

    it('gives the grace once, from the first of several who follow each other', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const port = await serve(() => file(200_000), undefined, { max: SPARE_CONNECTIONS + 3 });
      for (let i = 0; i < 3; i++) await idle(port);
      while (readers() < 3) await new Promise(setImmediate);
      await settle();
      await vi.advanceTimersByTimeAsync(LEAST_MS + 6.4 * GRACE_MS);
      await settle();
      for (let i = 0; i < 3; i++) {
        expect((await get(port)).status).toBe(503);
        expect(readers()).toBe(3);
        await vi.advanceTimersByTimeAsync(0.3 * GRACE_MS);
        await settle();
      }
      // The first came 0.9 of the grace ago, the last 0.3.
      expect(readers()).toBe(3);
      await vi.advanceTimersByTimeAsync(0.2 * GRACE_MS);
      await settle();
      expect(readers()).toBe(2);
    });

    it('counts them for as long as they were told to wait', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const port = await serve(() => file(200_000), undefined, { max: SPARE_CONNECTIONS + 2 });
      for (let i = 0; i < 2; i++) await idle(port);
      while (readers() < 2) await new Promise(setImmediate);
      await settle();
      expect((await get(port)).status).toBe(503);
      await vi.advanceTimersByTimeAsync(LEAST_MS + 6.4 * GRACE_MS);
      await settle();
      expect(readers()).toBe(2);
    });
  });
});
