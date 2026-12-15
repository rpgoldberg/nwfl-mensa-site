// LOGVIEWS-M3: what of a web span may leave the process. An allow-list at the exporter: the route class
// as the name, three attributes from fixed lists, the status code without a message, at most one
// `exception` event with its type, no links, no trace_state, and a resource built here. Anything a later
// library or instrumentation adds is dropped, not exported.
import { SpanKind, SpanStatusCode, TraceFlags, createTraceState } from '@opentelemetry/api';
import { TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';
import { EVENT_ATTRIBUTE_KEYS, SPAN_ATTRIBUTE_KEYS, exportResource, redactSpan } from '../span-redaction.mjs';

const AT = '@';
const EMAIL = `jane.fakename${AT}example.com`;

/** One finished span, recorded by the real SDK with whatever a hostile library could put on it. */
function recorded(build: (tracer: ReturnType<TracerProvider['getTracer']>) => void): ReadableSpan {
  const ended: ReadableSpan[] = [];
  const keep: SpanProcessor = { onStart: () => undefined, onEnd: (span) => void ended.push(span), forceFlush: () => Promise.resolve(), shutdown: () => Promise.resolve() };
  const provider = new TracerProvider({ spanProcessors: [keep] });
  build(provider.getTracer(`scope ${EMAIL}`, '1.0.0'));
  return ended[0] as ReadableSpan;
}

const hostile = () =>
  recorded((tracer) => {
    const link = { context: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: TraceFlags.SAMPLED, traceState: createTraceState(`k=${EMAIL}`) }, attributes: { who: EMAIL } };
    const span = tracer.startSpan(`/news/${EMAIL}?q=1`, { kind: SpanKind.SERVER, links: [link] });
    span.setAttributes({
      'http.request.method': 'GET',
      'http.route': 'news',
      'http.response.status_code': 503,
      'url.full': `https://site.invalid/news/${EMAIL}?token=abc`,
      'http.target': `/news?member=10234567`,
      'user_agent.original': `<script>${EMAIL}</script>`,
      'client.address': '203.0.113.9',
      'http.request.header.cookie': 'nwfl_session=secret-value',
      'http.request.header.authorization': 'Bearer secret-token',
      'enduser.id': EMAIL,
    });
    span.addEvent('exception', { 'exception.type': 'TypeError', 'exception.message': `no row for ${EMAIL}`, 'exception.stacktrace': `at ${EMAIL}` });
    span.addEvent(`retry ${EMAIL}`, { attempt: 2 });
    span.addEvent('exception', { 'exception.type': 'SecondError' });
    span.setStatus({ code: SpanStatusCode.ERROR, message: `failed for ${EMAIL}` });
    span.end();
  });

describe('redactSpan', () => {
  it('keeps exactly the allow-list and drops everything else a library could add', () => {
    const given = hostile();
    const out = redactSpan(given, exportResource('1.2.3'));
    expect(out.name).toBe('other');
    expect(out.attributes).toEqual({ 'http.request.method': 'GET', 'http.route': 'news', 'http.response.status_code': 503 });
    expect(out.droppedAttributesCount).toBe(7);
    expect(out.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(out.links).toEqual([]);
    expect(out.droppedLinksCount).toBe(1);
    expect(out.events).toEqual([{ time: given.events[0]?.time, name: 'exception', attributes: { 'exception.type': 'TypeError' }, droppedAttributesCount: 2 }]);
    expect(out.droppedEventsCount).toBe(2);
    expect(out.spanContext()).toEqual({ traceId: given.spanContext().traceId, spanId: given.spanContext().spanId, traceFlags: TraceFlags.SAMPLED });
    expect(out.instrumentationScope).toEqual({ name: 'nwfl-web' });
    expect(out.resource.attributes).toEqual({ 'service.name': 'nwfl-web', 'service.version': '1.2.3' });
    expect(out.kind).toBe(SpanKind.SERVER);
    expect(JSON.stringify({ ...out, spanContext: out.spanContext(), resource: out.resource.attributes })).not.toMatch(/fakename|example|secret|203\.0|10234567|script|token|q=1/);
  });

  it('keeps a route class word as the name, and a trace state never', () => {
    const span = recorded((tracer) => {
      tracer.startSpan('event', { attributes: { 'http.route': 'event', 'http.request.method': 'OTHER', 'http.response.status_code': 200 } }).end();
    });
    const out = redactSpan(span, exportResource('0.1.0'));
    expect(out.name).toBe('event');
    expect(out.attributes).toEqual({ 'http.route': 'event', 'http.request.method': 'OTHER', 'http.response.status_code': 200 });
    expect(out.spanContext().traceState).toBeUndefined();
  });

  it('drops an allowed key whose value is not of its own kind', () => {
    const span = recorded((tracer) => {
      tracer
        .startSpan('news', {
          attributes: { 'http.route': '/news', 'http.request.method': 'get', 'http.response.status_code': 200.5 },
        })
        .end();
    });
    const out = redactSpan(span, exportResource('0.1.0'));
    expect(out.attributes).toEqual({});
    expect(out.droppedAttributesCount).toBe(3);
    for (const status of ['200', 99, 600, -1]) {
      const s = recorded((tracer) => tracer.startSpan('news', { attributes: { 'http.response.status_code': status } }).end());
      expect(redactSpan(s, exportResource('0.1.0')).attributes, String(status)).toEqual({});
    }
  });

  it('drops an exception type that is not an identifier, and keeps the event', () => {
    const span = recorded((tracer) => {
      const s = tracer.startSpan('news');
      s.addEvent('exception', { 'exception.type': `Error for ${EMAIL}` });
      s.end();
    });
    const out = redactSpan(span, exportResource('0.1.0'));
    expect(out.events).toEqual([{ time: span.events[0]?.time, name: 'exception', attributes: {}, droppedAttributesCount: 1 }]);
  });

  it('keeps ids only of a parent, never its trace state', () => {
    const parent = { traceId: 'c'.repeat(32), spanId: 'd'.repeat(16), traceFlags: TraceFlags.SAMPLED, traceState: createTraceState('k=v'), isRemote: true };
    const base = recorded((tracer) => tracer.startSpan('news').end());
    const out = redactSpan({ ...base, spanContext: base.spanContext, parentSpanContext: parent } as ReadableSpan, exportResource('0.1.0'));
    expect(out.parentSpanContext).toEqual({ traceId: parent.traceId, spanId: parent.spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true });
  });

  it('lists exactly the keys it exports', () => {
    expect([...SPAN_ATTRIBUTE_KEYS].sort()).toEqual(['http.request.method', 'http.response.status_code', 'http.route']);
    expect([...EVENT_ATTRIBUTE_KEYS]).toEqual(['exception.type']);
  });
});

describe('exportResource', () => {
  it('names the service, and gives a version only in a version shape', () => {
    expect(exportResource('v1.2.3-rc.1+b_7').attributes).toEqual({ 'service.name': 'nwfl-web', 'service.version': 'v1.2.3-rc.1+b_7' });
    expect(exportResource('23c36164ad1d').attributes).toEqual({ 'service.name': 'nwfl-web', 'service.version': '23c36164ad1d' });
    for (const bad of [undefined, '', `1.0 ${EMAIL}`, 'x'.repeat(65), '-1']) expect(exportResource(bad).attributes, String(bad)).toEqual({ 'service.name': 'nwfl-web' });
  });

  it('is its own merge, so nothing detected joins it', () => {
    const resource = exportResource('0.1.0');
    expect(resource.merge(null)).toBe(resource);
    expect(resource.getRawAttributes()).toEqual([
      ['service.name', 'nwfl-web'],
      ['service.version', '0.1.0'],
    ]);
  });
});
