// ============================================================================
// The gRPC port (50051). Cleartext HTTP/2 with prior knowledge (h2c): Linkerd
// terminates and originates mTLS on the mesh hop, so this process never holds
// a certificate.
//
// TRANSPORT RULE N2: this port serves ONLY the gRPC wire protocol, twice over:
//   1. the HTTP/2 layer below admits only `application/grpc` and
//      `application/grpc+proto` (gRPC with JSON is gRPC, but nothing here needs
//      it, so it is refused too) and answers anything else 415;
//   2. the Connect adapter behind it has Connect and gRPC-Web switched off.
// The server is a bare node:http2 server without `allowHTTP1`, so HTTP/1.1 is
// not spoken at all. test/grpc/transport-rule.test.ts proves layer 2 on its
// own; transport-hardening.test.ts proves layer 1 and the bounds below.
//
// BOUNDS, so one caller cannot pin the pod's memory or starve the others:
//   - MAX_CONCURRENT_STREAMS per connection (HTTP/2 SETTINGS), exactly the
//     two budgets below and the pictures' places together: the mesh proxy may carry all of the pod's
//     traffic over one connection, and a lower cap would bind before the
//     budgets and leave the site queued behind the edge;
//   - budgets of active streams across all connections, each refused
//     RESOURCE_EXHAUSTED when full: MAX_ACTIVE_STREAMS for the site's calls,
//     and for calls that came through the edge (l5d-client-id names an edge
//     identity, see auth/caller.ts) MAX_EDGE_STREAMS_PER_CLIENT each for the
//     agent, the verifier and the link checker. An edge stream is admitted only once its bearer
//     token is verified, at stream start: one with no valid token, or with a
//     token for another service, is refused at once and holds no slot. So
//     slow senders on the internet side can fill nothing, one edge client's
//     slow calls cannot take the other's slots, and the site keeps its whole
//     budget even on a connection the mesh proxy shares;
//   - inside the site's budget, the calls that carry a file have places of
//     their own, fewer still without a token or for a proof, and end when
//     their reader takes nothing (file-calls.ts);
//   - the calls that carry a picture count against neither budget: they have
//     places of their own (picture-calls.ts), so they never take a page's;
//   - READ_MAX_BYTES per message, checked on the envelope before buffering;
//   - RECEIVE_DEADLINE_MS for the request body: a sender that has not
//     finished by then has its stream cancelled, freeing what was buffered
//     (a picture being sent has longer, UPLOAD_MS);
//   - MAX_SESSION_MEMORY_MB for HTTP/2 session buffers.
// Worst case held in request buffers: (MAX_ACTIVE_STREAMS + MAX_EDGE_STREAMS)
// x READ_MAX_BYTES, 8 MiB (128 MiB while the limit was 4 MiB).
//
// EARLY ERRORS: a call refused before the interceptors run (a bad envelope,
// the size cap, a bad header, a receive deadline) still gets one access-log
// line (request id, method, code; never the payload), and its grpc-message is
// replaced by a fixed text per code, so the reply never echoes caller input.
// ============================================================================
import { Code, type ConnectRouter, type Interceptor, createContextValues } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import { DEFAULT_EDGE_CLIENT_IDS, MACHINE_SERVICES, type TokenVerifier, isEdgePeer, rejectAllTokens } from '../auth/caller.js';
import type { StructuredLogger } from '../platform/logger.js';
import { FILE_CALLS, FILE_IDLE_MS, FileCall, MAX_ANONYMOUS_FILE_CALLS, MAX_FILE_CALLS, MAX_PROOF_CALLS, PROOF_CALL } from './file-calls.js';
import { codeName } from './interceptors.js';
import { MAX_PICTURE_READS, MAX_UPLOADS, MAX_UPLOAD_LOOKS, PICTURE_CALL_LIMITS, type PictureCallLimits, PicturePlaces, pictureCallKind } from './picture-calls.js';
import { SERVED_SERVICES } from './routes.js';
import { REQUEST_INFO, type RequestInfo, requestId } from './request.js';

export const GRPC_PROTOCOLS = { grpc: true, grpcWeb: false, connect: false } as const;

export const ACCEPTED_CONTENT_TYPES: ReadonlySet<string> = new Set(['application/grpc', 'application/grpc+proto']);

/**
 * Largest inbound message: 256 KiB (MARKUP-DOS round 2; it was the gRPC
 * default, 4 MiB). The largest message the site sends is SaveDraft from the
 * edit form, at most EDIT_FORM_LIMIT (56 KiB) as posted, with markup capped
 * at 48 KiB (grpc/text-limit.ts); no RPC takes a bulk payload (the issue
 * loaders read stdin, and uploads, R11 and PW6, will stream). 256 KiB is
 * over four times that, so no real call meets it, and a multi-megabyte
 * message is refused on its envelope before any handler sees it.
 */
export const READ_MAX_BYTES = 256 * 1024;
export const MAX_ACTIVE_STREAMS = 24;
export const MAX_EDGE_STREAMS_PER_CLIENT = 4;
/** The agent's, the verifier's and the link checker's budgets together. */
export const MAX_EDGE_STREAMS = 3 * MAX_EDGE_STREAMS_PER_CLIENT;
export const MAX_CONCURRENT_STREAMS = MAX_ACTIVE_STREAMS + MAX_EDGE_STREAMS + MAX_PICTURE_READS + MAX_UPLOADS + MAX_UPLOAD_LOOKS;
export const RECEIVE_DEADLINE_MS = 10_000;
export const MAX_SESSION_MEMORY_MB = 16;
/** How long a refused call's request may still be on its way before its stream is closed. */
const REFUSED_REST_MS = 50;

const STATUS_UNIMPLEMENTED = String(Code.Unimplemented);
const STATUS_RESOURCE_EXHAUSTED = String(Code.ResourceExhausted);
const STATUS_UNAUTHENTICATED = String(Code.Unauthenticated);
const STATUS_PERMISSION_DENIED = String(Code.PermissionDenied);
// RFC 6750 b64token, as the caller gate reads it.
const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;
type EdgeClient = keyof typeof MACHINE_SERVICES;
type Budget = 'site' | EdgeClient;
const isEdgeClient = (client: string): client is EdgeClient => Object.hasOwn(MACHINE_SERVICES, client);

/**
 * The budget an edge stream is admitted to, decided before it takes a slot:
 * its client's, or a refusal (no valid token: UNAUTHENTICATED; a token for
 * another service, or a site user's: PERMISSION_DENIED). The caller gate
 * checks the token again on the call itself; this only decides admission.
 */
async function edgeBudget(request: http2.Http2ServerRequest, rpc: string, verifier: TokenVerifier): Promise<{ budget: Budget } | { refuse: string }> {
  const token = BEARER.exec(String(request.headers['authorization'] ?? ''))?.[1];
  if (token === undefined) return { refuse: STATUS_UNAUTHENTICATED };
  let client: string;
  try {
    client = (await verifier.verify(token)).client;
  } catch {
    return { refuse: STATUS_UNAUTHENTICATED };
  }
  // The one service each edge client may call (caller.ts MACHINE_SERVICES).
  if (isEdgeClient(client) && rpc.startsWith(`${MACHINE_SERVICES[client]}/`)) return { budget: client };
  return { refuse: STATUS_PERMISSION_DENIED };
}
// A gRPC path as Connect routes it; anything else is logged as "unknown".
const RPC_PATH = /^\/([A-Za-z0-9_.]+\/[A-Za-z0-9_]+)$/;

/** The fixed grpc-message of an early error: the code's name in words. */
export function fixedMessage(status: number): string {
  return Code[status] === undefined ? 'error' : codeName(status).replace(/_/g, ' ');
}

export interface GrpcServerOptions {
  routes: (router: ConnectRouter) => void;
  interceptors?: Interceptor[];
  /** Aborted at the drain deadline, so handlers still running can stop. */
  shutdownSignal?: AbortSignal;
  /** Where early errors are logged. Without one they are still answered with a fixed message. */
  logger?: StructuredLogger;
  receiveDeadlineMs?: number;
  maxActiveStreams?: number;
  maxEdgeStreamsPerClient?: number;
  /** The calls that carry a file: at once, at once without a token, and how long a reader may take nothing. */
  maxFileCalls?: number;
  maxAnonymousFileCalls?: number;
  /** Of the first, those that carry a proof. */
  maxProofCalls?: number;
  fileIdleMs?: number;
  /** The calls that carry a picture. */
  pictures?: Partial<PictureCallLimits>;
  /** Mesh identities of the edge (cloudflared), as the caller gate reads them. */
  edgeClientIds?: readonly string[];
  /** The caller gate's verifier: an edge stream's token is checked with it before admission. Without one, every edge stream is refused. */
  verifier?: TokenVerifier;
}

type NodeHandler = (request: http2.Http2ServerRequest, response: http2.Http2ServerResponse) => void;

/** The Connect adapter alone (layer 2): the gRPC protocol on, Connect and gRPC-Web off. */
export function createConnectHandler(options: GrpcServerOptions, values?: (request: http2.Http2ServerRequest) => ReturnType<typeof createContextValues>): NodeHandler {
  return connectNodeAdapter({
    ...GRPC_PROTOCOLS,
    routes: options.routes,
    interceptors: options.interceptors ?? [],
    readMaxBytes: READ_MAX_BYTES,
    ...(options.shutdownSignal !== undefined ? { shutdownSignal: options.shutdownSignal } : {}),
    ...(values !== undefined ? { contextValues: values as (request: unknown) => ReturnType<typeof createContextValues> } : {}),
    // An unknown method: a gRPC caller gets a trailers-only UNIMPLEMENTED, the
    // answer its client library expects; anything else gets 415, the same
    // answer a non-gRPC request to a known method gets.
    fallback: (request, response) => {
      if (ACCEPTED_CONTENT_TYPES.has(String(request.headers['content-type'] ?? '').toLowerCase())) {
        response.writeHead(200, { 'content-type': 'application/grpc', 'grpc-status': STATUS_UNIMPLEMENTED, 'grpc-message': 'unknown method' });
      } else {
        response.writeHead(415);
      }
      response.end();
    },
  });
}

/**
 * The same routes, but registering any service that is not on SERVED_SERVICES throws, so the server does not start. The
 * list is what the canary, the leak contract and the PDF gate look at; the service and the method themselves are compared, not their names.
 */
function onlyServed(routes: GrpcServerOptions['routes']): GrpcServerOptions['routes'] {
  return (router) => {
    routes(router);
    // The method must be one of that service's own, at its own address: a method can say it belongs to another service.
    const listed = ({ service, method, requestPath }: (typeof router.handlers)[number]): boolean => SERVED_SERVICES.includes(service) && service.methods.includes(method) && requestPath === `/${service.typeName}/${method.name}`;
    const other = router.handlers.find((handler) => !listed(handler));
    if (other !== undefined) throw new Error(`the server does not start: ${other.requestPath.slice(1)} is not on SERVED_SERVICES (grpc/routes.ts)`);
  };
}

export function createGrpcServer(options: GrpcServerOptions): http2.Http2Server {
  const { logger } = options;
  const receiveDeadlineMs = options.receiveDeadlineMs ?? RECEIVE_DEADLINE_MS;
  const maxActiveStreams = options.maxActiveStreams ?? MAX_ACTIVE_STREAMS;
  const maxEdgeStreamsPerClient = options.maxEdgeStreamsPerClient ?? MAX_EDGE_STREAMS_PER_CLIENT;
  const maxFileCalls = options.maxFileCalls ?? MAX_FILE_CALLS;
  const maxAnonymousFileCalls = options.maxAnonymousFileCalls ?? MAX_ANONYMOUS_FILE_CALLS;
  const maxProofCalls = options.maxProofCalls ?? MAX_PROOF_CALLS;
  const fileIdleMs = options.fileIdleMs ?? FILE_IDLE_MS;
  const edgeIds = new Set(options.edgeClientIds ?? DEFAULT_EDGE_CLIENT_IDS);
  const verifier = options.verifier ?? rejectAllTokens;
  const limit: Record<Budget, number> = { site: maxActiveStreams, agent: maxEdgeStreamsPerClient, verifier: maxEdgeStreamsPerClient, linkcheck: maxEdgeStreamsPerClient };
  const pictureLimits = { ...PICTURE_CALL_LIMITS, ...options.pictures };
  const picturePlaces = new PicturePlaces(pictureLimits);
  const infos = new WeakMap<http2.Http2ServerRequest, RequestInfo>();
  const connect = createConnectHandler({ ...options, routes: onlyServed(options.routes) }, (request) => {
    const values = createContextValues();
    values.set(REQUEST_INFO, infos.get(request));
    return values;
  });
  // Active streams per budget.
  const active: Record<Budget, number> = { site: 0, agent: 0, verifier: 0, linkcheck: 0 };
  // File calls whose place is held: all of them, those without a token, and those that carry a proof.
  const files = { all: 0, anonymous: 0, proofs: 0 };

  const handler: NodeHandler = (request, response) => {
    const info: RequestInfo = { id: requestId(request.headers), reached: false };
    infos.set(request, info);
    const rpc = RPC_PATH.exec(request.url.split('?', 1)[0] ?? '')?.[1] ?? 'unknown';
    const kind = pictureCallKind(rpc);
    let status: string | undefined;
    let timedOut = false;

    // Rewrite an early error's message; remember the code for the log line.
    const fix = (headers: unknown): void => {
      if (typeof headers !== 'object' || headers === null) return;
      const record = headers as Record<string, unknown>;
      const raw = record['grpc-status'];
      if (typeof raw !== 'string' && typeof raw !== 'number') return;
      status = String(raw);
      if (!info.reached && status !== '0') record['grpc-message'] = fixedMessage(Number(status));
    };
    const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => http2.Http2ServerResponse;
    response.writeHead = ((...args: unknown[]) => {
      fix(args.at(-1));
      return writeHead(...args);
    });
    const addTrailers = response.addTrailers.bind(response);
    response.addTrailers = (trailers) => {
      fix(trailers);
      addTrailers(trailers);
    };

    // The budget this stream counts against, once it is admitted to one.
    let counted: Budget | undefined;
    const deadline = setTimeout(() => {
      if (!request.complete) {
        timedOut = true;
        request.stream.close(http2.constants.NGHTTP2_CANCEL);
      }
    }, kind === 'upload' ? pictureLimits.uploadMs : receiveDeadlineMs);
    let rest: NodeJS.Timeout | undefined;
    request.stream.once('close', () => {
      clearTimeout(rest);
      info.file?.close();
      info.picture?.close();
      if (counted !== undefined) active[counted] -= 1;
      clearTimeout(deadline);
      if (info.reached || logger === undefined) return;
      const code = timedOut ? 'deadline_exceeded' : status !== undefined ? codeName(Number(status)) : undefined;
      logger.info({ rpc, code, http_status: response.statusCode, request_id: info.id, early: true }, 'rpc');
    });
    const refuse = (grpcStatus: string): void => {
      response.writeHead(200, { 'content-type': 'application/grpc', 'grpc-status': grpcStatus });
      response.end();
    };
    /** Refuses a call there is no place for. It counts against nothing, nothing of what it sends is kept, and its whole answer is its headers (gRPC's trailers-only form). */
    const refuseOnHeaders = (grpcStatus: string): void => {
      status = grpcStatus;
      response.setHeader('content-type', 'application/grpc');
      response.setHeader('grpc-status', grpcStatus);
      response.setHeader('grpc-message', fixedMessage(Number(grpcStatus)));
      response.end();
      // The rest of the request, on its way, is let by; one that does not come in REFUSED_REST_MS is not waited for.
      request.resume();
      rest = setTimeout(() => request.stream.close(http2.constants.NGHTTP2_NO_ERROR), REFUSED_REST_MS);
    };
    /** A place for a call that carries a file, or false when they are all held. */
    const admitFile = (): boolean => {
      const anonymous = request.headers['authorization'] === undefined ? 1 : 0;
      const proof = rpc === PROOF_CALL ? 1 : 0;
      if (files.all >= maxFileCalls || (anonymous === 1 && files.anonymous >= maxAnonymousFileCalls) || (proof === 1 && files.proofs >= maxProofCalls)) return false;
      files.all += 1;
      files.anonymous += anonymous;
      files.proofs += proof;
      info.file = new FileCall(
        fileIdleMs,
        () => {
          logger?.info({ rpc, code: codeName(Code.Canceled), request_id: info.id, reader_idle: true }, 'rpc');
          request.stream.close(http2.constants.NGHTTP2_CANCEL);
        },
        () => {
          files.all -= 1;
          files.anonymous -= anonymous;
          files.proofs -= proof;
        },
      );
      return true;
    };
    const admitPicture = (of: 'read' | 'upload'): void => {
      const anonymous = request.headers['authorization'] === undefined;
      if (of === 'upload' && anonymous) {
        refuseOnHeaders(STATUS_UNAUTHENTICATED);
        return;
      }
      info.picture = picturePlaces.admit(of, anonymous, (why) => {
        logger?.info({ rpc, code: codeName(Code.Canceled), request_id: info.id, [why]: true }, 'rpc');
        request.stream.close(http2.constants.NGHTTP2_CANCEL);
      });
      if (info.picture === undefined) refuseOnHeaders(STATUS_RESOURCE_EXHAUSTED);
      else connect(request, response);
    };
    const admit = (budget: Budget): void => {
      if (request.stream.closed || request.stream.destroyed) return;
      if (active[budget] >= limit[budget] || (FILE_CALLS.has(rpc) && !admitFile())) {
        refuseOnHeaders(STATUS_RESOURCE_EXHAUSTED);
        return;
      }
      counted = budget;
      active[budget] += 1;
      connect(request, response);
    };

    if (!ACCEPTED_CONTENT_TYPES.has(String(request.headers['content-type'] ?? '').toLowerCase())) {
      response.writeHead(415);
      response.end();
      return;
    }
    if (!isEdgePeer(request.headers['l5d-client-id'], edgeIds)) {
      if (kind === undefined) admit('site');
      else admitPicture(kind);
      return;
    }
    void edgeBudget(request, rpc, verifier).then((decision) => {
      if ('budget' in decision) admit(decision.budget);
      else if (!request.stream.closed && !request.stream.destroyed) refuse(decision.refuse);
    });
  };

  return http2.createServer({ settings: { maxConcurrentStreams: MAX_CONCURRENT_STREAMS }, maxSessionMemory: MAX_SESSION_MEMORY_MB }, handler);
}
