// @ts-check
// LOGVIEWS-M3: what of a web span may leave the process. The exporter (telemetry.mjs) passes every span
// through redactSpan before it is sent, as the API's span-redaction.ts does for its own. The rule is
// the API's: NO FREE TEXT leaves. Here it is stricter still, as the web's span holds nothing but words
// from fixed lists:
//   - Name: a route class word (route-class.mjs), else `other`.
//   - Attributes: three keys, each only with a value from its own list (SPAN_ATTRIBUTES). Any other key,
//     whatever a later library or instrumentation adds, is left out and counted as dropped.
//   - Status: the code. Never a message.
//   - Events: at most one, named `exception`, with `exception.type` as an identifier. No message, no
//     stack, no other event (the collector can rename an event, never check what it says).
//   - Links: none (the collector cannot scrub a link, premise P4). Counted as dropped.
//   - Span context and parent: ids and flags only. No trace_state.
//   - Scope: the fixed name `nwfl-web`. Resource: built here (exportResource), never detected.
import { METHOD_WORDS, ROUTE_CLASSES } from './route-class.mjs';

/** @typedef {import('@opentelemetry/sdk-trace').ReadableSpan} ReadableSpan */
/** @typedef {import('@opentelemetry/sdk-trace').TimedEvent} TimedEvent */
/** @typedef {import('@opentelemetry/api').SpanContext} SpanContext */
/** @typedef {import('@opentelemetry/api').Attributes} Attributes */
/** @typedef {ReadableSpan['resource']} SpanResource */
/** @typedef {(value: unknown) => boolean} ValueRule */

export const SERVICE_NAME = 'nwfl-web';

const ROUTES = new Set(ROUTE_CLASSES);
const METHODS = new Set(METHOD_WORDS);
/** An error class or code name: `TypeError`, `ERR_HTTP2_STREAM_ERROR`. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;
/** A release or a commit id: `0.1.0`, `23c36164ad1d`, `v1.2.3-rc.1+build_7`. */
const VERSION_TEXT = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** @param {RegExp} shape @returns {ValueRule} */
const shaped = (shape) => (value) => typeof value === 'string' && shape.test(value);

/**
 * The span attributes that are exported, each with the rule its value must meet. A value that does not
 * meet it is left out with its key. Why each is safe: the method and the route are words from fixed
 * lists; the status code is a number in the HTTP range.
 *
 * @type {ReadonlyMap<string, ValueRule>}
 */
const SPAN_ATTRIBUTES = new Map([
  ['http.request.method', (value) => typeof value === 'string' && METHODS.has(value)],
  ['http.route', (value) => typeof value === 'string' && ROUTES.has(value)],
  ['http.response.status_code', (value) => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599],
]);

/** @type {ReadonlyMap<string, ValueRule>} */
const EVENT_ATTRIBUTES = new Map([['exception.type', shaped(IDENTIFIER)]]);

export const SPAN_ATTRIBUTE_KEYS = /** @type {ReadonlySet<string>} */ (new Set(SPAN_ATTRIBUTES.keys()));
export const EVENT_ATTRIBUTE_KEYS = /** @type {ReadonlySet<string>} */ (new Set(EVENT_ATTRIBUTES.keys()));

const EXCEPTION_EVENT = 'exception';
const OTHER_ROUTE = 'other';

/**
 * @param {Attributes | undefined} attributes
 * @param {ReadonlyMap<string, ValueRule>} rules
 * @returns {{ kept: Attributes, removed: number }}
 */
function allowed(attributes, rules) {
  /** @type {Attributes} */
  const kept = {};
  let removed = 0;
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (rules.get(key)?.(value) === true) kept[key] = value;
    else removed += 1;
  }
  return { kept, removed };
}

/**
 * Ids and flags only.
 *
 * @param {SpanContext} given
 * @returns {SpanContext}
 */
function idsOnly(given) {
  return {
    traceId: given.traceId,
    spanId: given.spanId,
    traceFlags: given.traceFlags,
    ...(given.isRemote !== undefined ? { isRemote: given.isRemote } : {}),
  };
}

/**
 * The resource every exported span carries: the service name, and its version when it looks like a
 * release or a commit id. Built here rather than detected, so no host name, process argument or
 * environment value is in it; it is its own merge, so nothing detected joins it.
 *
 * @param {string | undefined} serviceVersion
 * @returns {SpanResource}
 */
export function exportResource(serviceVersion) {
  /** @type {Attributes} */
  const attributes = {
    'service.name': SERVICE_NAME,
    ...(shaped(VERSION_TEXT)(serviceVersion) ? { 'service.version': serviceVersion } : {}),
  };
  /** @type {SpanResource} */
  const resource = {
    asyncAttributesPending: false,
    attributes,
    merge: () => resource,
    getRawAttributes: () => Object.entries(attributes),
  };
  return resource;
}

/**
 * A copy of the span that is safe to export. The span itself is not changed.
 *
 * @param {ReadableSpan} span
 * @param {SpanResource} resource
 * @returns {ReadableSpan}
 */
export function redactSpan(span, resource) {
  const { kept, removed } = allowed(span.attributes, SPAN_ATTRIBUTES);
  const context = idsOnly(span.spanContext());
  const exception = span.events.find((event) => event.name === EXCEPTION_EVENT);
  /** @type {TimedEvent[]} */
  const events = [];
  if (exception !== undefined) {
    const picked = allowed(exception.attributes, EVENT_ATTRIBUTES);
    events.push({ time: exception.time, name: EXCEPTION_EVENT, attributes: picked.kept, droppedAttributesCount: (exception.droppedAttributesCount ?? 0) + picked.removed });
  }
  return {
    name: ROUTES.has(span.name) ? span.name : OTHER_ROUTE,
    kind: span.kind,
    spanContext: () => context,
    ...(span.parentSpanContext !== undefined ? { parentSpanContext: idsOnly(span.parentSpanContext) } : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: { code: span.status.code },
    attributes: kept,
    links: [],
    events,
    resource,
    instrumentationScope: { name: SERVICE_NAME },
    droppedAttributesCount: span.droppedAttributesCount + removed,
    droppedEventsCount: span.droppedEventsCount + span.events.length - events.length,
    droppedLinksCount: span.droppedLinksCount + span.links.length,
  };
}
