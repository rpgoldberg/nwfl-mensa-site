// R15: request logging never logs request bodies. Officer-report text arrives
// in request messages, so the access log records the method, the outcome and
// the duration, and nothing the caller sent.
import { Code, ConnectError, type UnaryRequest, type UnaryResponse, createClient, createContextValues } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type http2 from 'node:http2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConnectionLost } from '../../src/db/checkout.js';
import { UNAVAILABLE } from '../../src/db/errors.js';
import { Health } from '../../src/gen/grpc/health/v1/health_pb.js';
import { healthRoutes } from '../../src/grpc/health.js';
import { accessLogInterceptor, codeName, headersGetter, traceServerInterceptor } from '../../src/grpc/interceptors.js';
import { createGrpcServer } from '../../src/grpc/server.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { startTelemetry, type Telemetry } from '../../src/platform/telemetry.js';
import type { Readiness } from '../../src/readiness.js';
import { captureLogs, closeHard, listen } from '../helpers/servers.js';

const CANARY = 'CANARY-officer-report-7f3a9c';
const CALLER_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

describe('a database connection lost on the way through a stream', () => {
  it('ends the stream as it ends a call with one answer; any other failure is left as it is', async () => {
    const { lines, sink } = captureLogs();
    const through = accessLogInterceptor(createStructuredLogger({ sink }));
    const streamed = async (failure: Error): Promise<unknown> => {
      // eslint-disable-next-line @typescript-eslint/require-await -- a stream that fails after its first message
      const message = (async function* () {
        yield 'first';
        throw failure;
      })();
      const request = { service: { typeName: 'S' }, method: { name: 'M' }, contextValues: createContextValues() } as unknown as UnaryRequest;
      const response = (await through(() => Promise.resolve({ stream: true, message } as unknown as UnaryResponse))(request)) as unknown as { message: AsyncIterable<string> };
      const heard: string[] = [];
      try {
        for await (const one of response.message) heard.push(one);
      } catch (error) {
        expect(heard).toEqual(['first']);
        return error;
      }
      return undefined;
    };
    expect(await streamed(new ConnectionLost('57P01'))).toMatchObject({ code: Code.Unavailable, rawMessage: UNAVAILABLE });
    const other = new Error('something else');
    expect(await streamed(other)).toBe(other);
    expect(lines).toHaveLength(2);
  });
});

describe('gRPC interceptors', () => {
  let telemetry: Telemetry;
  let server: http2.Http2Server;
  let baseUrl: string;
  const { lines, sink } = captureLogs();
  let behaviour: 'ok' | 'throw' | 'throw-string' = 'ok';

  const readiness: Readiness = {
    draining: false,
    startDraining: () => {},
    check: () => {
      if (behaviour === 'throw') return Promise.reject(new Error(`pg: duplicate key (slug)=(${CANARY})`));
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
      if (behaviour === 'throw-string') return Promise.reject(CANARY);
      return Promise.resolve({ ready: true, db: 'ok', draining: false });
    },
  };

  beforeAll(async () => {
    telemetry = startTelemetry();
    const logger = createStructuredLogger({ sink });
    server = createGrpcServer({
      routes: healthRoutes(readiness),
      interceptors: [traceServerInterceptor(), accessLogInterceptor(logger)],
    });
    baseUrl = await listen(server);
  });

  afterAll(async () => {
    await closeHard(server);
    await telemetry.shutdown();
  });

  const client = () => createClient(Health, createGrpcTransport({ baseUrl }));

  it('logs the method, the code and the duration of a successful call', async () => {
    lines.length = 0;
    await client().check({ service: '' });
    const access = lines.filter((l) => l['msg'] === 'rpc');
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({ rpc: 'grpc.health.v1.Health/Check', code: 'ok' });
    expect(typeof access[0]?.['duration_ms']).toBe('number');
  });

  it('never logs the request message, even when the call fails', async () => {
    lines.length = 0;
    await expect(client().check({ service: CANARY })).rejects.toMatchObject({ code: Code.NotFound });
    expect(JSON.stringify(lines)).not.toContain(CANARY);
    expect(lines.find((l) => l['msg'] === 'rpc')).toMatchObject({ code: 'not_found' });
  });

  it('never logs the request message when the call succeeds', async () => {
    lines.length = 0;
    const stand = createGrpcServer({
      // A Health stand-in that accepts any service name, so a request carrying
      // the canary SUCCEEDS and only the success path of the access log runs.
      routes: (router) => {
        router.service(Health, { check: () => ({ status: 1 }), list: () => ({ statuses: {} }) });
      },
      interceptors: [accessLogInterceptor(createStructuredLogger({ sink }))],
    });
    const url = await listen(stand);
    try {
      await createClient(Health, createGrpcTransport({ baseUrl: url })).check({ service: CANARY });
      expect(lines.find((l) => l['msg'] === 'rpc')).toMatchObject({ code: 'ok' });
      expect(JSON.stringify(lines)).not.toContain(CANARY);
    } finally {
      await closeHard(stand);
    }
  });

  it('masks an unexpected error: INTERNAL to the caller, no error text in the log or on the wire', async () => {
    lines.length = 0;
    behaviour = 'throw';
    try {
      const error = await client().check({ service: '' }).then(
        () => undefined,
        (e: unknown) => e as { code: Code; rawMessage: string },
      );
      expect(error?.code).toBe(Code.Internal);
      expect(error?.rawMessage).toBe('internal error');
    } finally {
      behaviour = 'ok';
    }
    expect(JSON.stringify(lines)).not.toContain(CANARY);
    expect(lines.find((l) => l['msg'] === 'rpc')).toMatchObject({ level: 'error', code: 'internal', error: 'Error' });
  });

  it('masks a thrown non-Error value the same way, logging only its type', async () => {
    lines.length = 0;
    behaviour = 'throw-string';
    try {
      await expect(client().check({ service: '' })).rejects.toMatchObject({ code: Code.Internal, rawMessage: 'internal error' });
    } finally {
      behaviour = 'ok';
    }
    expect(JSON.stringify(lines)).not.toContain(CANARY);
    expect(lines.find((l) => l['msg'] === 'rpc')).toMatchObject({ code: 'internal', error: 'string' });
  });

  it('continues the caller trace, so the access line carries the caller trace id', async () => {
    lines.length = 0;
    await client().check(
      { service: '' },
      { headers: { traceparent: `00-${CALLER_TRACE}-00f067aa0ba902b7-01` } },
    );
    const access = lines.find((l) => l['msg'] === 'rpc');
    expect(access?.['traceId']).toBe(CALLER_TRACE);
    expect(String(access?.['trace'])).toMatch(new RegExp(`^trace=${CALLER_TRACE} span=[0-9a-f]{16}$`));
  });

  // LG-N3: the trace a call ran in goes back to the caller, its request id is the caller's trace id, and
  // the line names both ids in snake case too.
  it('answers with a traceresponse naming the trace and the server span the access line logged', async () => {
    lines.length = 0;
    let header: string | null = null;
    await client().check(
      { service: '' },
      { headers: { traceparent: `00-${CALLER_TRACE}-00f067aa0ba902b7-01` }, onHeader: (h) => (header = h.get('traceresponse')) },
    );
    const access = lines.find((l) => l['msg'] === 'rpc');
    expect(access).toMatchObject({ trace_id: CALLER_TRACE, traceId: CALLER_TRACE, request_id: CALLER_TRACE });
    expect(access?.['span_id']).toBe(access?.['spanId']);
    expect(header).toBe(`00-${CALLER_TRACE}-${String(access?.['span_id'])}-01`);
  });

  it('answers a failed call with its traceresponse too', async () => {
    behaviour = 'throw';
    try {
      lines.length = 0;
      const error = await client()
        .check({ service: '' }, { headers: { traceparent: `00-${CALLER_TRACE}-00f067aa0ba902b7-01` } })
        .then(() => undefined, (e: unknown) => ConnectError.from(e));
      const access = lines.find((l) => l['msg'] === 'rpc');
      expect(error?.metadata.get('traceresponse')).toBe(`00-${CALLER_TRACE}-${String(access?.['span_id'])}-01`);
    } finally {
      behaviour = 'ok';
    }
  });

  it('keeps a random request id when the caller sends no valid traceparent', async () => {
    for (const traceparent of [undefined, `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, `00-${CALLER_TRACE}-${'0'.repeat(16)}-01`, `ff-${CALLER_TRACE}-00f067aa0ba902b7-01`, `00-${CALLER_TRACE.toUpperCase()}-00f067aa0ba902b7-01`, 'garbage']) {
      lines.length = 0;
      await client().check({ service: '' }, traceparent ? { headers: { traceparent } } : {});
      const access = lines.find((l) => l['msg'] === 'rpc');
      expect(String(access?.['request_id']), traceparent).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(access?.['trace_id']).toMatch(/^[0-9a-f]{32}$/);
      expect(access?.['trace_id']).not.toBe(CALLER_TRACE);
    }
  });

  it('opens a fresh trace when the caller sends none', async () => {
    lines.length = 0;
    await client().check({ service: '' });
    const access = lines.find((l) => l['msg'] === 'rpc');
    expect(access?.['traceId']).toMatch(/^[0-9a-f]{32}$/);
    expect(access?.['traceId']).not.toBe(CALLER_TRACE);
  });
});

describe('interceptor helpers', () => {
  it('passes on an error that is not a ConnectError as it is, with nothing to answer on (only the access log makes one)', async () => {
    const thrown = new TypeError('x');
    const req = { header: new Headers(), service: { typeName: 's' }, method: { name: 'm' } };
    const call = traceServerInterceptor()(() => Promise.reject(thrown));
    await expect(call(req as never)).rejects.toBe(thrown);
    expect(Object.keys(thrown)).toEqual([]);
  });

  it('names gRPC codes in snake case', () => {
    expect(codeName(Code.NotFound)).toBe('not_found');
    expect(codeName(Code.ResourceExhausted)).toBe('resource_exhausted');
    expect(codeName(Code.Internal)).toBe('internal');
  });

  it('reads WHATWG headers for the propagator', () => {
    const headers = new Headers({ traceparent: 'x', other: 'y' });
    expect(headersGetter.get(headers, 'traceparent')).toBe('x');
    expect(headersGetter.get(headers, 'absent')).toBeUndefined();
    expect(headersGetter.keys(headers)).toEqual(['other', 'traceparent']);
  });
});
