// LOGVIEWS-M3: the web's request span and its export. One SERVER span per request, with exactly the
// ids trace.mjs minted (so the logged trace_id and the API's parent id join it), named by route class.
// Export is off unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set; it never holds a request up, its queue
// is bounded, and every span it loses is counted.
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TRACE_EXPORT_SETTINGS,
  NO_TELEMETRY,
  TRACES_ENDPOINT_ENV,
  logTraceExport,
  logTraceExportCounts,
  readTraceEndpoint,
  startTelemetry,
} from '../telemetry.mjs';
import { newTrace } from '../trace.mjs';

const ENDPOINT = { [TRACES_ENDPOINT_ENV]: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' };
const FAST = { scheduledDelayMillis: 5, exportTimeoutMillis: 200, shutdownTimeoutMillis: 300 };

/** An exporter that keeps what it is given and answers as told: at once, never, or with a failure. */
class FakeExporter implements SpanExporter {
  readonly batches: ReadableSpan[][] = [];
  shutdowns = 0;
  constructor(private readonly answer: 'ok' | 'fail' | 'hang' | 'throw' = 'ok') {}
  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    if (this.answer === 'throw') throw new Error('boom');
    this.batches.push(spans);
    if (this.answer === 'ok') done({ code: ExportResultCode.SUCCESS });
    if (this.answer === 'fail') done({ code: ExportResultCode.FAILED });
  }
  shutdown(): Promise<void> {
    this.shutdowns += 1;
    return Promise.resolve();
  }
  /** Every span it was given, in order (kept after shutdown, unlike the SDK's in-memory exporter). */
  getFinishedSpans(): ReadableSpan[] {
    return this.batches.flat();
  }
}

describe('readTraceEndpoint', () => {
  const rows: [Record<string, string | undefined>, unknown][] = [
    [{}, { state: 'off' }],
    [{ [TRACES_ENDPOINT_ENV]: '' }, { state: 'off' }],
    [{ [TRACES_ENDPOINT_ENV]: '  ​ ' }, { state: 'off' }],
    // The brief's one switch: the general endpoint alone exports nothing from the web.
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4317' }, { state: 'off' }],
    [ENDPOINT, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' }],
    [{ [TRACES_ENDPOINT_ENV]: ' http://collector ' }, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://collector:80' }],
    [{ [TRACES_ENDPOINT_ENV]: 'https://collector/' }, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'https://collector:443' }],
    [{ ...ENDPOINT, OTEL_SDK_DISABLED: 'TRUE' }, { state: 'disabled', env: 'OTEL_SDK_DISABLED' }],
    [{ ...ENDPOINT, OTEL_SDK_DISABLED: 'false' }, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' }],
    [{ ...ENDPOINT, OTEL_TRACES_EXPORTER: 'none' }, { state: 'disabled', env: 'OTEL_TRACES_EXPORTER' }],
    [{ ...ENDPOINT, OTEL_TRACES_EXPORTER: ' OTLP ' }, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' }],
    [{ ...ENDPOINT, OTEL_TRACES_EXPORTER: '' }, { state: 'on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' }],
    [{ [TRACES_ENDPOINT_ENV]: 'ftp://collector' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must be an http or https URL' }],
    [{ [TRACES_ENDPOINT_ENV]: 'not a url' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must be an http or https URL' }],
    [{ [TRACES_ENDPOINT_ENV]: 'http://u:p@collector:4317' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must not carry a user, a path, a query or a fragment' }],
    [{ [TRACES_ENDPOINT_ENV]: 'http://collector:4317/v1/traces' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must not carry a user, a path, a query or a fragment' }],
    [{ [TRACES_ENDPOINT_ENV]: 'http://collector:4317?' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must not carry a user, a path, a query or a fragment' }],
    [{ [TRACES_ENDPOINT_ENV]: 'http://coll​ector:4317' }, { state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint has characters that are not shown' }],
  ];
  it.each(rows)('%j', (env, expected) => {
    expect(readTraceEndpoint(env)).toEqual(expected);
  });
});

describe('startTelemetry: export off', () => {
  it.each([{}, { ...ENDPOINT, OTEL_SDK_DISABLED: 'true' }, { [TRACES_ENDPOINT_ENV]: 'ftp://x' }])('builds no exporter, and a request span costs nothing (%j)', async (env) => {
    const createExporter = vi.fn();
    const telemetry = await startTelemetry({ env, createExporter });
    expect(createExporter).not.toHaveBeenCalled();
    const span = telemetry.requestSpan(newTrace(), 'GET');
    span.fail(new TypeError('x'));
    span.end(500, 'news');
    expect(telemetry.exportCounts()).toBeNull();
    await telemetry.shutdown();
  });

  it('NO_TELEMETRY is the same off state', async () => {
    expect(NO_TELEMETRY.traceExport).toEqual({ state: 'off' });
    NO_TELEMETRY.requestSpan(newTrace(), 'GET').end(200, 'home');
    expect(NO_TELEMETRY.exportCounts()).toBeNull();
    await NO_TELEMETRY.shutdown();
  });

  it('is refused, with no value named, when the exporter cannot be built', async () => {
    const telemetry = await startTelemetry({
      env: ENDPOINT,
      createExporter: () => {
        throw new Error('bad');
      },
    });
    expect(telemetry.traceExport).toEqual({ state: 'refused', env: TRACES_ENDPOINT_ENV, reason: 'the exporter could not be built' });
    expect(telemetry.exportCounts()).toBeNull();
  });
});

describe('startTelemetry: export on', () => {
  async function on(exporter: SpanExporter, settings: Partial<typeof DEFAULT_TRACE_EXPORT_SETTINGS> = {}) {
    const createExporter = vi.fn<(endpoint: string, timeoutMillis: number) => SpanExporter>(() => exporter);
    const telemetry = await startTelemetry({ env: { ...ENDPOINT, SERVICE_VERSION: '0.1.0' }, createExporter, traceExport: { ...FAST, ...settings } });
    return { telemetry, createExporter };
  }

  it('records one SERVER span with exactly the minted ids, named and attributed by route class', async () => {
    const exporter = new FakeExporter();
    const { telemetry, createExporter } = await on(exporter);
    expect(createExporter).toHaveBeenCalledWith('http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317', FAST.exportTimeoutMillis);
    const trace = newTrace();
    telemetry.requestSpan(trace, 'POST').end(303, 'sign-out');
    await telemetry.shutdown();
    const [span, ...rest] = exporter.getFinishedSpans();
    expect(rest).toEqual([]);
    expect(span?.spanContext()).toEqual({ traceId: trace.traceId, spanId: trace.spanId, traceFlags: 1 });
    expect(span?.parentSpanContext).toBeUndefined();
    expect(span?.kind).toBe(SpanKind.SERVER);
    expect(span?.name).toBe('sign-out');
    expect(span?.attributes).toEqual({ 'http.request.method': 'POST', 'http.route': 'sign-out', 'http.response.status_code': 303 });
    expect(span?.status).toEqual({ code: SpanStatusCode.UNSET });
    expect(span?.events).toEqual([]);
    expect(span?.resource.attributes).toEqual({ 'service.name': 'nwfl-web', 'service.version': '0.1.0' });
    expect(telemetry.exportCounts()).toEqual({ accepted: 1, exported: 1, dropped_queue_full: 0, dropped_export_failed: 0, dropped_at_shutdown: 0 });
  });

  // The web starts no span but the request span, so that no other span gets the minted ids is not
  // observable through this surface (challenger M28/M30 are equivalent today); this pins what is.
  it('gives each request span its own minted ids', async () => {
    const exporter = new FakeExporter();
    const { telemetry } = await on(exporter);
    const a = newTrace();
    const b = newTrace();
    telemetry.requestSpan(a, 'GET').end(200, 'home');
    telemetry.requestSpan(b, 'GET').end(200, 'news');
    await telemetry.shutdown();
    expect(exporter.getFinishedSpans().map((s) => [s.spanContext().traceId, s.spanContext().spanId])).toEqual([
      [a.traceId, a.spanId],
      [b.traceId, b.spanId],
    ]);
  });

  it('marks a 5xx as an error with no message, and a fault as one exception event with its type only', async () => {
    const exporter = new FakeExporter();
    const { telemetry } = await on(exporter);
    const span = telemetry.requestSpan(newTrace(), 'GET');
    const err = new RangeError('no row for jane.fakename@example.com');
    span.fail(err);
    span.fail(new TypeError('second'));
    span.end(500, 'news');
    span.end(200, 'home');
    telemetry.requestSpan(newTrace(), 'GET').end(499, 'news');
    telemetry.requestSpan(newTrace(), 'GET').end(404, 'other');
    await telemetry.shutdown();
    const [failed, left, missing] = exporter.getFinishedSpans();
    expect(failed?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(failed?.attributes['http.response.status_code']).toBe(500);
    expect(failed?.events.map((e) => [e.name, e.attributes])).toEqual([['exception', { 'exception.type': 'RangeError' }]]);
    expect(left?.status).toEqual({ code: SpanStatusCode.UNSET });
    expect(missing?.status).toEqual({ code: SpanStatusCode.UNSET });
    expect(exporter.getFinishedSpans()).toHaveLength(3);
  });

  it('names a fault that is no Error, or has a name that is no identifier, by a fixed word', async () => {
    const exporter = new FakeExporter();
    const { telemetry } = await on(exporter);
    const odd = new Error('x');
    odd.name = 'jane fakename';
    for (const err of ['a string', odd]) {
      const span = telemetry.requestSpan(newTrace(), 'GET');
      span.fail(err);
      span.end(500, 'news');
    }
    await telemetry.shutdown();
    expect(exporter.getFinishedSpans().map((s) => s.events[0]?.attributes)).toEqual([{ 'exception.type': 'NonError' }, { 'exception.type': 'Error' }]);
  });

  it('cleans a method and a route that are not of the lists before the span is even recorded', async () => {
    const exporter = new FakeExporter();
    const { telemetry } = await on(exporter);
    telemetry.requestSpan(newTrace(), 'PROPFIND').end(405, '/news/jane');
    await telemetry.shutdown();
    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe('other');
    expect(span?.attributes).toEqual({ 'http.request.method': 'OTHER', 'http.route': 'other', 'http.response.status_code': 405 });
  });

  it('never holds a request up: a full queue drops and counts, and ending a span returns at once', async () => {
    const exporter = new FakeExporter('hang');
    const { telemetry } = await on(exporter, { maxQueueSize: 2, maxExportBatchSize: 2, scheduledDelayMillis: 60_000 });
    const started = performance.now();
    for (let i = 0; i < 50; i += 1) telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
    expect(performance.now() - started).toBeLessThan(250);
    // Two went out (a full batch) and hang there; two more wait; the other 46 found the queue full.
    expect(telemetry.exportCounts()).toMatchObject({ accepted: 4, dropped_queue_full: 46 });
    await telemetry.shutdown();
  });

  it('counts a batch the collector refused, or an exporter that threw, and rebuilds the exporter after three in a row', async () => {
    const failing = new FakeExporter('fail');
    const { telemetry, createExporter } = await on(failing);
    for (let i = 0; i < 3; i += 1) {
      telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
      await vi.waitFor(() => expect(failing.batches.length).toBe(i + 1));
    }
    await vi.waitFor(() => expect(createExporter).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(failing.shutdowns).toBe(1));
    expect(telemetry.exportCounts()).toMatchObject({ accepted: 3, exported: 0, dropped_export_failed: 3 });
    await telemetry.shutdown();

    const throwing = await on(new FakeExporter('throw'));
    throwing.telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
    await throwing.telemetry.shutdown();
    expect(throwing.telemetry.exportCounts()).toMatchObject({ accepted: 1, exported: 0, dropped_export_failed: 1 });
  });

  it('keeps the old exporter when a rebuild fails', async () => {
    const failing = new FakeExporter('fail');
    let calls = 0;
    const telemetry = await startTelemetry({
      env: ENDPOINT,
      traceExport: FAST,
      createExporter: () => {
        calls += 1;
        if (calls > 1) throw new Error('no');
        return failing;
      },
    });
    for (let i = 0; i < 4; i += 1) {
      telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
      await vi.waitFor(() => expect(failing.batches.length).toBe(i + 1));
    }
    expect(calls).toBe(2);
    expect(failing.shutdowns).toBe(0);
    await telemetry.shutdown();
  });

  it('bounds shutdown when the collector hangs, and counts what was left behind', async () => {
    const { telemetry } = await on(new FakeExporter('hang'), { scheduledDelayMillis: 60_000, shutdownTimeoutMillis: 100 });
    telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
    telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
    const started = performance.now();
    await telemetry.shutdown();
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(telemetry.exportCounts()).toMatchObject({ accepted: 2, exported: 0, dropped_at_shutdown: 2 });
    // After shutdown nothing more is taken, and a second shutdown is a no-op.
    telemetry.requestSpan(newTrace(), 'GET').end(200, 'home');
    await telemetry.shutdown();
    expect(telemetry.exportCounts()).toMatchObject({ accepted: 2 });
  });

  it('uses the OTLP gRPC exporter by default, built only when export is on', async () => {
    const telemetry = await startTelemetry({ env: { [TRACES_ENDPOINT_ENV]: 'http://127.0.0.1:9' }, traceExport: FAST });
    expect(telemetry.traceExport.state).toBe('on');
    expect(telemetry.exportCounts()).toEqual({ accepted: 0, exported: 0, dropped_queue_full: 0, dropped_export_failed: 0, dropped_at_shutdown: 0 });
    await telemetry.shutdown();
  });
});

describe('logTraceExport and logTraceExportCounts', () => {
  const lines = (fn: (log: (line: string) => void) => void) => {
    const out: unknown[] = [];
    fn((line) => out.push(JSON.parse(line)));
    return out;
  };

  it('says once at start whether traces are exported, naming a refused setting and never its value', async () => {
    const on = await startTelemetry({ env: ENDPOINT, createExporter: () => new FakeExporter() });
    expect(lines((log) => logTraceExport(on, log))).toEqual([{ level: 'info', msg: 'trace export on', env: TRACES_ENDPOINT_ENV, endpoint: 'http://otel-nwfl-traces.otel-nwfl.svc.cluster.local:4317' }]);
    const disabled = await startTelemetry({ env: { ...ENDPOINT, OTEL_SDK_DISABLED: 'true' } });
    expect(lines((log) => logTraceExport(disabled, log))).toEqual([{ level: 'info', msg: 'trace export off', env: 'OTEL_SDK_DISABLED' }]);
    const refused = await startTelemetry({ env: { [TRACES_ENDPOINT_ENV]: 'http://u:secret@x' } });
    const said = lines((log) => logTraceExport(refused, log));
    expect(said).toEqual([{ level: 'warn', msg: 'trace export refused: nothing is exported', env: TRACES_ENDPOINT_ENV, reason: 'the endpoint must not carry a user, a path, a query or a fragment' }]);
    expect(JSON.stringify(said)).not.toContain('secret');
    expect(lines((log) => logTraceExport(NO_TELEMETRY, log))).toEqual([]);
  });

  it('says after shutdown what became of the spans, as a warning when any was dropped', async () => {
    expect(lines((log) => logTraceExportCounts(NO_TELEMETRY, log))).toEqual([]);
    const ok = await startTelemetry({ env: ENDPOINT, traceExport: FAST, createExporter: () => new FakeExporter() });
    ok.requestSpan(newTrace(), 'GET').end(200, 'home');
    await ok.shutdown();
    expect(lines((log) => logTraceExportCounts(ok, log))).toEqual([{ level: 'info', msg: 'trace export stopped', accepted: 1, exported: 1, dropped_queue_full: 0, dropped_export_failed: 0, dropped_at_shutdown: 0 }]);
    const full = await startTelemetry({ env: ENDPOINT, traceExport: { ...FAST, maxQueueSize: 1, maxExportBatchSize: 1, scheduledDelayMillis: 60_000, shutdownTimeoutMillis: 50 }, createExporter: () => new FakeExporter('hang') });
    for (let i = 0; i < 3; i += 1) full.requestSpan(newTrace(), 'GET').end(200, 'home');
    await full.shutdown();
    expect(lines((log) => logTraceExportCounts(full, log))).toEqual([{ level: 'warn', msg: 'trace export stopped: spans were dropped', accepted: 2, exported: 0, dropped_queue_full: 1, dropped_export_failed: 0, dropped_at_shutdown: 2 }]);
  });
});
