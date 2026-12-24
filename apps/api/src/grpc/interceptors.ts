// ============================================================================
// Server interceptors for the gRPC port, outermost first:
//
//   fileCallInterceptor     for a call that carries a file, its place in the
//                           file calls' budget (file-calls.ts).
//   pictureCallInterceptor  (picture-calls.ts) knows when a call that carries a
//                           picture works and when it waits for its reader.
//
//   traceServerInterceptor  continues the caller's W3C `traceparent` and opens
//                           a SERVER span for the call, so every line logged
//                           while it runs carries the caller's trace id, and
//                           answers with a `traceresponse` naming that span
//                           (LG-N3), on success and on error alike.
//   accessLogInterceptor    one line per call: method, outcome, duration.
//   authInterceptor         the verified caller, and from it the audience
//                           (auth/caller.ts). Inside the access log, so a
//                           refused token is logged as unauthenticated.
//   pictureReaderInterceptor  (picture-calls.ts) one person holds a few of the
//                           places of picture reads, never all.
//
// THE ACCESS LOG NEVER READS THE REQUEST MESSAGE (R15). Officer reports,
// minutes and member-typed text all arrive as request messages; the only safe
// log of a body is no log of it. Error MESSAGES are not logged either: a
// driver error can echo the row it refused. An unexpected error is logged by
// class name and reaches the caller as INTERNAL "internal error", so neither
// the log nor the wire carries its text.
// ============================================================================
import {
  type Attributes,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  context,
  propagation,
  trace,
  type TextMapGetter,
} from '@opentelemetry/api';
import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { connectionError } from '../db/errors.js';
import { type AuthOptions, authInterceptor } from '../auth/caller.js';
import type { StructuredLogger } from '../platform/logger.js';
import { fileCallInterceptor } from './file-calls.js';
import { pictureCallInterceptor, pictureReaderInterceptor } from './picture-calls.js';
import { requestInfoOf } from './request.js';

export const TRACER_NAME = 'nwfl-mensa-api/grpc';

/** Connect's headers are WHATWG `Headers`; the propagator needs get/keys accessors. */
export const headersGetter: TextMapGetter<Headers> = {
  get: (carrier, key) => carrier.get(key) ?? undefined,
  keys: (carrier) => [...carrier.keys()],
};

/** `not_found`, `internal`: the gRPC status name in snake case. */
export function codeName(code: Code): string {
  return Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

function rpcName(req: { service: { typeName: string }; method: { name: string } }): string {
  return `${req.service.typeName}/${req.method.name}`;
}

/** The W3C `traceresponse` for a span: version, its trace id, its own id, its flags. */
export function traceresponse(span: SpanContext): string {
  return `00-${span.traceId}-${span.spanId}-${span.traceFlags.toString(16).padStart(2, '0')}`;
}

export function traceServerInterceptor(): Interceptor {
  return (next) => async (req) => {
    const parent = propagation.extract(context.active(), req.header, headersGetter);
    const attributes: Attributes = { 'rpc.system': 'grpc', 'rpc.method': rpcName(req) };
    return trace
      .getTracer(TRACER_NAME)
      .startActiveSpan(rpcName(req), { kind: SpanKind.SERVER, attributes }, parent, async (span) => {
        const answer = traceresponse(span.spanContext());
        try {
          const response = await next(req);
          response.header.set('traceresponse', answer);
          return response;
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('rpc.grpc.status_code', ConnectError.from(error).code);
          if (error instanceof ConnectError) error.metadata.set('traceresponse', answer);
          throw error;
        } finally {
          span.end();
        }
      });
  };
}

/**
 * The most of a status message a caller is sent, in characters (MARKUP-DOS round 3). A reason can
 * echo what the caller wrote (a malformed recurrence, a list of refused URLs); percent-encoded into
 * grpc-message, a long one overflowed the HTTP/2 frame and the caller got an internal error instead.
 * 1,000 characters is at most 12 KB encoded, inside the 16 KB frame.
 */
export const MESSAGE_MAX = 1_000;

/** The error with its message cut to MESSAGE_MAX characters (whole characters, never half a pair), or as it is. */
export function clipped(error: ConnectError): ConnectError {
  const characters = [...error.rawMessage];
  if (characters.length <= MESSAGE_MAX) return error;
  return new ConnectError(`${characters.slice(0, MESSAGE_MAX - 1).join('')}…`, error.code, error.metadata, undefined, error);
}

/** A stream's messages; a database connection lost on the way ends it as it ends a call with one answer. */
async function* lossesSaid<T>(messages: AsyncIterable<T>): AsyncIterable<T> {
  try {
    yield* messages;
  } catch (error) {
    throw connectionError(error)?.status ?? error;
  }
}

export function accessLogInterceptor(logger: StructuredLogger): Interceptor {
  return (next) => async (req) => {
    const started = performance.now();
    const rpc = rpcName(req);
    const info = requestInfoOf(req.contextValues);
    if (info !== undefined) info.reached = true;
    const requestId = info?.id;
    const duration = (): number => Math.round((performance.now() - started) * 10) / 10;
    try {
      const response = await next(req);
      logger.info({ rpc, code: 'ok', duration_ms: duration(), request_id: requestId }, 'rpc');
      return response.stream ? { ...response, message: lossesSaid(response.message) } : response;
    } catch (error) {
      if (error instanceof ConnectError) {
        logger.info({ rpc, code: codeName(error.code), duration_ms: duration(), request_id: requestId }, 'rpc');
        throw clipped(error);
      }
      const gone = connectionError(error);
      if (gone !== undefined) {
        logger.warn({ rpc, code: codeName(gone.status.code), error_code: gone.code, duration_ms: duration(), request_id: requestId }, 'rpc');
        throw gone.status;
      }
      const name = error instanceof Error ? error.name : typeof error;
      logger.error({ rpc, code: codeName(Code.Internal), error: name, duration_ms: duration(), request_id: requestId }, 'rpc');
      throw new ConnectError('internal error', Code.Internal);
    }
  };
}

/** The production chain, outermost first. */
export function apiInterceptors(options: { logger: StructuredLogger } & AuthOptions): Interceptor[] {
  const { logger, ...auth } = options;
  return [fileCallInterceptor(), pictureCallInterceptor(), traceServerInterceptor(), accessLogInterceptor(logger.child({ component: 'grpc' })), authInterceptor(auth), pictureReaderInterceptor()];
}
