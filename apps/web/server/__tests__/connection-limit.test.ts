// The web server's limit on open connections (connection-limit.mjs), over real sockets, on a server with few places.
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bodyMayTake } from '../answer.mjs';
import { BODY_MS, DEFAULT_MAX_CONNECTIONS, LONGEST_BODY_MS, SPARE_CONNECTIONS, connectionLimit, maxConnections } from '../connection-limit.mjs';
import { createSiteServer } from '../siteServer.mjs';
import { start } from '../start.mjs';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
type Limits = { max?: number; stallMs?: number; slowest?: number; headersMs?: number; requestMs?: number; bodyMs?: number; idleMs?: number; checkMs?: number; everyMs?: number; log?: (line: string) => void };

let server: http.Server | undefined;
const sockets: net.Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));
  }
  server = undefined;
});

/** /hold answers only when released; /big sends 8 MB; anything else answers at once. */
async function serve(limits: Limits = {}, handler?: Handler) {
  const held: http.ServerResponse[] = [];
  let served = 0;
  const own: Handler = (req, res) => {
    served++;
    if (req.url === '/hold') held.push(res);
    else if (req.url === '/big') res.end(Buffer.alloc(8 * 1024 * 1024));
    else if (req.method === 'POST') req.on('end', () => res.end('read')).resume();
    else res.end('page');
  };
  server = createSiteServer(handler ?? own, { connections: { log: () => undefined, ...limits } });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { port, held, served: () => served };
}

interface Raw {
  socket: net.Socket;
  text: () => string;
  /** How it ended: "end" by the server's own close, or the error's code. */
  ended: Promise<string>;
}
/** A connection that sends `head` and is then left alone. */
async function raw(port: number, head = ''): Promise<Raw> {
  const socket = net.connect(port, '127.0.0.1');
  sockets.push(socket);
  let text = '';
  let how = '';
  socket.on('data', (d) => (text += d.toString()));
  socket.on('end', () => (how ||= 'end'));
  const ended = new Promise<string>((resolve) => {
    socket.on('error', (e: NodeJS.ErrnoException) => (how = String(e.code)));
    socket.on('close', () => resolve(how));
  });
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  if (head) socket.write(head);
  return { socket, text: () => text, ended };
}
const get = (path: string, close = true) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n${close ? 'Connection: close\r\n' : ''}\r\n`;
const ask = async (port: number, path: string) => {
  const r = await raw(port, get(path));
  const how = await r.ended;
  return { status: Number(r.text().split(' ')[1]), text: r.text(), how };
};
const open = () => new Promise<number>((resolve, reject) => server!.getConnections((e, n) => (e ? reject(e) : resolve(n))));
const until = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 10_000, interval: 10 });

const MAX = SPARE_CONNECTIONS + 8; // eight served at once

describe('maxConnections (MAX_CONNECTIONS)', () => {
  it('has a default, and takes a whole number within its range', () => {
    expect(DEFAULT_MAX_CONNECTIONS).toBe(256);
    expect([undefined, ''].map((v) => maxConnections({ MAX_CONNECTIONS: v }))).toEqual([256, 256]);
    expect(['32', '300', '4096'].map((v) => maxConnections({ MAX_CONNECTIONS: v }))).toEqual([32, 300, 4096]);
  });

  it.each(['0', '31', '4097', '-1', '1e3', '64.5', ' 64', 'many', 'Infinity'])('refuses %j, by name', (value) => {
    expect(() => maxConnections({ MAX_CONNECTIONS: value })).toThrow('MAX_CONNECTIONS must be a whole number from 32 to 4096');
  });

  it('is what the server starts with, and a bad one stops the start', async () => {
    const boot = (env: Record<string, string>) =>
      start({ env: { PORT: '0', HOST: '127.0.0.1', ...env }, proc: { once: vi.fn(), exit: vi.fn() }, log: () => undefined, loadHandler: async () => ({ handler: (_req, res) => res.end('page') }) });
    server = await boot({ MAX_CONNECTIONS: '40' });
    expect(server.maxConnections).toBe(40 + SPARE_CONNECTIONS);
    await expect(boot({ MAX_CONNECTIONS: 'lots' })).rejects.toThrow('MAX_CONNECTIONS');
  });
});

describe('when the server is busy', () => {
  const fill = async (port: number, held: unknown[]) => {
    const all = await Promise.all(Array.from({ length: MAX - SPARE_CONNECTIONS }, () => raw(port, get('/hold'))));
    await until(() => held.length === all.length);
    return all;
  };

  it('the next page is a short one in plain words, at once; the health check still answers; a freed place serves again', async () => {
    const { port, held, served } = await serve({ max: MAX });
    const holders = await fill(port, held);
    const before = served();
    const refused = await ask(port, '/about');
    expect(refused.status).toBe(503);
    expect(refused.how).toBe('end');
    expect(refused.text).toMatch(/\r\nRetry-After: 30\r\n/i);
    expect(refused.text).toMatch(/\r\nConnection: close\r\n/i);
    expect(refused.text).toMatch(/\r\nCache-Control: no-store\r\n/i);
    expect(refused.text).toMatch(/\r\nContent-Security-Policy: default-src 'self'/i);
    expect(refused.text).toContain('The site is very busy');
    expect(served()).toBe(before);
    for (let i = 0; i < 3; i++) expect(await ask(port, '/healthz')).toMatchObject({ status: 200, how: 'end' });

    held[0]!.end('released');
    await holders[0]!.ended;
    expect(await ask(port, '/about')).toMatchObject({ status: 200 });
    for (const res of held) res.end();
  });

  it('refuses a HEAD without a body, and a form without reading it', async () => {
    const { port, held } = await serve({ max: MAX });
    await fill(port, held);
    const head = await raw(port, 'HEAD /about HTTP/1.1\r\nHost: localhost\r\n\r\n');
    expect(await head.ended).toBe('end');
    expect(head.text()).toMatch(/^HTTP\/1\.1 503 [\s\S]*\r\n\r\n$/);
    const form = await raw(port, `POST /prefs HTTP/1.1\r\nHost: localhost\r\nContent-Length: 60000\r\n\r\n${'x'.repeat(1000)}`);
    await form.ended;
    expect(form.text()).toMatch(/^HTTP\/1\.1 503 /);
  });

  it('has at most the limit open, and answers the health check', async () => {
    const { port, held } = await serve({ max: MAX });
    await fill(port, held);
    await Promise.all(Array.from({ length: 200 }, () => raw(port).catch(() => undefined)));
    expect(await ask(port, '/healthz')).toMatchObject({ status: 200 });
    expect(await open()).toBeLessThanOrEqual(MAX);
    expect(held.every((res) => !res.destroyed)).toBe(true);
  });
});

describe('connections without a request under way', () => {
  it.each([
    ['nothing sent', '', 'end'],
    ['half a header', 'GET /about HTTP/1.1\r\nHost: loc', 'end'],
    // Reset, so that nothing its reader never took stays behind on the server.
    ['kept open after an answer', get('/about', false), 'ECONNRESET'],
  ])('%s: the oldest is closed for a newcomer, who is served', async (_label, head, how) => {
    const { port } = await serve({ max: MAX });
    const waiting: Raw[] = [];
    for (let i = 0; i < MAX; i++) {
      const w = await raw(port, head);
      waiting.push(w);
      if (head.endsWith('\r\n\r\n')) await until(() => w.text().includes('page'));
    }
    await until(async () => (await open()) === MAX);
    expect(await ask(port, '/about')).toMatchObject({ status: 200, how: 'end' });
    expect(await waiting[0]!.ended).toBe(how);
    expect(waiting.slice(1).every((w) => !w.socket.destroyed)).toBe(true);
    expect(await ask(port, '/healthz')).toMatchObject({ status: 200 });
  });

  it('make room for every visitor who sends one', async () => {
    const { port } = await serve({ max: MAX });
    let stop = false;
    const others = (async () => {
      while (!stop) await Promise.all(Array.from({ length: 5 }, () => raw(port).catch(() => undefined)));
    })();
    const seen: number[] = [];
    for (let i = 0; i < 20; i++) seen.push((await ask(port, i % 2 ? '/about' : '/healthz')).status);
    stop = true;
    await others;
    expect(seen).toEqual(Array<number>(20).fill(200));
    expect(await open()).toBeLessThanOrEqual(MAX);
  });

  it('keeps a connection that is being served, whatever its age', async () => {
    const { port, held } = await serve({ max: MAX });
    const oldest = await raw(port, get('/hold'));
    await until(() => held.length === 1);
    for (let i = 0; i < MAX * 2; i++) await raw(port);
    held[0]!.end('at last');
    expect(await oldest.ended).toBe('end');
    expect(oldest.text()).toContain('at last');
  });
});

describe('several requests sent at once on one connection', () => {
  it('hold one place until the last is answered, and then the connection waits like any other', async () => {
    const { port, held } = await serve({ max: MAX });
    const both = await raw(port, get('/hold', false) + get('/hold', false));
    await until(() => held.length === 2);
    held[0]!.end('first');
    await until(() => both.text().includes('first'));
    // Still being served: newcomers close each other, not this one.
    for (let i = 0; i < MAX * 2; i++) await raw(port);
    held[1]!.end('second');
    await until(() => both.text().includes('second'));
    expect(both.socket.destroyed).toBe(false);
    // Now it waits, behind those already waiting: enough newcomers close it.
    for (let i = 0; i < MAX * 2; i++) await raw(port);
    expect(await both.ended).toBe('ECONNRESET');
  });
});

describe('the time limits', () => {
  it('are set for the header, a body, a page that asks for more, and silence', async () => {
    await serve();
    expect([BODY_MS, LONGEST_BODY_MS]).toEqual([30_000, 150_000]);
    expect(server).toMatchObject({ headersTimeout: 10_000, requestTimeout: 160_000, timeout: 120_000, keepAliveTimeout: 5000, maxConnections: 256 + SPARE_CONNECTIONS });
  });

  it('end a header that never finishes with a 408', async () => {
    const { port } = await serve({ headersMs: 200, requestMs: 5000, checkMs: 50 });
    const slow = await raw(port, 'GET /about HTTP/1.1\r\nHost: loc');
    expect(await slow.ended).toBe('end');
    expect(slow.text()).toMatch(/^HTTP\/1\.1 408 /);
  });

  it('end a form that does not arrive in time with a 408, and its place is free again', async () => {
    const { port } = await serve({ max: MAX, headersMs: 1500, requestMs: 1500, checkMs: 50 });
    const slow = await Promise.all(Array.from({ length: MAX - SPARE_CONNECTIONS }, () => raw(port, 'POST /prefs HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Length: 60000\r\n\r\nx')));
    await until(async () => (await ask(port, '/about')).status === 503);
    expect(await ask(port, '/healthz')).toMatchObject({ status: 200 });
    await Promise.all(slow.map((s) => s.ended));
    expect(slow.every((s) => s.text().startsWith('HTTP/1.1 408 '))).toBe(true);
    expect(await ask(port, '/about')).toMatchObject({ status: 200 });
  });

  it('give a body more time only when its page asks for it, never past the longest there is; the others keep theirs', async () => {
    const handler: Handler = (req, res) => {
      if (req.url === '/upload') bodyMayTake(res, 1_000_000);
      req.on('end', () => res.end('read')).resume();
    };
    const { port } = await serve({ headersMs: 300, requestMs: 300, checkMs: 50, bodyMs: 1500 }, handler);
    const send = (path: string) => raw(port, `POST ${path} HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Length: 2\r\nConnection: close\r\n\r\nx`);
    const from = performance.now();
    const [form, whole, never] = await Promise.all([send('/form'), send('/upload'), send('/upload')]);
    await form.ended;
    expect(form.text()).toMatch(/^HTTP\/1\.1 408 /);
    expect(whole.text()).toBe('');
    whole.socket.write('y');
    await whole.ended;
    expect(whole.text()).toMatch(/^HTTP\/1\.1 200 [\s\S]*read$/);
    await never.ended;
    expect(never.text()).toMatch(/^HTTP\/1\.1 408 /);
    expect(performance.now() - from).toBeGreaterThan(1400);
  });

  it('leave a form that came whole alone, however long its answer takes', async () => {
    const handler: Handler = (req, res) => void req.on('end', () => setTimeout(() => res.end('read'), 900)).resume();
    const { port } = await serve({ headersMs: 300, requestMs: 300, checkMs: 50, bodyMs: 300 }, handler);
    const form = await raw(port, 'POST /form HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost\r\nContent-Length: 2\r\nConnection: close\r\n\r\nxy');
    await form.ended;
    expect(form.text()).toMatch(/^HTTP\/1\.1 200 [\s\S]*read$/);
  });

  it('end a long answer that is not taken', async () => {
    const { port } = await serve({ stallMs: 300, slowest: 1024 * 1024 * 1024 });
    const r = await raw(port, get('/big'));
    r.socket.pause();
    await until(async () => (await open()) === 0);
  });
});

describe('many requests at the same moment', () => {
  it('start a few at a time, in order: the health check does not wait for all of them', async () => {
    const order: string[] = [];
    const work = (ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end);
    };
    const { port } = await serve({}, (req, res) => {
      order.push(String(req.url));
      work(10);
      res.end('page');
    });
    const pages = await Promise.all(Array.from({ length: 100 }, () => raw(port)));
    const probe = await raw(port);
    let healthAt = 0;
    probe.socket.once('data', () => (healthAt = order.length));
    // All in one turn: a hundred pages of 10 ms each, and only then the health check.
    pages.forEach((p, i) => p.socket.write(get(`/page-${i}`)));
    probe.socket.write(get('/healthz'));
    await probe.ended;
    expect(probe.text()).toMatch(/^HTTP\/1\.1 200 /);
    await Promise.all(pages.map((p) => p.ended));
    expect(pages.every((p) => p.text().startsWith('HTTP/1.1 200 '))).toBe(true);
    expect(healthAt).toBeLessThan(30);
    expect(order.filter((o) => o !== '/healthz')).toHaveLength(100);
  });

  it('does not start one whose reader has gone by its turn', async () => {
    let started = 0;
    const { port } = await serve({}, (_req, res) => {
      started++;
      const end = performance.now() + 20;
      while (performance.now() < end);
      res.end('page');
    });
    const pages = await Promise.all(Array.from({ length: 60 }, () => raw(port)));
    for (const p of pages) p.socket.write(get('/about'));
    await until(() => started > 0);
    for (const p of pages) p.socket.destroy();
    await new Promise((r) => setTimeout(r, 1800));
    expect(started).toBeLessThan(60);
    expect(await open()).toBe(0);
  });
});

describe('the log', () => {
  it('says once that the limit is reached, then the counts for each spell, with no address', async () => {
    const lines: string[] = [];
    const { port, held } = await serve({ max: MAX, everyMs: 300, log: (l) => lines.push(l) });
    await ask(port, '/about');
    expect(lines).toEqual([]);
    await Promise.all(Array.from({ length: MAX - SPARE_CONNECTIONS }, () => raw(port, get('/hold'))));
    await until(() => held.length === MAX - SPARE_CONNECTIONS);
    for (let i = 0; i < 4; i++) await ask(port, '/about');
    const read = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(read()[0]).toMatchObject({ level: 'warn', msg: 'connection limit reached', limit: MAX, refused: 1, closed: 0 });
    await until(() => read().reduce((n, l) => n + Number(l['refused']), 0) === 4);
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines.join()).not.toContain('127.0.0.1');
    const said = lines.length;
    await new Promise((r) => setTimeout(r, 700));
    expect(lines.length).toBe(said);
  });

  it('goes to the console by default, stamped like every other line', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const limit = connectionLimit({ max: SPARE_CONNECTIONS + 1 });
      for (let i = 0; i < SPARE_CONNECTIONS + 2; i++) limit.connection(new net.Socket());
      expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ msg: 'connection limit reached', closed: 1, service: 'nwfl-web' });
      const other = connectionLimit({ max: SPARE_CONNECTIONS + 1 });
      other.dropped();
      expect(JSON.parse(String(log.mock.calls[1]![0]))).toMatchObject({ refused: 0, closed: 0, dropped: 1 });
    } finally {
      log.mockRestore();
    }
  });
});
