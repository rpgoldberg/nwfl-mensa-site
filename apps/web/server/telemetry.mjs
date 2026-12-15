// @ts-check
// LOGVIEWS-M3: the web's request span, and its export. The site is the public edge: trace.mjs mints each
// request's trace (never a browser's), and the span recorded here carries EXACTLY those ids, so the
// trace_id every log line holds and the parent id of the API's span both name it.
//
// The API's approach (apps/api/src/platform/telemetry.ts), with the minimal SDK pieces: a TracerProvider
// of our own (never registered globally, so no library can record through it), no auto-instrumentation,
// no propagator, no context manager, and an AlwaysOn sampler set here (the traceparent the site sends is
// always sampled, whatever OTEL_TRACES_SAMPLER says).
//
// Export is OFF unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set: then there is no provider, no exporter
// and no network at all, and a request span costs nothing. OTEL_SDK_DISABLED=true, or
// OTEL_TRACES_EXPORTER set to anything but `otlp`, switch it off whatever the endpoint says. With an
// endpoint, spans go to an OTLP gRPC collector through a batch processor, each redacted first
// (span-redaction.mjs). Export never holds a request up and never takes the process down: ending a span
// only puts it on a bounded queue; a full queue drops the span and counts it; a collector that is
// unreachable, slow or refusing costs the spans of that batch, which are counted too. Shutdown flushes,
// up to a deadline, and the counts are logged (start.mjs).
import { ExportResultCode } from '@opentelemetry/core';
import { SpanKind, SpanStatusCode, TraceFlags } from '@opentelemetry/api';
import { AlwaysOnSampler, BatchSpanProcessor, RandomIdGenerator, TracerProvider } from '@opentelemetry/sdk-trace';
import { ROUTE_CLASSES, methodWord } from './route-class.mjs';
import { SERVICE_NAME, exportResource, redactSpan } from './span-redaction.mjs';

/** @typedef {import('@opentelemetry/sdk-trace').ReadableSpan} ReadableSpan */
/** @typedef {import('@opentelemetry/sdk-trace').SpanExporter} SpanExporter */
/** @typedef {import('@opentelemetry/sdk-trace').SpanProcessor} SpanProcessor */
/** @typedef {import('@opentelemetry/core').ExportResult} ExportResult */
/** @typedef {import('./trace.mjs').Trace} Trace */
/** @typedef {Record<string, string | undefined>} Env */

/**
 * @typedef {{ state: 'off' }
 *   | { state: 'disabled', env: string }
 *   | { state: 'on', env: string, endpoint: string }
 *   | { state: 'refused', env: string, reason: string }} TraceExport
 */

/**
 * @typedef {object} TraceExportCounts
 * @property {number} accepted sampled spans put on the queue; each ends up in exactly one count below
 * @property {number} exported
 * @property {number} dropped_queue_full ended while the queue was full; not part of `accepted`
 * @property {number} dropped_export_failed in a batch the collector did not take
 * @property {number} dropped_at_shutdown still waiting, or in flight, when the shutdown deadline passed
 */

/**
 * @typedef {object} TraceExportSettings
 * @property {number} maxQueueSize spans that may wait; one more is dropped
 * @property {number} maxExportBatchSize
 * @property {number} scheduledDelayMillis how long a span waits for its batch to fill
 * @property {number} exportTimeoutMillis the most one export call may take
 * @property {number} shutdownTimeoutMillis the most shutdown waits for the last flush
 */

/**
 * @typedef {object} RequestSpan
 * @property {(err: unknown) => void} fail records the fault: one `exception` event, its type only
 * @property {(status: number, route: string) => void} end ends the span with the status sent and the route class; once
 */

/**
 * @typedef {object} Telemetry
 * @property {TraceExport} traceExport whether spans are exported, and where to
 * @property {(trace: Trace, method: string | undefined) => RequestSpan} requestSpan the request's span, with the trace's own ids
 * @property {() => TraceExportCounts | null} exportCounts what became of the spans so far; null when nothing is exported
 * @property {() => Promise<void>} shutdown flush, for at most the deadline
 */

/** The signal's own endpoint: the only one the web reads. */
export const TRACES_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT';
/** `true` (any case) switches export off. */
export const SDK_DISABLED_ENV = 'OTEL_SDK_DISABLED';
/** Unset or `otlp`: export as the endpoint says. Anything else, `none` included: off. */
export const TRACES_EXPORTER_ENV = 'OTEL_TRACES_EXPORTER';

/** @type {TraceExportSettings} */
export const DEFAULT_TRACE_EXPORT_SETTINGS = Object.freeze({
  maxQueueSize: 2_048,
  maxExportBatchSize: 512,
  scheduledDelayMillis: 5_000,
  exportTimeoutMillis: 5_000,
  // start.mjs's drain backstop (graceMs) is ten seconds.
  shutdownTimeoutMillis: 2_000,
});

const REFUSED_NOT_HTTP = 'the endpoint must be an http or https URL';
const REFUSED_HIDDEN = 'the endpoint has characters that are not shown';
const REFUSED_EXTRAS = 'the endpoint must not carry a user, a path, a query or a fragment';
const REFUSED_EXPORTER = 'the exporter could not be built';

/** Characters that are not shown: controls and format characters (zero-width and the like). */
const NOT_SHOWN = /[\p{Cc}\p{Cf}]/u;

/**
 * A value as read: trimmed, with the format characters around it gone. null when nothing is left.
 *
 * @param {string | undefined} given
 */
function seen(given) {
  const text = (given ?? '').replace(/^[\s\p{Cf}]+|[\s\p{Cf}]+$/gu, '');
  return text === '' ? null : text;
}

/**
 * Where traces go, from the environment. Only the traces endpoint is read (the brief's one switch); a
 * value that is unset or blank counts as unset. The two standard off switches are read first.
 *
 * @param {Env} env
 * @returns {TraceExport}
 */
export function readTraceEndpoint(env) {
  if (seen(env[SDK_DISABLED_ENV])?.toLowerCase() === 'true') return { state: 'disabled', env: SDK_DISABLED_ENV };
  const exporter = seen(env[TRACES_EXPORTER_ENV]);
  if (exporter !== null && exporter.toLowerCase() !== 'otlp') return { state: 'disabled', env: TRACES_EXPORTER_ENV };
  const text = seen(env[TRACES_ENDPOINT_ENV]);
  if (text === null) return { state: 'off' };
  const name = TRACES_ENDPOINT_ENV;
  if (NOT_SHOWN.test(text)) return { state: 'refused', env: name, reason: REFUSED_HIDDEN };
  const url = URL.parse(text);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) return { state: 'refused', env: name, reason: REFUSED_NOT_HTTP };
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '' || /[?#]/.test(text)) {
    return { state: 'refused', env: name, reason: REFUSED_EXTRAS };
  }
  // gRPC has no default port of its own; a URL without one means its scheme's.
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  return { state: 'on', env: name, endpoint: `${url.protocol}//${url.hostname}:${port}` };
}

/** @type {ExportResult} */
const FAILED = { code: ExportResultCode.FAILED };

/** Failed batches in a row before the exporter is replaced: three, so 15 s at the default pace. */
const REBUILD_AFTER_FAILED_BATCHES = 3;

/**
 * Close an exporter, whatever it answers.
 *
 * @param {SpanExporter} exporter
 * @returns {Promise<void>}
 */
const close = (exporter) =>
  Promise.resolve()
    .then(() => exporter.shutdown())
    .catch(() => undefined);

/**
 * The queue's bound, the redaction and the counts, around the SDK's batch processor and the exporter,
 * as the API's RedactingExport. The processor half refuses a span when as many wait as the queue holds,
 * so the batch processor's own queue never overflows unseen; the exporter half is told of each batch.
 *
 * @implements {SpanProcessor}
 */
class RedactingExport {
  /** @type {TraceExportCounts} */
  counts = { accepted: 0, exported: 0, dropped_queue_full: 0, dropped_export_failed: 0, dropped_at_shutdown: 0 };
  waiting = 0;
  failedInARow = 0;
  closed = false;

  /**
   * @param {() => SpanExporter} build
   * @param {ReadableSpan['resource']} resource
   * @param {TraceExportSettings} settings
   */
  constructor(build, resource, settings) {
    this.build = build;
    this.resource = resource;
    this.settings = settings;
    this.inner = build();
    this.batches = new BatchSpanProcessor({
      // The inner exporter is closed in shutdown() below, deadline or not, so not from here.
      exporter: { export: (spans, done) => this.send(spans, done), shutdown: () => Promise.resolve() },
      maxQueueSize: settings.maxQueueSize,
      maxExportBatchSize: settings.maxExportBatchSize,
      scheduledDelayMillis: settings.scheduledDelayMillis,
      // The exporter's own deadline ends a slow call; this one is the batch processor's backstop.
      exportTimeoutMillis: settings.exportTimeoutMillis + 1_000,
    });
  }

  onStart() {}

  /**
   * Synchronous and constant-time: the request that ended the span waits for nothing.
   *
   * @param {ReadableSpan} span
   */
  onEnd(span) {
    if (this.closed || (span.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) return;
    if (this.waiting >= this.settings.maxQueueSize) {
      this.counts.dropped_queue_full += 1;
      return;
    }
    this.waiting += 1;
    this.counts.accepted += 1;
    this.batches.onEnd(span);
  }

  /**
   * @param {ReadableSpan[]} spans
   * @param {(result: ExportResult) => void} done
   */
  send(spans, done) {
    this.waiting -= spans.length;
    let settled = false;
    /** @param {ExportResult} result */
    const settle = (result) => {
      if (settled) return;
      settled = true;
      // After the shutdown deadline the batch is already counted as left behind.
      if (!this.closed) {
        const sent = result.code === ExportResultCode.SUCCESS;
        this.counts[sent ? 'exported' : 'dropped_export_failed'] += spans.length;
        this.failedInARow = sent ? 0 : this.failedInARow + 1;
        if (this.failedInARow >= REBUILD_AFTER_FAILED_BATCHES) this.rebuild();
      }
      done(result);
    };
    try {
      this.inner.export(
        spans.map((span) => redactSpan(span, this.resource)),
        settle,
      );
    } catch {
      settle(FAILED);
    }
  }

  /** After a few failed batches in a row the exporter is replaced by a new one (a new gRPC client); the old one is closed. */
  rebuild() {
    this.failedInARow = 0;
    /** @type {SpanExporter} */
    let next;
    try {
      next = this.build();
    } catch {
      return;
    }
    const old = this.inner;
    this.inner = next;
    void close(old);
  }

  forceFlush() {
    return this.batches.forceFlush();
  }

  /** Flush what waits, for at most the shutdown deadline; then whatever is unsent is counted and let go. */
  async shutdown() {
    if (this.closed) return;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, this.settings.shutdownTimeoutMillis);
    });
    let flushed = false;
    const flush = this.batches
      .shutdown()
      .catch(() => undefined)
      .then(() => close(this.inner))
      .then(() => {
        flushed = true;
      });
    await Promise.race([flush, deadline]);
    clearTimeout(timer);
    this.closed = true;
    this.counts.dropped_at_shutdown = this.counts.accepted - this.counts.exported - this.counts.dropped_export_failed;
    // Past the deadline a call is still out, and closing the exporter waits for it: asked for, not waited on.
    if (!flushed) void close(this.inner);
  }
}

/** @type {RequestSpan} */
const NO_SPAN = Object.freeze({ fail: () => undefined, end: () => undefined });

/** Export off: no provider, no exporter, no network. */
export const NO_TELEMETRY = /** @type {Telemetry} */ (
  Object.freeze({
    traceExport: { state: 'off' },
    requestSpan: () => NO_SPAN,
    exportCounts: () => null,
    shutdown: () => Promise.resolve(),
  })
);

/**
 * The class name of a fault: a bounded identifier or a fixed word, never free text (siteServer.mjs
 * errorName's rule).
 *
 * @param {unknown} err
 */
function faultType(err) {
  if (!(err instanceof Error)) return 'NonError';
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(err.name) ? err.name : 'Error';
}

const ROUTES = new Set(ROUTE_CLASSES);

/**
 * @param {{
 *   env?: Env,
 *   traceExport?: Partial<TraceExportSettings>,
 *   createExporter?: (endpoint: string, timeoutMillis: number) => SpanExporter,
 * }} [options]
 * @returns {Promise<Telemetry>}
 */
export async function startTelemetry(options = {}) {
  const env = options.env ?? process.env;
  /** @type {TraceExport} */
  let traceExport = readTraceEndpoint(env);
  if (traceExport.state !== 'on') return { ...NO_TELEMETRY, traceExport };
  const settings = { ...DEFAULT_TRACE_EXPORT_SETTINGS, ...options.traceExport };
  /** @type {RedactingExport} */
  let exporting;
  try {
    const { endpoint } = traceExport;
    /** @type {(endpoint: string, timeoutMillis: number) => SpanExporter} */
    let create;
    if (options.createExporter !== undefined) create = options.createExporter;
    else {
      // Loaded only when export is on, so with it off the gRPC client never loads. Once; each build is a new client.
      const { OTLPTraceExporter } = await import('@opentelemetry/exporter-trace-otlp-grpc');
      create = (url, timeoutMillis) => new OTLPTraceExporter({ url, timeoutMillis });
    }
    exporting = new RedactingExport(() => create(endpoint, settings.exportTimeoutMillis), exportResource(seen(env['SERVICE_VERSION']) ?? undefined), settings);
  } catch {
    traceExport = { state: 'refused', env: traceExport.env, reason: REFUSED_EXPORTER };
    return { ...NO_TELEMETRY, traceExport };
  }

  // The next request span's ids, taken once: the tracer asks for ids synchronously inside startSpan,
  // so the slot is filled and read in the same tick and cleared after; a span started otherwise gets random ids.
  /** @type {Trace | undefined} */
  let next;
  const random = new RandomIdGenerator();
  const provider = new TracerProvider({
    sampler: new AlwaysOnSampler(),
    idGenerator: {
      generateTraceId: () => next?.traceId ?? random.generateTraceId(),
      generateSpanId: () => next?.spanId ?? random.generateSpanId(),
    },
    spanProcessors: [exporting],
  });
  const tracer = provider.getTracer(SERVICE_NAME);

  return {
    traceExport,
    // The span is no part of the answer: a span call that throws (the SDK, or a library patching it)
    // costs that span only, never the request or the process. Each body is guarded on its own.
    requestSpan(trace, method) {
      next = trace;
      /** @type {import('@opentelemetry/api').Span} */
      let span;
      try {
        span = tracer.startSpan('other', { kind: SpanKind.SERVER, root: true, attributes: { 'http.request.method': methodWord(method) } });
      } catch {
        return NO_SPAN;
      } finally {
        next = undefined;
      }
      let failed = false;
      let ended = false;
      return {
        fail(err) {
          if (failed || ended) return;
          failed = true;
          try {
            span.addEvent('exception', { 'exception.type': faultType(err) });
          } catch {
            // The event is lost; the request goes on.
          }
        },
        end(status, route) {
          if (ended) return;
          ended = true;
          try {
            const word = ROUTES.has(route) ? route : 'other';
            span.updateName(word);
            span.setAttributes({ 'http.route': word, 'http.response.status_code': status });
            if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
            span.end();
          } catch {
            // The span is lost; the answer has already gone.
          }
        },
      };
    },
    exportCounts: () => ({ ...exporting.counts }),
    shutdown: () => provider.shutdown(),
  };
}

/**
 * One line at start saying whether traces are exported: where to, or why not. Silent when no endpoint
 * is configured and no switch is set. A refused endpoint is named by its variable and the reason, never
 * by its value.
 *
 * @param {Telemetry} telemetry
 * @param {(line: string) => void} log
 */
export function logTraceExport(telemetry, log) {
  const found = telemetry.traceExport;
  if (found.state === 'on') log(JSON.stringify({ level: 'info', msg: 'trace export on', env: found.env, endpoint: found.endpoint }));
  if (found.state === 'disabled') log(JSON.stringify({ level: 'info', msg: 'trace export off', env: found.env }));
  if (found.state === 'refused') log(JSON.stringify({ level: 'warn', msg: 'trace export refused: nothing is exported', env: found.env, reason: found.reason }));
}

/**
 * One line after shutdown with what became of the spans: a warning when any was dropped. Silent when
 * nothing is exported.
 *
 * @param {Telemetry} telemetry
 * @param {(line: string) => void} log
 */
export function logTraceExportCounts(telemetry, log) {
  const counts = telemetry.exportCounts();
  if (counts === null) return;
  const clean = counts.exported === counts.accepted && counts.dropped_queue_full === 0;
  log(JSON.stringify({ level: clean ? 'info' : 'warn', msg: clean ? 'trace export stopped' : 'trace export stopped: spans were dropped', ...counts }));
}
