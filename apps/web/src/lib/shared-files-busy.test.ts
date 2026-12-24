// Many readers of the same large file at once, over real connections, and an API that says "busy": everybody who can
// wait is given the file. Two sites on one API here are two copies of the modules, each with its own memory.
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { Code, ConnectError } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { writeResponse } from 'astro/app/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSiteServer } from '../../server/siteServer.mjs';
import { visitorOf } from '../../server/visitor.mjs';
import { ContentService, FileAudience } from '../gen/nwfl/mensa/v1/content_pb.js';

const FILE = '00000000-0000-4000-8000-000000000001';
const LARGE = Buffer.alloc(9_500_000, 'one made-up page after another. ');
const HASH = createHash('sha256').update(LARGE).digest();
const closers: (() => Promise<unknown>)[] = [];
beforeEach(() => void vi.spyOn(console, 'log').mockImplementation(() => undefined));
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

/** An API that runs `most` readings of files at once and says "busy" to more; `refuse`: so many heads it refuses first. */
async function api({ most = 8, refuse = 0, full = false } = {}) {
  const seen = { heads: 0, reads: 0, busy: 0, now: 0, most: 0, full };
  const head = (audience: FileAudience) => ({ filename: 'sample.pdf', mimeType: 'application/pdf', sizeBytes: BigInt(LARGE.length), sha256: HASH, audience });
  const busy = () => {
    seen.busy++;
    return new ConnectError('busy', Code.ResourceExhausted);
  };
  const of = (token: string | null) => (token === null ? FileAudience.PUBLIC : FileAudience.MEMBERS);
  const server = http2.createServer(
    connectNodeAdapter({
      routes: (router) =>
        router.service(ContentService, {
          getFileHead: (_req, ctx) => {
            seen.heads++;
            if (seen.full || refuse-- > 0) throw busy();
            return { answer: { case: 'head', value: head(of(ctx.requestHeader.get('authorization'))) } };
          },
          async *readFile(_req, ctx) {
            if (seen.full || seen.now >= most) throw busy();
            seen.reads++;
            seen.most = Math.max(seen.most, ++seen.now);
            try {
              yield { part: { case: 'head' as const, value: head(of(ctx.requestHeader.get('authorization'))) } };
              for (let at = 0; at < LARGE.length; at += 262_144) yield { part: { case: 'chunk' as const, value: new Uint8Array(LARGE.subarray(at, at + 262_144)) } };
              // The API keeps its place for a moment more.
              await new Promise((resolve) => setTimeout(resolve, 300));
            } finally {
              seen.now--;
            }
          },
        }),
    }),
  );
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (s) => sessions.add(s));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  closers.push(() => {
    for (const s of sessions) s.destroy();
    return new Promise((resolve) => server.close(resolve));
  });
  return { seen, url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` };
}

/** A site of its own on that API: who asks is in the address, /person/<n> or /visitor/<address>. */
async function site(url: string, connections?: object) {
  vi.resetModules();
  const { grpcReads } = await import('./api/client');
  const { liveData } = await import('../data/live');
  const { serveFile } = await import('./files');
  const { sharedFiles } = await import('./shared-files');
  const live = liveData(grpcReads({ baseUrl: url, timeoutMs: 5000 }, () => undefined));
  const server = createSiteServer(async (req, res) => {
    const [, kind, who] = (req.url as string).split('/') as [string, string, string];
    const signedIn = kind === 'person';
    await writeResponse(await serveFile(live, FILE, signedIn ? { bearer: 'sample.token', enrolee: true } : undefined, signedIn ? { person: who } : { visitor: visitorOf(req.headers) }), res);
  }, connections ? { connections } : {});
  await once(server.listen(0, '127.0.0.1'), 'listening');
  closers.push(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { port: (server.address() as net.AddressInfo).port, sharedFiles };
}

/** One reader, at `rate` bytes a second (as fast as it comes when not given): the status, and whether the file came whole. */
async function reader(port: number, path: string, rate?: number): Promise<{ status: number; whole: boolean }> {
  const address = path.split('/')[2] as string;
  const headers: Record<string, string> = path.startsWith('/visitor/') && address !== 'unnamed' ? { 'l5d-client-id': 'cloudflared.nwfl-edge.serviceaccount.identity.linkerd.mesh.example', 'cf-connecting-ip': address } : {};
  const req = http.get({ host: '127.0.0.1', port, path, agent: false, headers });
  const [res] = (await once(req, 'response')) as [http.IncomingMessage];
  const hash = createHash('sha256');
  try {
    for await (const piece of res as AsyncIterable<Buffer>) {
      hash.update(piece);
      if (rate) await new Promise((resolve) => setTimeout(resolve, (piece.length / rate) * 1000));
    }
  } catch {
    return { status: res.statusCode as number, whole: false };
  }
  return { status: res.statusCode as number, whole: hash.digest().equals(HASH) };
}
const GOOD = { status: 200, whole: true };
const times = <T>(count: number, of: (n: number) => T) => Array.from({ length: count }, (_, n) => of(n));

describe('thirty readers of one 9.5 MB file', () => {
  it('all get it whole, members and visitors, for two readings from the API', async () => {
    const { seen, url } = await api();
    const { port, sharedFiles } = await site(url);
    const all = await Promise.all(times(30, (n) => reader(port, n % 2 ? `/person/p${n}` : `/visitor/192.0.2.${n}`, 3_000_000)));
    expect(all).toEqual(times(30, () => GOOD));
    expect(seen.reads).toBe(2);
    await vi.waitFor(() => expect(sharedFiles.held()).toMatchObject({ readers: 0, waiting: 0 }));
  }, 60_000);

  it('all get it when no request names its visitor, and thirty from one address wait in turn', async () => {
    const { url } = await api();
    const { port } = await site(url);
    expect(await Promise.all(times(30, () => reader(port, '/visitor/unnamed')))).toEqual(times(30, () => GOOD));
    const room = await Promise.all(times(25, () => reader(port, '/visitor/192.0.2.1', 9_000_000)));
    expect(room).toEqual(times(25, () => GOOD));
  }, 60_000);
});

describe('asking which copy a reader is served', () => {
  /** An API that answers each head after `ms`, and counts how many it is asked at once, in all and without a token. */
  async function heads(ms: number) {
    const seen = { now: 0, noToken: 0, most: 0, mostNoToken: 0, asked: 0 };
    const server = http2.createServer(
      connectNodeAdapter({
        routes: (router) =>
          router.service(ContentService, {
            getFileHead: async (_req, ctx) => {
              const none = ctx.requestHeader.get('authorization') === null;
              seen.asked++;
              seen.most = Math.max(seen.most, ++seen.now);
              if (none) seen.mostNoToken = Math.max(seen.mostNoToken, ++seen.noToken);
              await new Promise((resolve) => setTimeout(resolve, ms));
              seen.now--;
              if (none) seen.noToken--;
              return { answer: { case: 'head', value: { filename: 'sample.pdf', mimeType: 'application/pdf', sizeBytes: 5n, sha256: HASH, audience: none ? FileAudience.PUBLIC : FileAudience.MEMBERS } } };
            },
          }),
      }),
    );
    const sessions = new Set<http2.ServerHttp2Session>();
    server.on('session', (s) => sessions.add(s));
    await once(server.listen(0, '127.0.0.1'), 'listening');
    closers.push(() => {
      for (const s of sessions) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    });
    vi.resetModules();
    const { grpcReads } = await import('./api/client');
    const { liveData } = await import('../data/live');
    const { readView } = await import('./reader');
    return { seen, readView, live: liveData(grpcReads({ baseUrl: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, timeoutMs: 5000 }, () => undefined)) };
  }
  const MEMBER = { bearer: 'sample.token', enrolee: true };

  it('takes a few of the calls of the API at once, the others wait in turn, and all are answered', async () => {
    const { seen, live } = await heads(20);
    const all = await Promise.all(times(80, (n) => live.fileHead(FILE, n % 2 ? MEMBER : undefined)));
    expect(all.every((head) => head.kind === 'pdf')).toBe(true);
    expect(seen).toMatchObject({ asked: 80, most: 6 });
  }, 20_000);

  it('keeps places for signed-in readers while visitors wait for theirs', async () => {
    const { seen, live } = await heads(300);
    const visitors = times(40, () => live.fileHead(FILE));
    await vi.waitFor(() => expect(seen.noToken).toBe(4));
    const from = Date.now();
    expect((await live.fileHead(FILE, MEMBER)).kind).toBe('pdf');
    // Their own call and no more: the visitors' line takes ten times as long.
    expect(Date.now() - from).toBeLessThan(1_200);
    await Promise.all(visitors);
    expect(seen.mostNoToken).toBe(4);
  }, 20_000);

  it('opens the page of an issue for sixty readers at once', async () => {
    const { live, readView } = await heads(20);
    const views = await Promise.all(times(60, (n) => readView(live, FILE, n % 2 ? MEMBER : undefined)));
    expect(views.map((view) => view.kind)).toEqual(times(60, () => 'ok'));
  }, 20_000);
});

describe('an API that says it is busy', () => {
  it('is asked again while the reader waits, for the head and for the file', async () => {
    const { seen, url } = await api({ refuse: 2 });
    const { port } = await site(url);
    expect(await reader(port, '/person/p1')).toEqual(GOOD);
    expect(seen.busy).toBe(2);
    expect(seen.heads).toBe(3);
  }, 20_000);

  it('refuses no member of two sites that ask it for more than it runs at once', async () => {
    const { seen, url } = await api({ most: 1 });
    const sites = [await site(url), await site(url)];
    const all = await Promise.all(sites.flatMap(({ port }) => times(8, (n) => reader(port, n % 2 ? `/person/p${n}` : `/visitor/192.0.2.${n}`))));
    expect(all).toEqual(times(16, () => GOOD));
    // One copy for each audience, for each site; and the API did say busy.
    expect(seen).toMatchObject({ reads: 4, most: 1 });
    expect(seen.busy).toBeGreaterThan(0);
  }, 60_000);

  it('is answered with "try again in a minute" once the reader has waited, and nothing is kept', async () => {
    const { seen, url } = await api({ full: true });
    vi.resetModules();
    const { grpcReads } = await import('./api/client');
    const { openFile, sharedFiles } = await import('./shared-files');
    const reads = grpcReads({ baseUrl: url, timeoutMs: 5000 }, () => undefined);
    const source = { id: FILE, head: async () => (await reads.fileHead(FILE)) as never, read: () => reads.readFile(FILE) };
    const from = Date.now();
    expect(await openFile(source, { who: 'person p1', signedIn: true }, undefined, 1_500)).toEqual({ kind: 'busy' });
    expect(Date.now() - from).toBeGreaterThanOrEqual(1_400);
    expect(Date.now() - from).toBeLessThan(6_000);
    expect(seen.reads).toBe(0);
    expect(sharedFiles.held()).toEqual({ bytes: 0, copies: 0, readers: 0, waiting: 0 });
  }, 20_000);
});

describe('with the limits on connections in front', () => {
  it('thirty visitors read the 9.5 MB file, each from an address of their own', async () => {
    const { url } = await api();
    const { port } = await site(url, { shares: true });
    expect(await Promise.all(times(30, (n) => reader(port, `/visitor/192.0.2.${n + 1}`, 3_000_000)))).toEqual(times(30, () => GOOD));
  }, 60_000);

  it('thirty visitors read it when no request names its visitor', async () => {
    const { url } = await api();
    const { port } = await site(url, { shares: true });
    expect(await Promise.all(times(30, () => reader(port, '/visitor/unnamed', 3_000_000)))).toEqual(times(30, () => GOOD));
  }, 60_000);

  it('ten people at one address read it at the same time as other large files do not count against it', async () => {
    const { url } = await api();
    const { port } = await site(url, { shares: true });
    expect(await Promise.all(times(10, () => reader(port, '/visitor/192.0.2.1', 6_000_000)))).toEqual(times(10, () => GOOD));
  }, 60_000);
});
