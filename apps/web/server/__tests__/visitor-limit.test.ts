// Each visitor's share, and the budget for large answers, over real sockets (connection-limit.mjs).
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { takeBytes } from '../answer.mjs';
import { FORMS_AT_ONCE, LARGE_BUDGET } from '../connection-limit.mjs';
import { createSiteServer } from '../siteServer.mjs';
import { start } from '../start.mjs';
import { NAMED_SHARE, UNNAMED_SHARE } from '../visitor.mjs';

const MB = 1024 * 1024;
const TUNNEL = 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example';
type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
let server: http.Server | undefined;
const sockets: net.Socket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  server?.closeAllConnections();
  if (server) await new Promise((r) => server!.close(r));
  server = undefined;
});

const BODY = Buffer.alloc(10 * MB, 'x');
async function serve(limits: Record<string, unknown> = {}) {
  const held: http.ServerResponse[] = [];
  const handler: Handler = (req, res) => {
    const size = /^\/big\/(\d+)/.exec(String(req.url));
    if (req.url === '/hold') held.push(res);
    else if (size) {
      // As a file is sent: in pieces, as fast as they are taken.
      res.setHeader('Content-Length', size[1]!);
      let left = Number(size[1]);
      const more = () => {
        while (left > 0) {
          const n = Math.min(left, 65_536);
          left -= n;
          if (!res.write(BODY.subarray(0, n))) return void res.once('drain', more);
        }
        res.end();
      };
      if (req.method === 'HEAD') res.end();
      else more();
    } else if (req.url === '/once') res.end(BODY.subarray(0, 2 * MB));
    else res.end('page');
  };
  const lines: string[] = [];
  server = createSiteServer(handler, { connections: { shares: true, log: (l: string) => lines.push(l), ...limits } });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { port: (server.address() as AddressInfo).port, held, lines };
}
const head = (path: string, ip: string | undefined, method = 'GET') => `${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${ip === undefined ? '' : `l5d-client-id: ${TUNNEL}\r\ncf-connecting-ip: ${ip}\r\n`}${method === 'POST' ? 'Origin: http://localhost\r\nContent-Length: 4000\r\n\r\nb' : '\r\n'}`;
/** A request whose reader takes everything (read) or nothing (paused). */
async function send(port: number, path: string, ip: string | undefined, { read = true, method = 'GET' } = {}) {
  const socket = net.connect(port, '127.0.0.1');
  sockets.push(socket);
  let text = '';
  let bytes = 0;
  let ended = '';
  socket.on('data', (d) => ((bytes += d.length), text.length < 3000 && (text += d.toString('latin1').slice(0, 3000))));
  socket.on('end', () => ((ended ||= 'end'), socket.end()));
  socket.on('error', (e: NodeJS.ErrnoException) => (ended = String(e.code)));
  await new Promise<void>((r) => socket.once('connect', () => r()));
  if (!read) socket.pause();
  socket.write(head(path, ip, method));
  return { socket, status: () => Number(text.split(' ')[1]), text: () => text, bytes: () => bytes, ended: () => ended };
}
const until = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 10_000, interval: 10 });
const status = async (port: number, path: string, ip: string | undefined) => {
  const r = await send(port, path, ip);
  await until(() => r.status() > 0);
  r.socket.destroy();
  return r.status();
};
const A = '192.0.2.1';
const B = '192.0.2.2';

describe('requests in progress', () => {
  it('each address has a share of its own; the others and the health check go on; the page says what to do', async () => {
    const { port, held, lines } = await serve();
    for (let i = 0; i < NAMED_SHARE.active; i++) await send(port, '/hold', A);
    await until(() => held.length === NAMED_SHARE.active);
    const refused = await send(port, '/about', A);
    await until(() => refused.ended() === 'end');
    expect(refused.status()).toBe(429);
    expect(refused.text()).toContain('Too many pages were asked for at once');
    expect(refused.text()).toMatch(/Retry-After: 30/i);
    expect(refused.text()).toMatch(/Cache-Control: no-store/i);
    expect(await status(port, '/about', B)).toBe(200);
    expect(await status(port, '/healthz', A)).toBe(200);
    held[0]!.end('x');
    await until(async () => (await status(port, '/about', A)) === 200);
    expect(lines.join()).toContain('"visitor":');
    for (const word of [A, B, '192.0', 'cloudflared']) expect(lines.join()).not.toContain(word);
  });

  it('serves several pages with all their files at once from one address', async () => {
    const { port } = await serve();
    const all = await Promise.all(Array.from({ length: 6 * 16 }, () => send(port, '/about', A)));
    await until(() => all.every((r) => r.status() > 0));
    expect(all.filter((r) => r.status() !== 200)).toHaveLength(0);
  });

  it('counts whoever the tunnel does not name together, in a small share, apart from everyone else', async () => {
    const { port, held } = await serve();
    expect(await status(port, '/about', A)).toBe(200);
    for (let i = 0; i < UNNAMED_SHARE.active; i++) await send(port, '/hold', undefined);
    await until(() => held.length === UNNAMED_SHARE.active);
    expect(await status(port, '/about', undefined)).toBe(429);
    expect(await status(port, '/about', 'not an address')).toBe(429);
    expect(await status(port, '/about', A)).toBe(200);
  });

  it('holds nobody to a share while no request has named its visitor: the site’s totals only, and one warning', async () => {
    const { port, held, lines } = await serve();
    const many = UNNAMED_SHARE.active * 2;
    for (let i = 0; i < many; i++) await send(port, '/hold', undefined);
    await until(() => held.length === many);
    expect(await status(port, '/about', undefined)).toBe(200);
    expect(await status(port, '/about', 'not an address')).toBe(200);
    // The totals hold: forms.
    for (let i = 0; i < FORMS_AT_ONCE; i++) await send(port, '/hold', undefined, { method: 'POST' });
    await until(() => held.length === many + FORMS_AT_ONCE);
    const past = await send(port, '/hold', undefined, { method: 'POST' });
    await until(() => past.status() === 503);
    const warnings = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['msg'] === 'no request names its visitor');
    expect(warnings).toEqual([expect.objectContaining({ level: 'warn', requests: 1 })]);
  });

  it('says how many more there were, once an hour, and nothing once visitors are named', async () => {
    const { port, lines } = await serve({ unnamedMs: 200 });
    const warnings = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l['msg'] === 'no request names its visitor').map((l) => l['requests']);
    for (let i = 0; i < 4; i++) await status(port, '/about', undefined);
    await until(() => warnings().length === 2);
    expect(warnings()).toEqual([1, 3]);
    await status(port, '/about', A);
    await status(port, '/about', undefined);
    await new Promise((r) => setTimeout(r, 500));
    expect(warnings()).toEqual([1, 3]);
  });

  it('changes to the small share with the first named visitor, and starts afresh after a restart', async () => {
    /** What one more unnamed request gets while as many as their share are in progress. */
    const oneMore = async ({ port, held }: Awaited<ReturnType<typeof serve>>) => {
      for (let i = 0; i < UNNAMED_SHARE.active; i++) await send(port, '/hold', undefined);
      await until(() => held.length === UNNAMED_SHARE.active);
      const got = await status(port, '/about', undefined);
      for (const res of held.splice(0)) res.end();
      return got;
    };
    const first = await serve();
    expect(await oneMore(first)).toBe(200);
    expect(await status(first.port, '/about', A)).toBe(200);
    expect(await oneMore(first)).toBe(429);
    server!.closeAllConnections();
    await new Promise((r) => server!.close(r));
    expect(await oneMore(await serve())).toBe(200);
  }, 30_000);

  it('the health check names nobody and warns of nothing', async () => {
    const { port, lines } = await serve();
    expect(await status(port, '/healthz', undefined)).toBe(200);
    expect(lines).toEqual([]);
  });

  it('counts nothing per address outside production', async () => {
    const { port, held } = await serve({ shares: false });
    for (let i = 0; i < UNNAMED_SHARE.active + 4; i++) await send(port, '/hold', undefined);
    await until(() => held.length === UNNAMED_SHARE.active + 4);
    expect(await status(port, '/about', undefined)).toBe(200);
  });

  it('refuses a new request past the share, for a while', async () => {
    const { port } = await serve();
    const seen: number[] = [];
    const agent = new http.Agent({ keepAlive: true, maxSockets: 20 });
    await Promise.all(
      Array.from({ length: NAMED_SHARE.requests + 20 }, () =>
        new Promise<void>((resolve, reject) => {
          http.get({ port, host: '127.0.0.1', agent, headers: { 'l5d-client-id': TUNNEL, 'cf-connecting-ip': A } }, (res) => (seen.push(res.statusCode ?? 0), res.resume().on('end', () => resolve()))).on('error', reject);
        }),
      ),
    );
    agent.destroy();
    expect(seen.filter((s) => s === 200)).toHaveLength(NAMED_SHARE.requests);
    expect(seen.filter((s) => s === 429)).toHaveLength(20);
    expect(await status(port, '/about', B)).toBe(200);
  });
});

describe('start', () => {
  it('counts per address in production, and only there', async () => {
    const boot = (env: Record<string, string>) =>
      start({ env: { PORT: '0', HOST: '127.0.0.1', ...env }, proc: { once: vi.fn(), exit: vi.fn() }, log: () => undefined, loadHandler: async () => ({ handler: (_req, res) => res.end('page') }) });
    for (const [env, last] of [[{ NODE_ENV: 'production' }, 429], [{}, 200]] as const) {
      const site = await boot(env);
      const { port } = site.address() as AddressInfo;
      try {
        await (await fetch(`http://127.0.0.1:${port}/about`, { headers: { 'l5d-client-id': TUNNEL, 'cf-connecting-ip': A } })).text();
        for (let i = 0; i < UNNAMED_SHARE.requests; i++) await (await fetch(`http://127.0.0.1:${port}/about`)).text();
        expect((await fetch(`http://127.0.0.1:${port}/about`)).status).toBe(last);
      } finally {
        site.closeAllConnections();
        await new Promise((r) => site.close(r));
      }
    }
  });
});

describe('forms being sent', () => {
  const form = (port: number, ip: string) => send(port, '/hold', ip, { method: 'POST' });
  it('have a small share of each address, and a cap for all; pages go on beside them', async () => {
    const { port, held } = await serve();
    for (let i = 0; i < NAMED_SHARE.forms; i++) await form(port, A);
    await until(() => held.length === NAMED_SHARE.forms);
    expect(await status(port, '/about', A)).toBe(200);
    const extra = await form(port, A);
    await until(() => extra.status() === 429);
    for (let i = NAMED_SHARE.forms; i < FORMS_AT_ONCE; i++) await form(port, `198.51.100.${i}`);
    await until(() => held.length === FORMS_AT_ONCE);
    const past = await form(port, B);
    await until(() => past.status() === 503);
    expect(await status(port, '/about', B)).toBe(200);
    held[0]!.end('x');
    await until(async () => {
      const again = await form(port, B);
      await new Promise((r) => setTimeout(r, 20));
      return again.text() === '';
    });
  });
});

describe('large answers', () => {
  it('arrive whole, however slowly they are taken, and the server closes after them', async () => {
    const { port } = await serve();
    const r = await send(port, `/big/${10 * MB}`, A, { read: false });
    for (let i = 0; i < 8; i++) {
      await new Promise((x) => setTimeout(x, 50));
      r.socket.resume();
      await new Promise((x) => setTimeout(x, 2));
      r.socket.pause();
    }
    r.socket.resume();
    await until(() => r.ended() === 'end');
    expect(r.text()).toMatch(/Connection: close/i);
    expect(r.bytes()).toBeGreaterThan(10 * MB);
  });

  it('count in an address’s share and in the whole budget until they are taken; small pages go on', async () => {
    const { port } = await serve();
    const each = 4 * MB;
    const perAddress = Math.floor(NAMED_SHARE.files / each);
    const mine = await Promise.all(Array.from({ length: perAddress }, () => send(port, `/big/${each}`, A, { read: false })));
    await new Promise((r) => setTimeout(r, 200));
    expect(await status(port, `/big/${each}`, A)).toBe(429);
    expect(await status(port, '/about', A)).toBe(200);
    let n = perAddress;
    for (let i = 0; (n + 1) * each <= LARGE_BUDGET; i++, n++) await send(port, `/big/${each}`, `198.51.100.${i}`, { read: false });
    await new Promise((r) => setTimeout(r, 200));
    const full = await send(port, `/big/${each}`, B);
    await until(() => full.ended() === 'end');
    expect(full.status()).toBe(503);
    expect(full.text()).toContain('The site is very busy');
    expect(full.bytes()).toBeLessThan(3000);
    expect(await status(port, '/about', B)).toBe(200);
    // One is taken to its end: only then are its bytes free.
    mine[0]!.socket.resume();
    await until(() => mine[0]!.ended() === 'end');
    await until(async () => (await status(port, `/big/${each}`, B)) === 200);
  });

  it('are counted when sent in one piece too, and a HEAD of one is not', async () => {
    const { port } = await serve({ budget: 3 * MB });
    const head1 = await send(port, `/big/${10 * MB}`, A, { method: 'HEAD' });
    await until(() => head1.status() === 200);
    const first = await send(port, '/once', A, { read: false });
    await new Promise((r) => setTimeout(r, 100));
    expect(await status(port, '/once', B)).toBe(503);
    first.socket.resume();
    await until(() => first.ended() === 'end');
    expect(first.bytes()).toBeGreaterThan(2 * MB);
    await until(async () => (await status(port, '/once', B)) === 200);
  });

  it('may be taken slowly: their reader has more time than the silence any other answer is allowed', async () => {
    const { port } = await serve({ idleMs: 200, stallMs: 5000 });
    const r = await send(port, `/big/${6 * MB}`, A, { read: false });
    await new Promise((x) => setTimeout(x, 900));
    r.socket.resume();
    await until(() => r.ended() === 'end');
    expect(r.bytes()).toBeGreaterThan(6 * MB);
  });

  it('leave a slow reader the time for the whole of a big one, not only for what the connection holds', async () => {
    // 40 MB at 10 MB a second: four seconds. What the connection holds, 4 MB, would be 0.4.
    const { port } = await serve({ stallMs: 200, slowest: 10 * MB, shares: false, budget: 100 * MB });
    const r = await send(port, `/big/${40 * MB}`, A, { read: false });
    await new Promise((x) => setTimeout(x, 2200));
    r.socket.resume();
    await until(() => r.ended() !== '');
    expect(r.ended()).toBe('end');
    expect(r.bytes()).toBeGreaterThan(40 * MB);
  });

  it('end when their reader takes nothing for a while', async () => {
    const { port } = await serve({ budget: 3 * MB, stallMs: 200, slowest: 20 * MB });
    await send(port, `/big/${2 * MB}`, A, { read: false });
    await new Promise((x) => setTimeout(x, 100));
    expect(await status(port, '/once', B)).toBe(503);
    await until(async () => (await status(port, '/once', B)) === 200);
  });

  it('count whole against their visitor, though the connection never holds all of one', async () => {
    const { port } = await serve();
    const most = Math.floor(NAMED_SHARE.files / (10 * MB));
    for (let i = 0; i < most; i++) await send(port, `/big/${10 * MB}`, A, { read: false });
    await new Promise((x) => setTimeout(x, 200));
    expect(await status(port, `/big/${10 * MB}`, A)).toBe(429);
    expect(await status(port, `/big/${10 * MB}`, B)).toBe(200);
  });

  it('asked for several times on one connection, count once: only the first can be answered there', async () => {
    // Each waits for something (the API, say) before its header: by then all ten have been let in.
    server = createSiteServer(
      async (req, res) => {
        const size = Number(String(req.url).split('/')[2]);
        await new Promise((r) => setTimeout(r, 50));
        res.setHeader('Content-Length', size);
        res.end(BODY.subarray(0, size));
      },
      { connections: { shares: true, log: () => undefined, budget: 5 * MB } },
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.on('error', () => undefined);
    socket.pause();
    socket.write(head(`/later/${2 * MB}`, A).repeat(10));
    await new Promise((x) => setTimeout(x, 400));
    expect(await status(port, `/later/${2 * MB}`, B)).toBe(200);
  });

  it('have a longer whole time when they are big, for a reader who is slow but steady', async () => {
    const { port } = await serve({ largeMs: 200, stallMs: 1000, slowest: 2 * MB });
    const r = await send(port, `/big/${10 * MB}`, A, { read: false });
    for (let i = 0; i < 8; i++) {
      await new Promise((x) => setTimeout(x, 150));
      r.socket.resume();
      await new Promise((x) => setTimeout(x, 5));
      r.socket.pause();
    }
    r.socket.resume();
    await until(() => r.ended() === 'end');
    expect(r.bytes()).toBeGreaterThan(10 * MB);
  });

  it('are given up when they are not taken in time, and their bytes are free again', async () => {
    const { port } = await serve({ budget: 3 * MB, largeMs: 400, slowest: 100 * MB, stallMs: 300 });
    const r = await send(port, `/big/${2 * MB}`, A, { read: false });
    await new Promise((x) => setTimeout(x, 100));
    expect(await status(port, '/once', B)).toBe(503);
    await until(async () => (await status(port, '/once', B)) === 200);
    r.socket.resume();
    await until(() => r.socket.destroyed);
  });
});

describe('a file whose page counts its bytes itself (a PDF, src/lib/pdf-answer.ts)', () => {
  /** /pdf/<bytes>: asks for its visitor's share before it sends, as pdf-answer.ts does; 503 without it. */
  const files = async (limits: Record<string, unknown> = {}) => {
    server = createSiteServer(
      (req, res) => {
        const [, kind, size] = String(req.url).split('/');
        const bytes = Number(size);
        if (kind === 'pdf' && !takeBytes(res, bytes)) {
          res.statusCode = 503;
          return void res.end('busy');
        }
        if (kind !== 'pdf' && kind !== 'static') return void res.end('page');
        res.setHeader('Content-Length', bytes);
        res.end(BODY.subarray(0, bytes));
      },
      { connections: { shares: true, log: () => undefined, ...limits } },
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    return (server.address() as AddressInfo).port;
  };

  it('leaves the budget of the other large answers alone', async () => {
    const port = await files({ budget: 3 * MB });
    for (let i = 0; i < 4; i++) await send(port, `/pdf/${2 * MB}`, `198.51.100.${i}`, { read: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(await status(port, `/static/${2 * MB}`, B)).toBe(200);
  });

  it('has its reader timed by the page: the time for a silent reader of any other large answer is not for it', async () => {
    const port = await files({ stallMs: 200, slowest: 100 * MB, largeMs: 2500 });
    const [pdf, other] = [await send(port, `/pdf/${2 * MB}`, A, { read: false }), await send(port, `/static/${2 * MB}`, B, { read: false })];
    await new Promise((r) => setTimeout(r, 1200));
    for (const { socket } of [pdf, other]) socket.resume();
    await until(() => pdf.ended() !== '' && other.ended() !== '');
    expect([pdf.ended(), pdf.bytes() > 2 * MB]).toEqual(['end', true]);
    expect(other.ended()).toBe('ECONNRESET');
  });

  it('counts for its visitor together with the others, until the reader has it all', async () => {
    const port = await files();
    const first = await send(port, `/pdf/${10 * MB}`, A, { read: false });
    await send(port, `/static/${10 * MB}`, A, { read: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(await status(port, `/pdf/${10 * MB}`, A)).toBe(503);
    expect(await status(port, `/static/${5 * MB}`, A)).toBe(429);
    expect(await status(port, `/pdf/${10 * MB}`, B)).toBe(200);
    first.socket.resume();
    await until(() => first.ended() === 'end');
    await until(async () => (await status(port, `/pdf/${10 * MB}`, A)) === 200);
  });

  it('is one visitor in the log, however often its page asks for the same answer', async () => {
    const lines: string[] = [];
    server = createSiteServer(
      (_req, res) => {
        for (let i = 0; i < 40; i++) takeBytes(res, 100 * MB);
        res.end('sorry');
      },
      { connections: { shares: true, everyMs: 50, log: (l: string) => lines.push(l) } },
    );
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    for (const ip of [A, B]) expect(await status(port, '/x', ip)).toBe(200);
    await until(() => lines.reduce((sum, l) => sum + ((JSON.parse(l) as { visitor?: number }).visitor ?? 0), 0) >= 2);
    await new Promise((r) => setTimeout(r, 150));
    expect(lines.map((l) => (JSON.parse(l) as { visitor: number }).visitor).reduce((a, b) => a + b, 0)).toBe(2);
  });

  it('gives the share back when the page sends something else in the end', async () => {
    server = createSiteServer((_req, res) => void (takeBytes(res, 20 * MB) ? res.end('sorry') : res.writeHead(503).end()), { connections: { shares: true, log: () => undefined } });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    for (let i = 0; i < 4; i++) expect(await status(port, '/x', A)).toBe(200);
  });

  it('is not held to a share on an answer that has none set', () => {
    expect(takeBytes({} as http.ServerResponse, 100 * MB)).toBe(true);
  });

  it('is not held to a share where there is none', async () => {
    const port = await files({ shares: false });
    for (let i = 0; i < 4; i++) await send(port, `/pdf/${10 * MB}`, A, { read: false });
    expect(await status(port, `/pdf/${10 * MB}`, A)).toBe(200);
  });
});

describe('closing', () => {
  it('waits for the reader to take a small answer, then gives up on one who does not', async () => {
    const { port } = await serve({ lingerMs: 300 });
    const r = await send(port, '/big/100000', A, { read: false });
    server!.keepAliveTimeout = 100;
    await until(() => new Promise((resolve) => server!.getConnections((_e, n) => resolve(n === 1))));
    await until(() => new Promise((resolve) => server!.getConnections((_e, n) => resolve(n === 0))));
    r.socket.resume();
  }, 20_000);

  it('answers nothing more on a connection it is closing', async () => {
    const { port } = await serve();
    const r = await send(port, `/big/${MB}`, A);
    r.socket.write(head('/about', A));
    await until(() => r.ended() !== '');
    expect(r.bytes()).toBeLessThan(MB + 2000);
  });
});
