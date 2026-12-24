import { type MessageInitShape, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { createHash } from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentKind, ContentService, FileAudience, LinkTargetKind, LinkTargetStatus, PublishedItemOrder } from '../../gen/nwfl/mensa/v1/content_pb.js';
import { EventOccurrenceSchema, EventService, EventVisibility } from '../../gen/nwfl/mensa/v1/event_pb.js';
import { PicturePlace, PictureService, PictureSize, type ReadPictureRequest, type ReadPictureResponseSchema } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import { SearchService } from '../../gen/nwfl/mensa/v1/search_pb.js';
import { ApiBusy, ApiNotFound, ApiTokenRefused, ApiUnavailable, type ApiReads, type Reader, apiSetup, grpcReads, unavailableReads } from './client';
import { filePlaces } from './file-places';

const SERIES = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';

interface Seen {
  path: string;
  headers: http2.IncomingHttpHeaders;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

/** A gRPC server on loopback, speaking the gRPC wire protocol only (as the API does), that remembers every request. */
async function grpcServer(routes: (router: ConnectRouter) => void): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => {
    seen.push({ path: req.url, headers: { ...req.headers } });
    void adapter(req, res);
  });
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => {
    server.close(() => resolve());
    for (const s of sessions) s.destroy();
  }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** Accepts the connection and says nothing, ever: an API that hangs. */
async function silentServer(): Promise<string> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => sockets.add(socket));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise((resolve) => {
    server.close(() => resolve());
    for (const s of sockets) s.destroy();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** A loopback port nothing listens on. */
async function closedPort(): Promise<string> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

const logs = () => {
  const lines: Record<string, unknown>[] = [];
  return { lines, log: (line: string) => lines.push(JSON.parse(line) as Record<string, unknown>) };
};

describe('apiSetup', () => {
  it('is off with no API_URL: the pages keep their bundled content', () => {
    expect(apiSetup({})).toEqual({ enabled: false });
    expect(apiSetup({ API_URL: '' })).toEqual({ enabled: false });
  });

  it('takes an http or https base URL, and a timeout of 3 s unless told otherwise', () => {
    expect(apiSetup({ API_URL: 'http://nwfl-mensa-api.nwfl-site.svc.cluster.local:50051' })).toEqual({
      enabled: true,
      config: { baseUrl: 'http://nwfl-mensa-api.nwfl-site.svc.cluster.local:50051', timeoutMs: 3000 },
    });
    expect(apiSetup({ API_URL: 'https://api.example.org/', API_TIMEOUT_MS: '1500' })).toEqual({ enabled: true, config: { baseUrl: 'https://api.example.org', timeoutMs: 1500 } });
  });

  it('refuses anything else, naming the setting but never repeating its value', () => {
    for (const env of [
      { API_URL: 'grpc://api:50051' },
      { API_URL: 'not a url' },
      { API_URL: 'http://user:secret@api:50051' },
      { API_URL: 'http://api:50051/base' },
      { API_URL: 'http://api:50051/?x=1' },
      { API_URL: 'http://api:50051', API_TIMEOUT_MS: '0' },
      { API_URL: 'http://api:50051', API_TIMEOUT_MS: '60001' },
      { API_URL: 'http://api:50051', API_TIMEOUT_MS: '1.5' },
    ]) {
      const setup = apiSetup(env);
      expect(setup.enabled, JSON.stringify(env)).toBe(true);
      expect('error' in setup && setup.error, JSON.stringify(env)).toMatch(/^API_(URL|TIMEOUT_MS) /);
      expect(JSON.stringify(setup)).not.toContain('secret');
    }
  });
});

describe('grpcReads, over the gRPC wire protocol', () => {
  it('reads the calendar as the public: HTTP/2, application/grpc, and no Authorization or Cookie header at all', async () => {
    const api = await grpcServer((router) =>
      router.service(EventService, {
        listOccurrences: (req) => {
          expect(req.from).toMatchObject({ year: 2026, month: 11, day: 1 });
          expect(req.to).toMatchObject({ year: 2026, month: 11, day: 30 });
          expect(req.includeCancelled).toBe(true);
          return { occurrences: [create(EventOccurrenceSchema, { id: `${SERIES}:2026-11-04`, title: 'Lunch', visibility: EventVisibility.PUBLIC, startsAt: timestampFromDate(new Date('2026-11-04T17:30:00Z')) })] };
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    const list = await reads.listOccurrences('2026-11-01', '2026-11-30');
    expect(list.map((o) => o.title)).toEqual(['Lunch']);
    expect(api.seen).toHaveLength(1);
    const [call] = api.seen;
    expect(call!.path).toBe('/nwfl.mensa.v1.EventService/ListOccurrences');
    expect(call!.headers[':method']).toBe('POST');
    expect(call!.headers['content-type']).toMatch(/^application\/grpc(\+proto)?$/);
    expect(call!.headers['te']).toBe('trailers');
    expect(call!.headers['authorization']).toBeUndefined();
    expect(call!.headers['cookie']).toBeUndefined();
  });

  it('reads one event, the series, the roster and published items the same way', async () => {
    const api = await grpcServer((router) => {
      router.service(EventService, {
        getOccurrence: (req) => ({ occurrence: create(EventOccurrenceSchema, { id: req.id, title: 'One' }) }),
        listSeries: (req) => {
          expect(req.includeInactive).toBe(false);
          return { series: [{ id: SERIES, title: 'Lunch' }] };
        },
      });
      router.service(ContentService, {
        getRoster: () => ({ offices: [{ slug: 'president', title: 'President' }] }),
        listPublishedItems: (req) => {
          expect(req.kind).toBe(ContentKind.ANNOUNCEMENT);
          expect(req.pageSize).toBe(3);
          expect(req.order).toBe(PublishedItemOrder.UNSPECIFIED);
          return { items: [{ slug: 'dues' }] };
        },
      });
    });
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect((await reads.getOccurrence(SERIES))?.title).toBe('One');
    expect((await reads.listSeries()).map((s) => s.title)).toEqual(['Lunch']);
    expect((await reads.getRoster()).map((o) => o.slug)).toEqual(['president']);
    expect((await reads.listPublishedItems(ContentKind.ANNOUNCEMENT, 3)).map((i) => i.slug)).toEqual(['dues']);
    expect(api.seen.map((s) => s.path)).toEqual([
      '/nwfl.mensa.v1.EventService/GetOccurrence',
      '/nwfl.mensa.v1.EventService/ListSeries',
      '/nwfl.mensa.v1.ContentService/GetRoster',
      '/nwfl.mensa.v1.ContentService/ListPublishedItems',
    ]);
    for (const call of api.seen) expect(call.headers['authorization']).toBeUndefined();
  });

  it('answers NOT_FOUND for one event as not found, and nothing else', async () => {
    const api = await grpcServer((router) =>
      router.service(EventService, {
        getOccurrence: () => {
          throw new ConnectError('occurrence not found', Code.NotFound);
        },
      }),
    );
    await expect(grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {}).getOccurrence(SERIES)).rejects.toBeInstanceOf(ApiNotFound);
  });

  it('turns any other failure into ApiUnavailable, and logs the call and the code, never the message', async () => {
    const api = await grpcServer((router) =>
      router.service(EventService, {
        listSeries: () => {
          throw new ConnectError('pg: password authentication failed for user nwfl', Code.Internal);
        },
      }),
    );
    const { lines, log } = logs();
    const error = await grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log).listSeries().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiUnavailable);
    expect(String(error)).not.toContain('password');
    expect(lines).toEqual([{ level: 'error', msg: 'api call failed', rpc: 'ListSeries', code: 'internal' }]);
  });

  it('gives up on an API that is not there', async () => {
    const { lines, log } = logs();
    await expect(grpcReads({ baseUrl: await closedPort(), timeoutMs: 2000 }, log).getRoster()).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines).toEqual([{ level: 'error', msg: 'api call failed', rpc: 'GetRoster', code: 'unavailable' }]);
  });

  it('gives up on an API that never answers, once the timeout has passed', async () => {
    const { lines, log } = logs();
    const started = Date.now();
    await expect(grpcReads({ baseUrl: await silentServer(), timeoutMs: 300 }, log).listOccurrences('2026-11-01', '2026-11-30')).rejects.toBeInstanceOf(ApiUnavailable);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(2000);
    expect(lines).toEqual([{ level: 'error', msg: 'api call failed', rpc: 'ListOccurrences', code: 'deadline_exceeded' }]);
  });

  it('refuses an answer bigger than 4 MiB rather than hold it', async () => {
    const api = await grpcServer((router) => router.service(ContentService, { getRoster: () => ({ offices: [{ title: 'x'.repeat(5 * 1024 * 1024) }] }) }));
    await expect(grpcReads({ baseUrl: api.url, timeoutMs: 5000 }, () => {}).getRoster()).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcReads.fileHead', () => {
  const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  const HEAD = { filename: 'picnic.pdf', mimeType: 'application/pdf', sizeBytes: 6n, sha256: new Uint8Array(32).fill(171), audience: FileAudience.PUBLIC };
  const answering = async (run: (as: string | null) => unknown) => {
    const api = await grpcServer((router) => router.service(ContentService, { getFileHead: (_req, ctx) => run(ctx.requestHeader.get('authorization')) as never }));
    const { lines, log } = logs();
    return { api, lines, reads: grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log) };
  };

  it("names the copy, as the public or with the reader's token, and takes no place for files", async () => {
    const { api, reads } = await answering((as) => ({ answer: { case: 'head', value: { ...HEAD, ...(as === null ? {} : { audience: FileAudience.OFFICERS }) } } }));
    const all = await Promise.all(Array.from({ length: 50 }, () => reads.fileHead(FILE)));
    expect(all[0]).toEqual({ kind: 'pdf', filename: 'picnic.pdf', size: 6, sha256: 'ab'.repeat(32), audience: 'public', token: false });
    expect(await reads.fileHead(FILE, { bearer: 'member.token' })).toMatchObject({ audience: 'officers', token: true });
    expect(api.seen.map((s) => s.headers['authorization'])).toEqual([...Array<undefined>(50).fill(undefined), 'Bearer member.token']);
    expect(new Set(api.seen.map((s) => s.path))).toEqual(new Set(['/nwfl.mensa.v1.ContentService/GetFileHead']));
  });

  it('says not ready, not found, and that an older API names no copies', async () => {
    expect(await (await answering(() => ({ answer: { case: 'notReady', value: {} } }))).reads.fileHead(FILE)).toEqual({ kind: 'not_ready' });
    const missing = await answering(() => Promise.reject(new ConnectError('file not found', Code.NotFound)));
    expect(await missing.reads.fileHead(FILE)).toEqual({ kind: 'not_found' });
    const older = await grpcServer((router) => router.service(EventService, {}));
    const { lines, log } = logs();
    expect(await grpcReads({ baseUrl: older.url, timeoutMs: 2000 }, log).fileHead(FILE)).toEqual({ kind: 'unnamed' });
    expect([...missing.lines, ...lines]).toEqual([]);
  });

  it('is busy, refused or unavailable as the API says, and unavailable for a head that names no copy or a file that is too large', async () => {
    const of = (code: Code) => () => Promise.reject(new ConnectError('pg: secret', code));
    await expect((await answering(of(Code.ResourceExhausted))).reads.fileHead(FILE)).rejects.toBeInstanceOf(ApiBusy);
    await expect((await answering(of(Code.Unauthenticated))).reads.fileHead(FILE, { bearer: 'member.token' })).rejects.toBeInstanceOf(ApiTokenRefused);
    for (const run of [of(Code.Internal), () => ({}), ...[{ sha256: new Uint8Array(0) }, { audience: FileAudience.UNSPECIFIED }, { sizeBytes: 10n * 1024n * 1024n + 1n }].map((odd) => () => ({ answer: { case: 'head', value: { ...HEAD, ...odd } } }))]) {
      const { reads, lines } = await answering(run);
      await expect(reads.fileHead(FILE)).rejects.toBeInstanceOf(ApiUnavailable);
      expect(lines).toEqual([expect.objectContaining({ level: 'error', rpc: 'GetFileHead' })]);
      expect(JSON.stringify(lines)).not.toContain('secret');
    }
  });
});

// REDACT R3c: a PDF's bytes, streamed through the site as the API serves them to the public.
describe('grpcReads.readFile', () => {
  const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  const head = (size: number, filename = 'picnic-with-withheld.pdf') => ({ part: { case: 'head' as const, value: { filename, mimeType: 'application/pdf', sizeBytes: BigInt(size) } } });
  const chunk = (bytes: Uint8Array) => ({ part: { case: 'chunk' as const, value: bytes } });
  const drainBody = async (body: ReadableStream<Uint8Array>) => Buffer.concat(await Array.fromAsync(body));

  it('streams the head, then the bytes, as the public', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile(req) {
          expect(req.fileId).toBe(FILE);
          yield head(6);
          yield chunk(Buffer.from('%PDF-'));
          yield chunk(Buffer.from('1'));
        },
      }),
    );
    const file = await grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {}).readFile(FILE);
    expect(file.kind).toBe('pdf');
    if (file.kind !== 'pdf') return;
    expect({ filename: file.filename, size: file.size }).toEqual({ filename: 'picnic-with-withheld.pdf', size: 6 });
    expect((await drainBody(file.body)).toString()).toBe('%PDF-1');
    expect(api.seen.map((s) => s.path)).toEqual(['/nwfl.mensa.v1.ContentService/ReadFile']);
    expect(api.seen[0]!.headers['authorization']).toBeUndefined();
    expect(api.seen[0]!.headers['cookie']).toBeUndefined();
  });

  it('says not ready, and not found for NOT_FOUND', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile(req) {
          if (req.fileId !== FILE) throw new ConnectError('file not found', Code.NotFound);
          yield { part: { case: 'notReady' as const, value: {} } };
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect(await reads.readFile(FILE)).toEqual({ kind: 'not_ready' });
    expect(await reads.readFile('00000000-0000-4000-8000-000000000000')).toEqual({ kind: 'not_found' });
  });

  it('turns a failure, an empty answer, one that does not start with its head, or a file over 10 MiB into ApiUnavailable', async () => {
    for (const run of [
      // eslint-disable-next-line require-yield
      async function* () {
        throw new ConnectError('pg: secret', Code.Internal);
      },
      async function* () {},
      async function* () {
        yield chunk(Buffer.from('%PDF-'));
      },
      async function* () {
        yield head(10 * 1024 * 1024 + 1);
        yield chunk(Buffer.from('%PDF-'));
      },
    ]) {
      const api = await grpcServer((router) => router.service(ContentService, { readFile: run }));
      const { lines, log } = logs();
      await expect(grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log).readFile(FILE)).rejects.toBeInstanceOf(ApiUnavailable);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: 'error', msg: 'api call failed', rpc: 'ReadFile' });
      expect(JSON.stringify(lines)).not.toContain('secret');
    }
  });

  it('fails the body, and logs it, when the stream breaks or runs past or short of its head', async () => {
    for (const [name, run] of [
      [
        'broken',
        async function* () {
          yield head(10);
          yield chunk(Buffer.from('%PDF-'));
          throw new ConnectError('pg: secret', Code.Internal);
        },
      ],
      [
        'longer than its head',
        async function* () {
          yield head(3);
          yield chunk(Buffer.from('%PDF-'));
        },
      ],
      [
        'shorter than its head',
        async function* () {
          yield head(30);
          yield chunk(Buffer.from('%PDF-'));
        },
      ],
      [
        'a second head',
        async function* () {
          yield head(5);
          yield head(5);
        },
      ],
    ] as const) {
      const api = await grpcServer((router) => router.service(ContentService, { readFile: run }));
      const { lines, log } = logs();
      const file = await grpcReads({ baseUrl: api.url, timeoutMs: 5000 }, log).readFile(FILE);
      if (file.kind !== 'pdf') throw new Error(`${name}: ${file.kind}`);
      await expect(drainBody(file.body), name).rejects.toThrow();
      expect(lines, name).toEqual([expect.objectContaining({ level: 'error', msg: 'api stream failed', rpc: 'ReadFile' })]);
      expect(JSON.stringify(lines)).not.toContain('secret');
    }
  });

  it('hands on which copy it is, when the head names one whole', async () => {
    for (const [named, copy] of [
      [{ sha256: new Uint8Array(32).fill(171), audience: FileAudience.MEMBERS }, { sha256: 'ab'.repeat(32), audience: 'members' }],
      [{}, {}],
      [{ sha256: new Uint8Array(31), audience: FileAudience.PUBLIC }, {}],
      [{ sha256: new Uint8Array(32) }, {}],
    ] as const) {
      const api = await grpcServer((router) =>
        router.service(ContentService, {
          async *readFile() {
            yield { part: { case: 'head' as const, value: { ...head(5).part.value, ...named } } };
            yield chunk(Buffer.from('%PDF-'));
          },
        }),
      );
      const file = await grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {}).readFile(FILE);
      if (file.kind !== 'pdf') throw new Error(file.kind);
      expect({ ...(file.sha256 && { sha256: file.sha256 }), ...(file.audience && { audience: file.audience }) }).toEqual(copy);
      await file.body.cancel();
    }
  });

  // file-places.ts: the API runs few file calls at once and refuses the rest, so further readers wait here.
  it('asks for a few files at once, the rest in turn as each ends, is let go, or is none', async () => {
    let open = 0;
    let most = 0;
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile(req) {
          most = Math.max(most, ++open);
          try {
            await new Promise((resolve) => setTimeout(resolve, 10));
            if (req.fileId !== FILE) throw new ConnectError('file not found', Code.NotFound);
            yield head(6);
            yield chunk(Buffer.from('%PDF-1'));
          } finally {
            open--;
          }
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    const kinds = await Promise.all(
      Array.from({ length: 40 }, async (_, n) => {
        const file = await reads.readFile(n % 4 === 0 ? '00000000-0000-4000-8000-000000000000' : FILE);
        if (file.kind !== 'pdf') return file.kind;
        if (n % 4 === 1) await file.body.cancel();
        else expect((await drainBody(file.body)).toString()).toBe('%PDF-1');
        return file.kind;
      }),
    );
    expect(kinds.filter((k) => k === 'pdf')).toHaveLength(30);
    expect(most).toBeLessThanOrEqual(5);
  });

  it('is busy when the API has no room for the file, and unavailable for a file too big', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile(req) {
          if (req.fileId !== FILE) throw new ConnectError('full', Code.ResourceExhausted);
          yield head(10 * 1024 * 1024 + 1);
        },
      }),
    );
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log);
    await expect(reads.readFile('00000000-0000-4000-8000-000000000000')).rejects.toBeInstanceOf(ApiBusy);
    expect(lines).toEqual([expect.objectContaining({ level: 'error', msg: 'api call failed', rpc: 'ReadFile', code: 'resource_exhausted' })]);
    const tooBig: unknown = await reads.readFile(FILE).catch((error: unknown) => error);
    expect(tooBig).toBeInstanceOf(ApiUnavailable);
    expect(tooBig).not.toBeInstanceOf(ApiBusy);
  });

  it('takes a place as signed in, signed out, or for someone signed in with no token sent', async () => {
    const api = await grpcServer((router) => router.service(ContentService, { async *readFile() { yield { part: { case: 'notReady' as const, value: {} } }; } }));
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    const take = vi.spyOn(filePlaces, 'take');
    await reads.readFile(FILE, { bearer: 'tok' });
    await reads.readFile(FILE);
    await reads.readFile(FILE, undefined, 'signed-in-public');
    expect(take.mock.calls).toEqual([[true], [false], ['signed-in-public']]);
    take.mockRestore();
    expect(api.seen.map((s) => s.headers['authorization'])).toEqual(['Bearer tok', undefined, undefined]);
  });

  it('is busy, the API not asked, when no place comes free in time', async () => {
    const api = await grpcServer((router) => router.service(ContentService, { async *readFile() { yield head(6); await new Promise((resolve) => setTimeout(resolve, 500)); } }));
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log);
    const take = vi.spyOn(filePlaces, 'take').mockResolvedValue(undefined);
    await expect(reads.readFile(FILE)).rejects.toBeInstanceOf(ApiBusy);
    take.mockRestore();
    expect(api.seen).toHaveLength(0);
    expect(lines).toEqual([expect.objectContaining({ level: 'warn', msg: 'no place for the file', rpc: 'ReadFile' })]);
  });

  it('stops reading when the reader goes away', async () => {
    let sent = 0;
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile() {
          yield head(64 * 1024 * 100);
          for (let n = 0; n < 100; n++) {
            sent++;
            yield chunk(new Uint8Array(64 * 1024));
          }
        },
      }),
    );
    const file = await grpcReads({ baseUrl: api.url, timeoutMs: 5000 }, () => {}).readFile(FILE);
    if (file.kind !== 'pdf') throw new Error(file.kind);
    const reader = file.body.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toBeLessThan(100);
  });

  // PDFVIEW: /read reads a file's head only and lets its body go unread. That is no failure: nothing is logged.
  it('logs nothing when the reader lets the body go, read or unread', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        async *readFile() {
          yield head(64 * 1024 * 10);
          for (let n = 0; n < 10; n++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            yield chunk(new Uint8Array(64 * 1024));
          }
        },
      }),
    );
    for (const read of [false, true]) {
      const { lines, log } = logs();
      const file = await grpcReads({ baseUrl: api.url, timeoutMs: 5000 }, log).readFile(FILE);
      if (file.kind !== 'pdf') throw new Error(file.kind);
      if (read) {
        const reader = file.body.getReader();
        await reader.read();
        await reader.cancel();
      } else {
        await file.body.cancel();
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(lines, String(read)).toEqual([]);
    }
  });
});

// A14 (S5a): a signed-in reader's token, forwarded on the two news reads only.
describe('grpcReads as a signed-in reader', () => {
  const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  // Shaped like a JWT (three parts, every b64token character), but plainly a test value.
  const TOKEN = 'test.member-token.sig~nature+/=';
  const member: Reader = { bearer: TOKEN };

  /** Every read the API has, answering as the public would. */
  const everything = (router: ConnectRouter) => {
    router.service(EventService, {
      listOccurrences: () => ({ occurrences: [] }),
      getOccurrence: (req) => ({ occurrence: create(EventOccurrenceSchema, { id: req.id }) }),
      listSeries: () => ({ series: [] }),
    });
    router.service(ContentService, {
      getRoster: () => ({ offices: [] }),
      listPublishedItems: () => ({ items: [{ slug: 'x' }] }),
      async *readFile() {
        yield { part: { case: 'notReady' as const, value: {} } };
      },
    });
  };

  it('gives the issues of some years whole, or not at all: a list cut off at the last page asked for is unavailable', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        listPublishedItems: (req) => {
          const at = Number(req.pageToken || 0);
          return { items: [{ slug: `item-${at}` }], nextPageToken: at < 3 ? String(at + 1) : '' };
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    for (const years of [{ from: 2009, to: 2009 }, { to: 2006 }, { from: 2026 }]) {
      await expect(reads.listPublishedItems(ContentKind.DOCUMENT, 1, undefined, 3, years)).rejects.toBeInstanceOf(ApiUnavailable);
      expect(await reads.listPublishedItems(ContentKind.DOCUMENT, 1, undefined, 4, years)).toHaveLength(4);
    }
    expect(await reads.listPublishedItems(ContentKind.DOCUMENT, 1, undefined, 3)).toHaveLength(3);
  });

  it('PUBLISH-TRUTH P5: follows the page token, as the reader, up to the pages asked for and never further', async () => {
    const asked: string[] = [];
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        listPublishedItems: (req) => {
          asked.push(req.pageToken);
          const at = req.pageToken === '' ? 0 : Number(req.pageToken.slice(1));
          return { items: [{ slug: `item-${at}` }], nextPageToken: at < 9 ? `p${at + 1}` : '' };
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect((await reads.listPublishedItems(ContentKind.MINUTES, 1, member, 3)).map((i) => i.slug)).toEqual(['item-0', 'item-1', 'item-2']);
    expect(asked).toEqual(['', 'p1', 'p2']);
    expect(api.seen.map((call) => call.headers['authorization'])).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    asked.length = 0;
    expect(await reads.listPublishedItems(ContentKind.MINUTES, 1, undefined, 50)).toHaveLength(10);
    expect(asked).toEqual(['', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']);
    asked.length = 0;
    expect(await reads.listPublishedItems(ContentKind.MINUTES, 1)).toHaveLength(1);
    expect(asked).toEqual(['']);
  });

  // ARCH-SCALE: older issues are loaded after the current one, so the latest published are not the newest issues.
  it('asks for the documents, which hold the newsletter\'s issues, by issue date', async () => {
    const orders: PublishedItemOrder[] = [];
    const api = await grpcServer((router) => {
      router.service(ContentService, { listPublishedItems: (req) => (orders.push(req.order), { items: [] }) });
    });
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    await reads.listPublishedItems(ContentKind.DOCUMENT, 50);
    await reads.listPublishedItems(ContentKind.ARTICLE, 10);
    expect(orders).toEqual([PublishedItemOrder.ISSUE_DATE, PublishedItemOrder.UNSPECIFIED]);
  });

  it('asks for the issues of some years when told to, and names none otherwise', async () => {
    const years: number[][] = [];
    const api = await grpcServer((router) => {
      router.service(ContentService, { listPublishedItems: (req) => (years.push([req.issueYearFrom, req.issueYearTo]), { items: [] }) });
    });
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    await reads.listPublishedItems(ContentKind.DOCUMENT, 49, undefined, 1, { from: 2015, to: 2015 });
    await reads.listPublishedItems(ContentKind.DOCUMENT, 49, undefined, 1, { to: 2006 });
    await reads.listPublishedItems(ContentKind.DOCUMENT, 24);
    expect(years).toEqual([[2015, 2015], [0, 2006], [0, 0]]);
  });

  it('sends the bearer on ListPublishedItems and ReadFile when given one, and on nothing else', async () => {
    const api = await grpcServer(everything);
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    await reads.listPublishedItems(ContentKind.ARTICLE, 10, member);
    await reads.readFile(FILE, member);
    await reads.listOccurrences('2026-11-01', '2026-11-30');
    await reads.getOccurrence(SERIES);
    await reads.listSeries();
    await reads.getRoster();
    await reads.listPublishedItems(ContentKind.ANNOUNCEMENT, 3);
    await reads.readFile(FILE);
    const auth = api.seen.map((s) => [s.path.split('/').at(-1), s.headers['authorization']]);
    expect(auth).toEqual([
      ['ListPublishedItems', `Bearer ${TOKEN}`],
      ['ReadFile', `Bearer ${TOKEN}`],
      ['ListOccurrences', undefined],
      ['GetOccurrence', undefined],
      ['ListSeries', undefined],
      ['GetRoster', undefined],
      ['ListPublishedItems', undefined],
      ['ReadFile', undefined],
    ]);
    for (const call of api.seen) expect(call.headers['cookie']).toBeUndefined();
  });

  it('sends no Authorization header at all for a bearer that is not one RFC 6750 b64token: no header injection', async () => {
    const api = await grpcServer(everything);
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    const bad = ['', ' ', 'two words', `${TOKEN}\r\nCookie: a=b`, `${TOKEN}\n`, 'Bearer x', 'a=b', 'é', 'tab\there', '=abc'];
    for (const bearer of bad) {
      await reads.listPublishedItems(ContentKind.ARTICLE, 10, { bearer });
      await reads.readFile(FILE, { bearer });
    }
    expect(api.seen).toHaveLength(bad.length * 2);
    for (const call of api.seen) expect(call.headers['authorization']).toBeUndefined();
  });

  it('turns UNAUTHENTICATED into ApiTokenRefused when a bearer went, and logs the call and the code, never the token', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        listPublishedItems: () => {
          throw new ConnectError(`invalid token ${TOKEN}`, Code.Unauthenticated);
        },
        // eslint-disable-next-line require-yield
        async *readFile() {
          throw new ConnectError(`invalid token ${TOKEN}`, Code.Unauthenticated);
        },
      }),
    );
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log);
    const listed = await reads.listPublishedItems(ContentKind.ARTICLE, 10, member).catch((e: unknown) => e);
    const read = await reads.readFile(FILE, member).catch((e: unknown) => e);
    expect(listed).toBeInstanceOf(ApiTokenRefused);
    expect(read).toBeInstanceOf(ApiTokenRefused);
    expect(listed).not.toBeInstanceOf(ApiUnavailable);
    expect((listed as ApiTokenRefused).rpc).toBe('ListPublishedItems');
    expect(lines).toEqual([
      { level: 'warn', msg: 'api refused the token', rpc: 'ListPublishedItems', code: 'unauthenticated' },
      { level: 'warn', msg: 'api refused the token', rpc: 'ReadFile', code: 'unauthenticated' },
    ]);
    expect(JSON.stringify(lines) + String(listed) + String(read)).not.toContain(TOKEN);
  });

  it('keeps UNAUTHENTICATED without a bearer as ApiUnavailable, as before, and any other failure with one too', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        listPublishedItems: (req) => {
          throw new ConnectError('no', req.pageSize === 1 ? Code.Unauthenticated : Code.PermissionDenied);
        },
      }),
    );
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log);
    expect(await reads.listPublishedItems(ContentKind.ARTICLE, 1).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(await reads.listPublishedItems(ContentKind.ARTICLE, 2, member).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(await reads.listPublishedItems(ContentKind.ARTICLE, 1, { bearer: 'not a token' }).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(lines.map((l) => l['code'])).toEqual(['unauthenticated', 'permission_denied', 'unauthenticated']);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
  });

  it('a read the site cannot make fails the same with or without a reader', async () => {
    const reads = unavailableReads();
    await expect(reads.listPublishedItems(ContentKind.ARTICLE, 10, member)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(reads.readFile(FILE, member)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcReads.getLinkTarget (LINKS L4)', () => {
  const LINK = 'abcdefghijklmnopqrstuvwxyz';
  const FILE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  const AT = new Date('2026-11-04T15:00:00Z');
  const TOKEN = 'test.member-token.sig~nature+/=';

  it('reads an active link as the public: its URL, host, kind, confirm flag, file, page and date, with no Authorization or Cookie', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        getLinkTarget: (req) =>
          req.linkId === LINK
            ? { status: LinkTargetStatus.ACTIVE, url: 'https://club.example/a', host: 'club.example', kind: LinkTargetKind.WEB, confirm: true, fileId: FILE, page: 2, statusAt: timestampFromDate(AT) }
            : { status: LinkTargetStatus.ACTIVE, url: 'mailto:events@example.org', host: 'example.org', kind: LinkTargetKind.MAIL, fileId: FILE, page: 1 },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect(await reads.getLinkTarget(LINK)).toEqual({ kind: 'active', url: 'https://club.example/a', host: 'club.example', mail: false, confirm: true, fileId: FILE, page: 2, checkedAt: AT });
    expect(await reads.getLinkTarget('bbbbbbbbbbbbbbbbbbbbbbbbbb')).toEqual({ kind: 'active', url: 'mailto:events@example.org', host: 'example.org', mail: true, confirm: false, fileId: FILE, page: 1 });
    expect(api.seen.map((s) => s.path)).toEqual(['/nwfl.mensa.v1.ContentService/GetLinkTarget', '/nwfl.mensa.v1.ContentService/GetLinkTarget']);
    for (const call of api.seen) {
      expect(call.headers['authorization']).toBeUndefined();
      expect(call.headers['cookie']).toBeUndefined();
    }
  });

  it('reads a link turned off as disabled, with its date, file and page and nothing else', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        getLinkTarget: (req) => ({ status: LinkTargetStatus.DISABLED, url: 'https://ignored.example/', host: 'ignored.example', fileId: FILE, page: 3, ...(req.linkId === LINK ? { statusAt: timestampFromDate(AT) } : {}) }),
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect(await reads.getLinkTarget(LINK)).toEqual({ kind: 'disabled', fileId: FILE, page: 3, at: AT });
    expect(await reads.getLinkTarget('bbbbbbbbbbbbbbbbbbbbbbbbbb')).toEqual({ kind: 'disabled', fileId: FILE, page: 3 });
  });

  it('reads NOT_FOUND, an unknown status and an unknown kind as not found', async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        getLinkTarget: (req) => {
          if (req.linkId === LINK) throw new ConnectError('link not found', Code.NotFound);
          if (req.linkId.startsWith('b')) return { status: LinkTargetStatus.UNSPECIFIED, url: 'https://club.example/', host: 'club.example', kind: LinkTargetKind.WEB, fileId: FILE, page: 1 };
          return { status: LinkTargetStatus.ACTIVE, url: 'https://club.example/', host: 'club.example', kind: LinkTargetKind.UNSPECIFIED, fileId: FILE, page: 1 };
        },
      }),
    );
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect(await reads.getLinkTarget(LINK)).toEqual({ kind: 'not_found' });
    expect(await reads.getLinkTarget('bbbbbbbbbbbbbbbbbbbbbbbbbb')).toEqual({ kind: 'not_found' });
    expect(await reads.getLinkTarget('cccccccccccccccccccccccccc')).toEqual({ kind: 'not_found' });
  });

  it("sends a signed-in reader's token, and turns UNAUTHENTICATED with one into ApiTokenRefused, any other failure into ApiUnavailable", async () => {
    const api = await grpcServer((router) =>
      router.service(ContentService, {
        getLinkTarget: (req) => {
          throw new ConnectError(`no ${TOKEN}`, req.linkId === LINK ? Code.Unauthenticated : Code.Internal);
        },
      }),
    );
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log);
    expect(await reads.getLinkTarget(LINK, { bearer: TOKEN }).catch((e: unknown) => e)).toBeInstanceOf(ApiTokenRefused);
    expect(await reads.getLinkTarget('bbbbbbbbbbbbbbbbbbbbbbbbbb', { bearer: TOKEN }).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(await reads.getLinkTarget(LINK).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    await reads.getLinkTarget(LINK, { bearer: 'not a token' }).catch(() => undefined);
    expect(api.seen.map((s) => s.headers['authorization'])).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, undefined, undefined]);
    expect(lines.map((l) => [l['rpc'], l['code']])).toEqual([
      ['GetLinkTarget', 'unauthenticated'],
      ['GetLinkTarget', 'internal'],
      ['GetLinkTarget', 'unauthenticated'],
      ['GetLinkTarget', 'unauthenticated'],
    ]);
    expect(JSON.stringify(lines)).not.toContain(TOKEN);
    await expect(unavailableReads().getLinkTarget(LINK)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

/** Compile-time only (never run): the calendar, the roster and the series take no reader, so no page can forward a token on them. */
export function onlyTheNewsReadsTakeAReader(reads: ApiReads, as: Reader): void {
  // @ts-expect-error listOccurrences takes no reader
  void reads.listOccurrences('2026-11-01', '2026-11-30', as);
  // @ts-expect-error getOccurrence takes no reader
  void reads.getOccurrence(SERIES, as);
  // @ts-expect-error listSeries takes no reader
  void reads.listSeries(as);
  // @ts-expect-error getRoster takes no reader
  void reads.getRoster(as);
}

describe('grpcReads.search (ARCHIVE-SEARCH S4)', () => {
  const FILE = 'f0000000-0000-4000-8000-0000000000e1';
  const TOKEN = 'test.member-token.sig~nature+/=';
  const SECRET = 'zebra crossing';
  const hit = { hit: { case: 'issuePage' as const, value: { fileId: FILE, issueLabel: 'Pensa Mensa, March 2019', page: 4, snippet: 'a \uE000zebra\uE001' } } };

  it('asks as the public: the query and the page, with no Authorization or Cookie, and hands back the hits and whether there are more', async () => {
    const asked: unknown[] = [];
    const { url, seen } = await grpcServer((router) => {
      router.service(SearchService, { search: (req) => (asked.push({ query: req.query, page: req.page }), { hits: [hit], hasMore: true }) });
    });
    const { lines, log } = logs();
    const got = await grpcReads({ baseUrl: url, timeoutMs: 2000 }, log).search(SECRET, 2);
    expect(asked).toEqual([{ query: SECRET, page: 2 }]);
    expect(got).toMatchObject({ kind: 'ok', hasMore: true });
    expect(got.kind === 'ok' && got.hits.map((h) => h.hit.value)).toMatchObject([{ fileId: FILE, page: 4 }]);
    expect(seen[0]!.path).toBe('/nwfl.mensa.v1.SearchService/Search');
    expect(seen[0]!.headers['content-type']).toMatch(/^application\/grpc/);
    expect(seen[0]!.headers['authorization']).toBeUndefined();
    expect(seen[0]!.headers['cookie']).toBeUndefined();
    // The query travels in the message alone: never in the path or a header, and nothing is logged.
    expect(JSON.stringify(seen)).not.toContain('zebra');
    expect(lines).toEqual([]);
  });

  it("sends a signed-in reader's token, and no header for a bearer that is not one b64token", async () => {
    const { url, seen } = await grpcServer((router) => {
      router.service(SearchService, { search: () => ({ hits: [], hasMore: false }) });
    });
    const reads = grpcReads({ baseUrl: url, timeoutMs: 2000 }, () => {});
    expect(await reads.search(SECRET, 1, { bearer: TOKEN })).toEqual({ kind: 'ok', hits: [], hasMore: false });
    await reads.search(SECRET, 1, { bearer: 'not a token\r\nx: y' });
    expect(seen.map((s) => s.headers['authorization'])).toEqual([`Bearer ${TOKEN}`, undefined]);
  });

  it('reads INVALID_ARGUMENT as invalid, and the API at its limit or out of time as busy, logging the call and the code and never the query', async () => {
    const codes: Record<string, Code> = { 'not plain': Code.InvalidArgument, [SECRET]: Code.ResourceExhausted, 'zebra slow': Code.DeadlineExceeded };
    const { url } = await grpcServer((router) => {
      router.service(SearchService, {
        search: (req) => {
          throw new ConnectError(`refused: ${req.query}`, codes[req.query]!);
        },
      });
    });
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: url, timeoutMs: 2000 }, log);
    expect(await reads.search('not plain', 1)).toEqual({ kind: 'invalid' });
    expect(await reads.search(SECRET, 1)).toEqual({ kind: 'busy' });
    expect(await reads.search('zebra slow', 1)).toEqual({ kind: 'busy' });
    expect(lines).toEqual([
      { level: 'warn', msg: 'api search refused', rpc: 'Search', code: 'invalid_argument' },
      { level: 'warn', msg: 'api search busy', rpc: 'Search', code: 'resource_exhausted' },
      { level: 'warn', msg: 'api search busy', rpc: 'Search', code: 'deadline_exceeded' },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/zebra|plain/);
  });

  it('reads an API that never answers as busy once the timeout has passed', async () => {
    const { lines, log } = logs();
    expect(await grpcReads({ baseUrl: await silentServer(), timeoutMs: 150 }, log).search(SECRET, 1)).toEqual({ kind: 'busy' });
    expect(JSON.stringify(lines)).not.toContain('zebra');
  });

  it('turns UNAUTHENTICATED with a token into ApiTokenRefused, and any other failure into ApiUnavailable, never logging the query or the token', async () => {
    const { url } = await grpcServer((router) => {
      router.service(SearchService, {
        search: (req) => {
          throw new ConnectError(`no: ${req.query}`, req.page === 1 ? Code.Unauthenticated : Code.Internal);
        },
      });
    });
    const { lines, log } = logs();
    const reads = grpcReads({ baseUrl: url, timeoutMs: 2000 }, log);
    expect(await reads.search(SECRET, 1, { bearer: TOKEN }).catch((e: unknown) => e)).toBeInstanceOf(ApiTokenRefused);
    expect(await reads.search(SECRET, 1).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(await reads.search(SECRET, 2, { bearer: TOKEN }).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
    expect(lines).toEqual([
      { level: 'warn', msg: 'api refused the token', rpc: 'Search', code: 'unauthenticated' },
      { level: 'error', msg: 'api call failed', rpc: 'Search', code: 'unauthenticated' },
      { level: 'error', msg: 'api call failed', rpc: 'Search', code: 'internal' },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/zebra|member-token/);
    expect(await grpcReads({ baseUrl: await closedPort(), timeoutMs: 500 }, () => {}).search(SECRET, 1).catch((e: unknown) => e)).toBeInstanceOf(ApiUnavailable);
  });

  it('is unavailable when the API is set up wrongly', async () => {
    await expect(unavailableReads().search(SECRET, 1)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcReads.readPicture', () => {
  const PICTURE = '3e4f5a6b-7c8d-4e9f-a0b1-c2d3e4f5a6b7';
  const BYTES = Buffer.from('made-up picture bytes');
  const SHA = createHash('sha256').update(BYTES).digest();
  const head = (over: Record<string, unknown> = {}) => ({ part: { case: 'info' as const, value: { mimeType: 'image/webp', width: 1024, height: 683, sizeBytes: BigInt(BYTES.length), sha256: SHA, membersOnly: false, unchanged: false, ...over } } });
  const chunk = (bytes: Uint8Array) => ({ part: { case: 'chunk' as const, value: bytes } });
  const INFO = { type: 'image/webp', size: BYTES.length, sha256: SHA.toString('hex'), membersOnly: false };
  const open = () => true;
  const reading = async (run: (req: ReadPictureRequest, ctx: { signal: AbortSignal }) => AsyncIterable<MessageInitShape<typeof ReadPictureResponseSchema>>) => {
    const api = await grpcServer((router) => router.service(PictureService, { readPicture: run }));
    const { lines, log } = logs();
    return { api, lines, reads: grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, log) };
  };

  it('gives the whole copy, asked for by size, as the public or the reader', async () => {
    const asked: ReadPictureRequest[] = [];
    const { api, reads } = await reading(async function* (req) {
      asked.push(req);
      yield head();
      yield chunk(BYTES.subarray(0, 5));
      yield chunk(BYTES.subarray(5));
    });
    expect(await reads.readPicture(PICTURE, '1024', undefined, { room: open })).toEqual({ kind: 'picture', info: INFO, bytes: BYTES });
    await reads.readPicture(PICTURE, '1024-jpeg', { bearer: 'abc' }, { room: open, known: SHA.toString('hex') });
    await reads.readPicture(PICTURE, '512', undefined, { room: open });
    await reads.readPicture(PICTURE, '1600', undefined, { room: open });
    expect(asked.map((req) => [req.pictureId, req.size, Buffer.from(req.knownSha256).toString('hex')])).toEqual([[PICTURE, PictureSize.WEBP_1024, ''], [PICTURE, PictureSize.JPEG_1024, SHA.toString('hex')], [PICTURE, PictureSize.WEBP_512, ''], [PICTURE, PictureSize.WEBP_1600, '']]);
    expect(api.seen.map((s) => s.headers['authorization'])).toEqual([undefined, 'Bearer abc', undefined, undefined]);
  });

  it('says unchanged, not found and busy as the api does, and logs none of them as a failure', async () => {
    const { reads, lines } = await reading(async function* (req) {
      if (req.size === PictureSize.WEBP_512) throw new ConnectError('picture not found', Code.NotFound);
      if (req.size === PictureSize.WEBP_1600) throw new ConnectError('too many', Code.ResourceExhausted);
      yield head({ unchanged: true });
    });
    expect(await reads.readPicture(PICTURE, '1024', undefined, { room: open, known: SHA.toString('hex') })).toEqual({ kind: 'unchanged', info: INFO });
    expect(await reads.readPicture(PICTURE, '512', undefined, { room: open })).toEqual({ kind: 'not_found' });
    expect(await reads.readPicture(PICTURE, '1600', undefined, { room: open })).toEqual({ kind: 'busy' });
    expect(lines).toEqual([]);
  });

  it('lets the call go before its bytes when there is no room for them', async () => {
    let ended = false;
    const { reads, lines } = await reading(async function* (_req, ctx) {
      ctx.signal.addEventListener('abort', () => (ended = true));
      yield head();
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
    });
    const sizes: number[] = [];
    expect(await reads.readPicture(PICTURE, '1024', undefined, { room: (size) => (sizes.push(size), false) })).toEqual({ kind: 'no_room', info: INFO });
    expect(sizes).toEqual([BYTES.length]);
    await vi.waitFor(() => expect(ended).toBe(true));
    expect(lines).toEqual([]);
  });

  it('ends quietly for a reader who has left', async () => {
    const { reads, lines } = await reading(async function* (_req, ctx) {
      yield head();
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve));
    });
    const away = new AbortController();
    const read = reads.readPicture(PICTURE, '1024', undefined, { signal: away.signal, room: () => (setTimeout(() => away.abort(), 10), true) });
    expect(await read).toEqual({ kind: 'left' });
    expect(lines).toEqual([]);
  });

  it.each<[string, unknown[]]>([
    ['nothing at all', []],
    ['no info first', [chunk(BYTES)]],
    ['too few bytes', [head(), chunk(BYTES.subarray(1))]],
    ['too many bytes', [head(), chunk(BYTES), chunk(BYTES)]],
    ['another kind of file', [head({ mimeType: 'text/html' }), chunk(BYTES)]],
    ['a size over the limit', [head({ sizeBytes: 4n * 1024n * 1024n + 1n })]],
    ['no size', [head({ sizeBytes: 0n })]],
    ['no real mark', [head({ sha256: new Uint8Array(3) }), chunk(BYTES)]],
    ['two infos', [head(), head()]],
    ['unchanged, though nothing was said to be known', [head({ unchanged: true })]],
  ])('is unavailable, with one line, for an answer of %s', async (_what, parts) => {
    const { reads, lines } = await reading(async function* () {
      yield* parts as never[];
    });
    await expect(reads.readPicture(PICTURE, '1024', undefined, { room: open })).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines).toEqual([expect.objectContaining({ level: 'error', msg: 'api call failed', rpc: 'ReadPicture', code: 'data_loss' })]);
  });

  it('says that a token was refused', async () => {
    // eslint-disable-next-line require-yield
    const { reads } = await reading(async function* () {
      throw new ConnectError('no', Code.Unauthenticated);
    });
    await expect(reads.readPicture(PICTURE, '1024', { bearer: 'abc' }, { room: open })).rejects.toBeInstanceOf(ApiTokenRefused);
    await expect(unavailableReads().readPicture(PICTURE, '1024', undefined, { room: open })).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcReads.getPlacedPicture', () => {
  it('asks by place, and by series for an event, as the public or the reader; no picture is none', async () => {
    const asked: [PicturePlace, string][] = [];
    const api = await grpcServer((router) => router.service(PictureService, { getPlacedPicture: (req) => (asked.push([req.place, req.seriesId]), req.place === PicturePlace.HOME ? { picture: { pictureId: 'x', caption: 'Lunch' } } : {}) }));
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    expect((await reads.getPlacedPicture('home', ''))!.caption).toBe('Lunch');
    for (const place of ['about-first', 'about-second', 'join'] as const) expect(await reads.getPlacedPicture(place, '')).toBeUndefined();
    await reads.getPlacedPicture('event', SERIES, { bearer: 'abc' });
    expect(asked).toEqual([[PicturePlace.HOME, ''], [PicturePlace.ABOUT_FIRST, ''], [PicturePlace.ABOUT_SECOND, ''], [PicturePlace.JOIN, ''], [PicturePlace.EVENT, SERIES]]);
    expect(api.seen.map((s) => s.headers['authorization'])).toEqual([undefined, undefined, undefined, undefined, 'Bearer abc']);
  });

  it('gives up after 0.7 seconds, and leaves the log line to its caller; an API that does not know the call is no other case', async () => {
    const { lines, log } = logs();
    const from = performance.now();
    await expect(grpcReads({ baseUrl: await silentServer(), timeoutMs: 60_000 }, log).getPlacedPicture('home', '')).rejects.toBeInstanceOf(ApiUnavailable);
    expect(performance.now() - from).toBeGreaterThan(600);
    expect(performance.now() - from).toBeLessThan(5_000);
    const old = await grpcServer(() => {});
    await expect(grpcReads({ baseUrl: old.url, timeoutMs: 2000 }, log).getPlacedPicture('home', '')).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines).toEqual([]);
    await expect(unavailableReads().getPlacedPicture('home', '')).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('says that a token was refused', async () => {
    const api = await grpcServer((router) => router.service(PictureService, { getPlacedPicture: () => { throw new ConnectError('no', Code.Unauthenticated); } }));
    const reads = grpcReads({ baseUrl: api.url, timeoutMs: 2000 }, () => {});
    await expect(reads.getPlacedPicture('home', '', { bearer: 'abc' })).rejects.toBeInstanceOf(ApiTokenRefused);
    await expect(reads.getPlacedPicture('home', '')).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('the connection of pictures', () => {
  it('is their own, and a page is read on another', async () => {
    let pending: (() => void) | undefined;
    const sessions: Record<'page' | 'picture', Set<unknown>> = { page: new Set(), picture: new Set() };
    const adapter = connectNodeAdapter({
      grpc: true, grpcWeb: false, connect: false,
      routes: (router) => {
        router.service(ContentService, { getRoster: async () => (await new Promise<void>((resolve) => (pending = resolve)), { offices: [] }) });
        router.service(PictureService, { async *readPicture() { yield* []; await new Promise(() => {}); } });
      },
    });
    const server = http2.createServer((req, res) => {
      const { session } = req.stream;
      sessions[req.url.includes('PictureService') ? 'picture' : 'page'].add(session);
      void adapter(req, res);
      if (req.url.includes('PictureService')) setTimeout(() => session!.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise((resolve) => (server.close(() => resolve()), [...sessions.page, ...sessions.picture].forEach((session) => (session as http2.ServerHttp2Session).destroy()))));
    const reads = grpcReads({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 5000 }, () => {});
    const page = reads.getRoster();
    await vi.waitFor(() => expect(pending).toBeDefined());
    await expect(reads.readPicture(SERIES, '1024', undefined, { room: () => true })).rejects.toBeInstanceOf(ApiUnavailable);
    pending!();
    expect(await page).toEqual([]);
    expect([...sessions.picture].some((session) => sessions.page.has(session))).toBe(false);
  });
});
