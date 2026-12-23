// LOGVIEWS-M3: the web's request span as it leaves the process, read off the wire by an in-process
// OTLP/gRPC receiver (the real exporter, the real site server). It carries the minted ids (the logged
// trace_id joins it), the route class, three attributes, and nothing a caller sent: no path, query,
// cookie, header, user agent or browser trace. The API's span, recorded by the API's own telemetry and
// interceptor, comes out as its child.
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { createClient } from '@connectrpc/connect';
import { TracerProvider } from '@opentelemetry/sdk-trace';
import { connectNodeAdapter, createGrpcTransport } from '@connectrpc/connect-node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startTelemetry as startApiTelemetry } from '../../../api/src/platform/telemetry';
import { traceServerInterceptor } from '../../../api/src/grpc/interceptors';
import { SearchService } from '../../src/gen/nwfl/mensa/v1/search_pb.js';
import { withSitePolicy } from '../siteServer.mjs';
import { TRACES_ENDPOINT_ENV, startTelemetry, type Telemetry } from '../telemetry.mjs';
import { traceInterceptor } from '../trace.mjs';
import { startReceiver, type Receiver } from './fixtures/otlp-receiver';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => unknown;

const AT = '@';
const SECRETS = {
  email: `jane.fakename${AT}example.com`,
  query: 'QUERYSECRET4417',
  cookie: 'COOKIESECRET8812',
  auth: 'AUTHSECRET9931',
  ua: 'UASECRET2207',
  state: 'STATESECRET5150',
  baggage: 'BAGGAGESECRET3141',
  error: 'ERRORSECRET6626',
};
const BROWSER_TRACE = 'a1'.repeat(16);
const BROWSER_SPAN = 'b2'.repeat(8);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

async function collector(mode: 'ok' | 'refuse' | 'hang' = 'ok'): Promise<Receiver> {
  const receiver = await startReceiver(mode);
  cleanups.push(() => receiver.close());
  return receiver;
}

/**
 * The site's telemetry, which sends a span 10 ms after it ended. An export past its limit is let go, and a shutdown
 * past its own lets go what is still out: so a test of what a span carries waits until it has arrived, then shuts
 * down, and only a test of a collector that does not answer sets short limits.
 */
async function webTelemetry(endpoint: string, settings = {}): Promise<Telemetry> {
  const telemetry = await startTelemetry({ env: { [TRACES_ENDPOINT_ENV]: endpoint, SERVICE_VERSION: '0.1.0' }, traceExport: { scheduledDelayMillis: 10, ...settings } });
  cleanups.push(() => telemetry.shutdown());
  return telemetry;
}

async function site(handler: Handler, telemetry: Telemetry, pages = new Map<string, string>()): Promise<string> {
  const server = http.createServer(withSitePolicy(handler, { pages, telemetry }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Every trace_id the site logged. */
function loggedTraceIds(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => (JSON.parse(String(c[0])) as { trace_id?: string }).trace_id).filter((t): t is string => t !== undefined);
}

describe('the exported web span', () => {
  it('carries the minted ids, the route class and three attributes, and nothing a caller sent', async () => {
    const receiver = await collector();
    const telemetry = await webTelemetry(receiver.url);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const base = await site((req, res) => {
      if (req.url?.startsWith('/events')) throw new TypeError(`no row for ${SECRETS.error} ${SECRETS.email}`);
      res.statusCode = 404;
      res.end('not here');
    }, telemetry);
    const hostile = {
      cookie: `nwfl_session=${SECRETS.cookie}; other=${SECRETS.email}`,
      authorization: `Bearer ${SECRETS.auth}`,
      'user-agent': `<script>alert('${SECRETS.ua} ${SECRETS.email}')</script>`,
      traceparent: `00-${BROWSER_TRACE}-${BROWSER_SPAN}-01`,
      tracestate: `vendor=${SECRETS.state}`,
      baggage: `user=${SECRETS.baggage}`,
    };
    const a = await fetch(`${base}/news/${SECRETS.email}?token=${SECRETS.query}&email=${encodeURIComponent(SECRETS.email)}`, { headers: hostile });
    expect(a.status).toBe(404);
    const b = await fetch(`${base}/events?q=${SECRETS.query}`, { method: 'POST', headers: { ...hostile, origin: base } });
    expect(b.status).toBe(500);
    const c = await fetch(`${base}/healthz`);
    expect(c.status).toBe(200);
    await receiver.waitFor(2);
    await telemetry.shutdown();

    const raw = Buffer.concat(receiver.raw);
    for (const [kind, secret] of Object.entries(SECRETS)) expect(raw.includes(secret), kind).toBe(false);
    for (const word of ['fakename', 'example', 'script', 'Bearer', 'nwfl_session', '/news', 'token', BROWSER_TRACE, Buffer.from(BROWSER_TRACE, 'hex').toString('latin1')]) expect(raw.includes(word), word).toBe(false);

    const spans = receiver.spans();
    expect(spans).toHaveLength(2);
    const ids = loggedTraceIds(log).concat(loggedTraceIds(errors));
    for (const s of spans) {
      expect(ids, 'a logged line joins the span').toContain(s.traceId);
      expect(s.traceId).not.toBe(BROWSER_TRACE);
      expect(s.parentSpanId ?? '').toBe('');
      expect(s.traceState ?? '').toBe('');
      expect(s.links).toEqual([]);
      expect(s.kind).toBe(2);
      expect(s.resource).toEqual({ 'service.name': 'nwfl-web', 'service.version': '0.1.0' });
      expect(s.scope).toEqual({ name: 'nwfl-web' });
    }
    const [news, events] = spans;
    expect(news).toMatchObject({ name: 'other', attributes: { 'http.request.method': 'GET', 'http.route': 'other', 'http.response.status_code': 404 }, events: [], status: {} });
    expect(events).toMatchObject({
      name: 'events',
      attributes: { 'http.request.method': 'POST', 'http.route': 'events', 'http.response.status_code': 500 },
      events: [{ name: 'exception', attributes: { 'exception.type': 'TypeError' } }],
      status: { code: 2 },
    });
    expect(events?.status.message ?? '').toBe('');
    expect(Object.keys(news?.attributes ?? {}).sort()).toEqual(['http.request.method', 'http.response.status_code', 'http.route']);
  });

  it('is named by route class for a prerendered page and a renamed or old URL', async () => {
    const receiver = await collector();
    const telemetry = await webTelemetry(receiver.url);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const base = await site(() => undefined, telemetry, new Map([['/about', '<p>about</p>']]));
    expect((await fetch(`${base}/about`)).status).toBe(200);
    expect((await fetch(`${base}/newsletter`, { redirect: 'manual' })).status).toBe(301);
    expect((await fetch(`${base}/nwfl.mensa.v1.NewsletterService/Nope`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/about`, { method: 'PROPFIND' })).status).toBeGreaterThanOrEqual(400);
    await receiver.waitFor(4);
    await telemetry.shutdown();
    expect(receiver.spans().map((s) => [s.name, s.attributes['http.request.method'], s.attributes['http.response.status_code']])).toEqual([
      ['about', 'GET', 200],
      ['renamed', 'GET', 301],
      ['machine', 'POST', 404],
      ['about', 'OTHER', 403],
    ]);
  });

  it('never holds a request up when the collector refuses, hangs or is not there, and counts what it lost', async () => {
    for (const mode of ['refuse', 'hang', 'down'] as const) {
      const receiver = await collector(mode === 'down' ? 'ok' : mode);
      const url = receiver.url;
      if (mode === 'down') await receiver.close();
      const telemetry = await webTelemetry(url, { maxQueueSize: 8, maxExportBatchSize: 4, exportTimeoutMillis: 300, shutdownTimeoutMillis: 200 });
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const base = await site((_req, res) => res.end('ok'), telemetry);
      const started = performance.now();
      const answers = await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/help`).then((r) => r.status)));
      expect(answers.every((s) => s === 200), mode).toBe(true);
      expect(performance.now() - started, mode).toBeLessThan(2_000);
      await telemetry.shutdown();
      const counts = telemetry.exportCounts();
      expect(counts?.exported, mode).toBe(0);
      expect((counts?.accepted ?? 0) + (counts?.dropped_queue_full ?? 0), mode).toBe(40);
      expect((counts?.dropped_export_failed ?? 0) + (counts?.dropped_at_shutdown ?? 0), mode).toBe(counts?.accepted);
    }
  });
});

describe('web and API: one trace', () => {
  it('the API span is the child of the web span, through the real traceparent on a real gRPC call', async () => {
    const receiver = await collector();
    const api = startApiTelemetry({ env: { [TRACES_ENDPOINT_ENV]: receiver.url, SERVICE_VERSION: '0.1.0' }, traceExport: { scheduledDelayMillis: 10 } });
    cleanups.push(() => api.shutdown());
    const apiServer = http2.createServer(
      connectNodeAdapter({
        routes: (router) => router.service(SearchService, { search: async () => ({}) }),
        interceptors: [traceServerInterceptor() as never],
      }),
    );
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => apiServer.close(() => resolve())));
    const client = createClient(SearchService, createGrpcTransport({ baseUrl: `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`, interceptors: [traceInterceptor] }));

    const telemetry = await webTelemetry(receiver.url);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const base = await site(async (_req, res) => {
      await client.search({});
      res.end('found');
    }, telemetry);
    const res = await fetch(`${base}/search?q=${SECRETS.query}`, { headers: { traceparent: `00-${BROWSER_TRACE}-${BROWSER_SPAN}-01` } });
    expect(res.status).toBe(200);
    await receiver.waitFor(2, 15_000);
    await telemetry.shutdown();
    await api.shutdown();

    const spans = receiver.spans();
    expect(spans).toHaveLength(2);
    const web = spans.find((s) => s.resource['service.name'] === 'nwfl-web');
    const child = spans.find((s) => s.resource['service.name'] === 'nwfl-mensa-api');
    expect(web).toMatchObject({ name: 'search', attributes: { 'http.route': 'search', 'http.response.status_code': 200 } });
    expect(web?.parentSpanId ?? '').toBe('');
    expect(web?.traceId).not.toBe(BROWSER_TRACE);
    expect(child?.name).toBe('nwfl.mensa.v1.SearchService/Search');
    expect(child?.traceId).toBe(web?.traceId);
    expect(child?.parentSpanId).toBe(web?.spanId);
    expect(Buffer.concat(receiver.raw).includes(SECRETS.query)).toBe(false);
    // A loaded box (the whole suite on two CPUs, coverage on) is slow to load both gRPC stacks.
  }, 20_000);
});

// LOGVIEWS-M3 AMEND 1 (challenger S2): the status a span carries for an answer cut short is the one the
// access line logs, never the status the handler had set: 500 for a stream destroyed by a fault, 499 for
// a reader who left first.
describe('the span status of an answer that did not finish', () => {
  it('is 500 and an error for a stream destroyed partway, and 499 for a reader who left', async () => {
    const receiver = await collector();
    const telemetry = await webTelemetry(receiver.url);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let left: () => void = () => undefined;
    const gone = new Promise<void>((resolve) => (left = resolve));
    const base = await site((req, res) => {
      res.statusCode = 200;
      res.write('<p>part of the page');
      if (req.url === '/read/x') res.destroy(new Error('the page failed partway'));
      else res.once('close', () => left());
    }, telemetry);
    await fetch(`${base}/read/x`)
      .then((r) => r.text())
      .catch(() => undefined);
    const abort = new AbortController();
    const reading = fetch(`${base}/out/x`, { signal: abort.signal }).then((r) => r.text()).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    abort.abort();
    await reading;
    await gone;
    await receiver.waitFor(2);
    await telemetry.shutdown();
    const byName = Object.fromEntries(receiver.spans().map((s) => [s.name, s]));
    expect(byName['read']).toMatchObject({ attributes: { 'http.response.status_code': 500 }, status: { code: 2 } });
    expect(byName['out']?.attributes['http.response.status_code']).toBe(499);
    expect(byName['out']?.status.code ?? 0).toBe(0);
  });
});

// LOGVIEWS-M3 AMEND 1 (challenger S1): the span is no part of the answer. A span call that throws, at the
// start, on a fault or at the end, must neither fail the request nor end the process.
describe('a span that throws', () => {
  type Proto = Record<string, (...args: unknown[]) => unknown>;
  const probe = new TracerProvider().getTracer('probe');
  const tracerProto = Object.getPrototypeOf(probe) as Proto;
  const spanProto = Object.getPrototypeOf(probe.startSpan('probe')) as Proto;

  /** Makes `proto[name]` throw on every call until restored. */
  function breakMethod(proto: Proto, name: string): void {
    const original = proto[name] as (...args: unknown[]) => unknown;
    proto[name] = () => {
      throw new TypeError('injected');
    };
    cleanups.push(() => {
      proto[name] = original;
    });
  }

  it.each([
    ['startSpan', tracerProto],
    ['end', spanProto],
    ['addEvent', spanProto],
    ['updateName', spanProto],
  ] as const)('leaves the answer and the process alone when %s throws', async (name, proto) => {
    const receiver = await collector();
    const telemetry = await webTelemetry(receiver.url);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.prependListener('uncaughtException', onUncaught);
    cleanups.push(() => void process.removeListener('uncaughtException', onUncaught));
    const base = await site((req, res) => {
      if (req.url === '/news') throw new RangeError('a fault');
      res.end('ok');
    }, telemetry);
    breakMethod(proto, name);
    const answers = [await fetch(`${base}/help`).then((r) => r.status), await fetch(`${base}/news`).then((r) => r.status), await fetch(`${base}/help`).then((r) => r.status)];
    await new Promise((r) => setTimeout(r, 50));
    expect(answers).toEqual([200, 500, 200]);
    expect(uncaught).toEqual([]);
  });
});
