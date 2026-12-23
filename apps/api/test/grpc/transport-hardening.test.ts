// A1-FIX: the gRPC port's edges, after the A1 challenge.
//   - Only application/grpc and application/grpc+proto get in; +json and the
//     rest are 415 before Connect sees them.
//   - An error raised before any interceptor runs (a bad envelope, a size cap,
//     a bad header) gets an access-log line (request id, method, code) and a
//     fixed grpc-message per code that never echoes the caller's input.
//   - Bounds per caller and per process: at most 16 concurrent streams per
//     connection, a cap on active streams across connections, and a receive
//     deadline, so a slow sender cannot hold a buffer.
import { create, toBinary } from '@bufbuild/protobuf';
import { createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Health, HealthCheckRequestSchema } from '../../src/gen/grpc/health/v1/health_pb.js';
import { healthRoutes } from '../../src/grpc/health.js';
import { accessLogInterceptor } from '../../src/grpc/interceptors.js';
import { MAX_ACTIVE_STREAMS, MAX_CONCURRENT_STREAMS, READ_MAX_BYTES, createGrpcServer } from '../../src/grpc/server.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { createReadiness } from '../../src/readiness.js';
import { CALLERS, CHECKER, STRANGER, TUNNEL, WEB } from '../helpers/callers.js';
import { callHeaders } from '../helpers/calls.js';
import { grpcFrame, h2Request } from '../helpers/h2.js';
import { captureLogs, closeHard, listen } from '../helpers/servers.js';

const CHECK = '/grpc.health.v1.Health/Check';
const CANARY = 'CANARY-caller-input-5d1e';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const checkFrame = (service = ''): Uint8Array => grpcFrame(toBinary(HealthCheckRequestSchema, create(HealthCheckRequestSchema, { service })));
const grpcHeaders = (extra: http2.OutgoingHttpHeaders = {}): http2.OutgoingHttpHeaders => ({
  ':method': 'POST',
  ':path': CHECK,
  'content-type': 'application/grpc',
  te: 'trailers',
  ...extra,
});

describe('the gRPC port after A1-FIX', () => {
  const { lines, sink } = captureLogs();
  let server: http2.Http2Server;
  let baseUrl: string;
  let handled = 0;

  beforeAll(async () => {
    const logger = createStructuredLogger({ sink });
    const readiness = createReadiness({
      query: () => {
        handled += 1;
        return Promise.resolve({});
      },
    });
    server = createGrpcServer({
      callers: 'unchecked',
      routes: healthRoutes(readiness),
      interceptors: [accessLogInterceptor(logger)],
      logger,
      receiveDeadlineMs: 300,
      maxActiveStreams: 3,
    });
    baseUrl = await listen(server);
  });

  afterAll(async () => {
    await closeHard(server);
  });

  const statusOf = (res: Awaited<ReturnType<typeof h2Request>>): string | undefined =>
    (res.trailers['grpc-status'] ?? res.headers['grpc-status']) as string | undefined;
  const messageOf = (res: Awaited<ReturnType<typeof h2Request>>): string =>
    String(res.trailers['grpc-message'] ?? res.headers['grpc-message'] ?? '');

  describe('content types', () => {
    it.each(['application/grpc', 'application/grpc+proto'])('serves %s', async (contentType) => {
      const res = await h2Request(baseUrl, grpcHeaders({ 'content-type': contentType }), checkFrame());
      expect(statusOf(res)).toBe('0');
    });

    it.each(['application/grpc+json', 'application/grpc; charset=utf-8', 'application/grpc+xml', 'application/json', 'application/connect+proto'])(
      'refuses %s with 415 before any handler runs',
      async (contentType) => {
        const before = handled;
        const res = await h2Request(baseUrl, grpcHeaders({ 'content-type': contentType }), '{"service":""}');
        expect(res.status).toBe(415);
        expect(handled).toBe(before);
      },
    );

    it('answers an unknown method with an accepted content type UNIMPLEMENTED', async () => {
      for (const contentType of ['application/grpc', 'application/grpc+proto']) {
        const res = await h2Request(baseUrl, grpcHeaders({ ':path': '/nwfl.mensa.v1.NoSuch/Get', 'content-type': contentType }), checkFrame());
        expect(statusOf(res), contentType).toBe('12');
      }
    });
  });

  describe('errors raised before any interceptor', () => {
    const early = async (headers: http2.OutgoingHttpHeaders, body: Uint8Array | string): Promise<{ status: string | undefined; message: string; line: Record<string, unknown> | undefined }> => {
      const count = lines.length;
      const res = await h2Request(baseUrl, grpcHeaders(headers), body);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: statusOf(res), message: messageOf(res), line: lines.slice(count).find((l) => l['msg'] === 'rpc') };
    };

    it('logs a size-cap refusal by request id, method and code, with a fixed message', async () => {
      const header = new Uint8Array(5);
      new DataView(header.buffer).setUint32(1, READ_MAX_BYTES + 123);
      const { status, message, line } = await early({}, header);
      expect(status).toBe('8');
      expect(message).toBe('resource exhausted');
      expect(message).not.toContain(String(READ_MAX_BYTES + 123));
      expect(line).toMatchObject({ rpc: 'grpc.health.v1.Health/Check', code: 'resource_exhausted', early: true });
      expect(String(line?.['request_id'])).toMatch(UUID);
    });

    it('never echoes a bad header value back', async () => {
      const { status, message, line } = await early({ 'grpc-timeout': CANARY }, checkFrame());
      expect(status).toBe('3');
      expect(message).toBe('invalid argument');
      expect(line).toMatchObject({ code: 'invalid_argument', early: true });
      expect(JSON.stringify(lines)).not.toContain(CANARY);
    });

    it('never echoes or logs an undecodable payload', async () => {
      const bad = grpcFrame(new Uint8Array([0x0a, 0x30, ...Buffer.from(CANARY)]));
      const { status, message, line } = await early({}, bad);
      expect(status).not.toBe('0');
      expect(message).not.toContain(CANARY);
      expect(line).toMatchObject({ early: true });
      expect(JSON.stringify(lines)).not.toContain(CANARY);
    });

    it('logs no method name the caller made up', async () => {
      const { line } = await early({ ':path': `/${CANARY}/Get` }, checkFrame());
      expect(line).toMatchObject({ rpc: 'unknown', early: true });
      expect(JSON.stringify(lines)).not.toContain(CANARY);
    });

    it('keeps a handler-raised message, and gives every normal line its request id', async () => {
      const count = lines.length;
      const client = createClient(Health, createGrpcTransport({ baseUrl }));
      await expect(client.check({ service: 'nope' })).rejects.toMatchObject({ rawMessage: 'unknown service' });
      const line = lines.slice(count).find((l) => l['msg'] === 'rpc');
      expect(line).toMatchObject({ code: 'not_found' });
      expect(line?.['early']).toBeUndefined();
      expect(String(line?.['request_id'])).toMatch(UUID);
    });
  });

  describe('bounds', () => {
    it('holds at most 128 MiB in request buffers on one connection', () => {
      expect(MAX_CONCURRENT_STREAMS * READ_MAX_BYTES).toBeLessThanOrEqual(128 * 1024 * 1024);
    });

    it(`advertises ${MAX_CONCURRENT_STREAMS} concurrent streams per connection: above the budget, so a call past it is refused, not queued`, async () => {
      expect(MAX_CONCURRENT_STREAMS).toBeGreaterThan(MAX_ACTIVE_STREAMS);
      const session = http2.connect(baseUrl);
      try {
        await new Promise<void>((resolve) => session.once('remoteSettings', () => resolve()));
        expect(session.remoteSettings.maxConcurrentStreams).toBe(MAX_CONCURRENT_STREAMS);
      } finally {
        session.destroy();
      }
    });

    it('cancels a stream whose sender does not finish within the receive deadline, and logs it', async () => {
      const count = lines.length;
      const session = http2.connect(baseUrl);
      try {
        const stream = session.request(grpcHeaders());
        const header = new Uint8Array(5);
        new DataView(header.buffer).setUint32(1, 1000);
        stream.write(header);
        stream.write(new Uint8Array(10));
        const closed = await new Promise<number>((resolve) => stream.once('close', () => resolve(stream.rstCode)));
        expect(closed).toBe(http2.constants.NGHTTP2_CANCEL);
      } finally {
        session.destroy();
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lines.slice(count).find((l) => l['msg'] === 'rpc')).toMatchObject({ code: 'deadline_exceeded', early: true });
    });

    it('refuses a stream beyond the active-stream cap with RESOURCE_EXHAUSTED, across connections', async () => {
      const sessions = [http2.connect(baseUrl), http2.connect(baseUrl)];
      const held: http2.ClientHttp2Stream[] = [];
      try {
        for (let i = 0; i < 3; i += 1) {
          const stream = (sessions[i % 2] as http2.ClientHttp2Session).request(grpcHeaders());
          stream.on('error', () => {});
          stream.write(new Uint8Array([0, 0, 0, 0, 100]));
          held.push(stream);
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        const res = await h2Request(baseUrl, grpcHeaders(), checkFrame());
        expect(statusOf(res)).toBe('8');
        expect(messageOf(res)).toBe('resource exhausted');
      } finally {
        held.forEach((stream) => stream.close());
        sessions.forEach((session) => session.destroy());
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      const res = await h2Request(baseUrl, grpcHeaders(), checkFrame());
      expect(statusOf(res)).toBe('0');
    });
  });
});

// A call whose mesh name may not call the service is refused at stream start: it holds no slot, reaches no
// handler, and is logged as an event of its own, with no name, token or path of the caller's.
describe('callers by name, at stream start', () => {
  const { lines, sink } = captureLogs();
  let server: http2.Http2Server;
  let baseUrl: string;
  let handled = 0;

  beforeAll(async () => {
    const logger = createStructuredLogger({ sink });
    server = createGrpcServer({
      callers: CALLERS,
      logger,
      interceptors: [accessLogInterceptor(logger)],
      routes: healthRoutes(createReadiness({ query: () => ((handled += 1), Promise.resolve({})) })),
      receiveDeadlineMs: 2_000,
      maxActiveStreams: 2,
    });
    baseUrl = await listen(server);
  });

  afterAll(async () => {
    await closeHard(server);
  });

  const call = async (headers: http2.OutgoingHttpHeaders): Promise<string | undefined> => {
    const res = await h2Request(baseUrl, headers, checkFrame());
    return (res.trailers['grpc-status'] ?? res.headers['grpc-status']) as string | undefined;
  };

  it('answers a health check with no name and the site\'s, and nothing else with no name', async () => {
    expect(await call(callHeaders(CHECK))).toBe('0');
    expect(await call(callHeaders(CHECK, { name: WEB }))).toBe('0');
    for (const service of ['EventService/ListVenues', 'MembershipVerifierService/ListPendingVerifications', 'NewsletterService/ListEditions', 'NoSuch/Get']) {
      expect(await call(callHeaders(`/nwfl.mensa.v1.${service}`)), service).toBe('7');
    }
  });

  it('logs each refusal once, with service, kind and reason, and never the name, the token or a made-up path', async () => {
    const before = handled;
    lines.length = 0;
    for (const name of [STRANGER, TUNNEL, CHECKER, `${WEB}, ${STRANGER}`]) expect(await call(callHeaders(CHECK, { name, token: CANARY })), name).toBe('7');
    expect(await call(callHeaders(`/${CANARY.replaceAll('-', '')}/Get`, { name: WEB, token: CANARY }))).toBe('7');
    expect(handled).toBe(before);
    expect(lines.filter((line) => line['msg'] === 'caller refused').map(({ service, kind, reason }) => [service, kind, reason])).toEqual([
      ['grpc.health.v1.Health', 'other', 'not one of the callers of this service'],
      ['grpc.health.v1.Health', 'tunnel', 'not one of the callers of this service'],
      ['grpc.health.v1.Health', 'verifier', 'not one of the callers of this service'],
      ['grpc.health.v1.Health', 'several', 'several caller names'],
      ['unknown', 'web', 'no such service'],
    ]);
    const events = JSON.stringify(lines.filter((line) => line['msg'] === 'caller refused'));
    for (const secret of ['serviceaccount', 'CANARY']) expect(events).not.toContain(secret);
  });

  it('gives a refused stream no slot, however many are held open', async () => {
    const session = http2.connect(baseUrl);
    session.on('error', () => {});
    const held = Array.from({ length: 10 }, () => {
      const stream = session.request(callHeaders(CHECK, { name: STRANGER }));
      stream.on('error', () => {});
      stream.write(new Uint8Array([0, 0, 0, 0, 10]));
      return stream;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await call(callHeaders(CHECK, { name: WEB }))).toBe('0');
    } finally {
      held.forEach((stream) => stream.close());
      session.destroy();
    }
  });
});

// The mesh proxy may carry all of the pod's traffic over a single connection: a per-connection cap at or below
// the budget would then queue a call that should be refused at once.
describe('the per-connection cap and the budget, on one connection', () => {
  let server: http2.Http2Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createGrpcServer({ callers: 'unchecked', routes: healthRoutes(createReadiness({ query: () => Promise.resolve({}) })), receiveDeadlineMs: 5_000 });
    baseUrl = await listen(server);
  });

  afterAll(async () => {
    await closeHard(server);
  });

  /** A Check on an existing session; resolves to its grpc-status, or 'queued' if it never got a stream. */
  const check = (session: http2.ClientHttp2Session, extra: http2.OutgoingHttpHeaders = {}): Promise<string> =>
    new Promise((resolve) => {
      const stream = session.request(grpcHeaders(extra));
      let status = 'queued';
      const timer = setTimeout(() => resolve(status), 1_500);
      stream.on('response', (headers) => {
        if (headers['grpc-status'] !== undefined) status = String(headers['grpc-status']);
      });
      stream.on('trailers', (trailers: http2.IncomingHttpHeaders) => {
        status = String(trailers['grpc-status']);
      });
      stream.on('error', () => {});
      stream.on('close', () => {
        clearTimeout(timer);
        resolve(status);
      });
      stream.resume();
      stream.end(checkFrame());
    });

  const holder = (session: http2.ClientHttp2Session) => {
    const held: http2.ClientHttp2Stream[] = [];
    return {
      hold: (count: number, extra: http2.OutgoingHttpHeaders = {}): void => {
        for (let i = 0; i < count; i += 1) {
          const stream = session.request(grpcHeaders(extra));
          stream.on('error', () => {});
          stream.write(new Uint8Array([0, 0, 0, 0, 10]));
          held.push(stream);
        }
      },
      /** How many held streams the server has not closed: all of them, or the budget refused one. */
      open: (): number => held.filter((stream) => !stream.closed).length,
      release: async (): Promise<void> => {
        held.forEach((stream) => stream.close());
        // Let the server see them go, so the next test starts with empty budgets.
        await new Promise((resolve) => setTimeout(resolve, 200));
      },
    };
  };

  it('refuses a call over the budget at once, on the same connection, instead of queueing it', async () => {
    const session = http2.connect(baseUrl);
    session.on('error', () => {});
    const { hold, open, release } = holder(session);
    try {
      await new Promise<void>((resolve) => session.once('remoteSettings', () => resolve()));
      hold(MAX_ACTIVE_STREAMS);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(open()).toBe(MAX_ACTIVE_STREAMS);
      expect(await check(session)).toBe('8');
    } finally {
      await release();
      session.destroy();
    }
  });
});
