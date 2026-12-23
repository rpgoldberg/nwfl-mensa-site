// @ts-check
// How many connections the web server holds open at once, so its memory stays bounded.
//
// Of the limit (MAX_CONNECTIONS, 96 by default), all but SPARE_CONNECTIONS may be served at the same
// time. The spare ones let the health check through, and a refusal out, while every serving place is taken:
//   - a connection past the limit closes the one that has waited longest: nothing sent yet, half a header,
//     or kept open after its answer. One that is being served is never closed for another;
//   - a request that finds every serving place taken gets a short 503 page and its connection is closed.
//     /healthz is always answered.
// Behind the mesh every caller has the proxy's address, so there is no count per address. The time limits
// below free the places instead: whoever holds them, a place whose request does not arrive is free again
// within LIMITS.requestMs + LIMITS.checkMs.
import http from 'node:http';
import { logEntry } from './log.mjs';
import { securityHeaders } from './policy.mjs';

/** Kept back from serving, for health checks and refusals. */
export const SPARE_CONNECTIONS = 16;
export const DEFAULT_MAX_CONNECTIONS = 96;
const LEAST = 32;
const MOST = 4096;

/**
 * max: the most connections open at once. headersMs: for the whole header to arrive. requestMs: for the
 * whole request, body and all (at most 64 KiB, astro.config.mjs). idleMs: no byte either way, a reader who stops
 * reading among them; longer than the longest call to the API (a file's, 60 s). checkMs: how often the first
 * two are checked. everyMs: how often the log says that the limit is still being met.
 *
 * @typedef {{ max?: number, headersMs?: number, requestMs?: number, idleMs?: number, checkMs?: number, everyMs?: number, log?: (line: string) => void }} Limits
 */
const LIMITS = { headersMs: 10_000, requestMs: 30_000, idleMs: 120_000, checkMs: 5_000, everyMs: 60_000 };

/**
 * MAX_CONNECTIONS, or 96 when unset. Anything but a whole number from 32 to 4096 refuses to start, as a
 * bad PORT does: a typo must not leave the server without its limit.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
export function maxConnections(env) {
  const raw = env['MAX_CONNECTIONS'];
  if (raw === undefined || raw === '') return DEFAULT_MAX_CONNECTIONS;
  const max = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(max >= LEAST && max <= MOST)) throw new Error(`MAX_CONNECTIONS must be a whole number from ${LEAST} to ${MOST}`);
  return max;
}

const BUSY_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>The site is very busy</title>
</head>
<body>
<h1>The site is very busy</h1>
<h2>Please wait a minute, then load this page again.</h2>
<h2>If you were sending a form, it was not sent. Please send it again.</h2>
</body>
</html>
`;
const BUSY_HEADERS = Object.freeze({
  ...securityHeaders({}),
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Length': Buffer.byteLength(BUSY_PAGE),
  'Cache-Control': 'no-store',
  'Retry-After': '30',
  Connection: 'close',
});

/**
 * The count itself: `connection` for each new socket, `admit` for each request, `dropped` for a connection
 * node closed unopened (the backstop, limitedServer).
 *
 * @param {{ max: number, everyMs?: number, log?: (line: string) => void }} limits
 */
export function connectionLimit({ max, everyMs = LIMITS.everyMs, log = (line) => console.log(line) }) {
  const serving = max - SPARE_CONNECTIONS;
  /** Sockets with a request under way, and how many. @type {Map<import('node:net').Socket, number>} */
  const active = new Map();
  /** Sockets without one, the longest waiting first. @type {Set<import('node:net').Socket>} */
  const waiting = new Set();

  let counts = { refused: 0, closed: 0, dropped: 0 };
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** Said at once, then at most every everyMs while it goes on: counts only. */
  const say = () => {
    if (counts.refused + counts.closed + counts.dropped === 0) {
      timer = undefined;
      return;
    }
    log(logEntry({ level: 'warn', msg: 'connection limit reached', limit: max, ...counts }));
    counts = { refused: 0, closed: 0, dropped: 0 };
    timer = setTimeout(say, everyMs).unref();
  };
  /** @param {keyof typeof counts} what */
  const count = (what) => {
    counts[what]++;
    if (timer === undefined) say();
  };

  return {
    /** @param {import('node:net').Socket} socket */
    connection(socket) {
      waiting.add(socket);
      socket.once('close', () => {
        waiting.delete(socket);
        active.delete(socket);
      });
      if (active.size + waiting.size <= max) return;
      // There is always one: the newcomer itself, when all the others are being answered.
      const [oldest] = waiting;
      if (!oldest) return;
      waiting.delete(oldest);
      // Answered before: a plain close would leave whatever its reader has not taken in the kernel, on this
      // pod's memory, for as long as they like. A reset lets go of it.
      if (oldest.bytesWritten > 0) oldest.resetAndDestroy();
      else oldest.destroy();
      count('closed');
    },

    /**
     * Whether to serve this request; if not, it has had its answer.
     *
     * @param {http.IncomingMessage} req
     * @param {http.ServerResponse} res
     */
    admit(req, res) {
      const { socket } = req;
      waiting.delete(socket);
      active.set(socket, (active.get(socket) ?? 0) + 1);
      res.once('close', () => {
        const left = (active.get(socket) ?? 1) - 1;
        if (left > 0) {
          active.set(socket, left);
          return;
        }
        active.delete(socket);
        if (!socket.destroyed) waiting.add(socket);
      });
      if (active.size <= serving || req.url === '/healthz') return true;
      count('refused');
      res.writeHead(503, BUSY_HEADERS);
      res.end(req.method === 'HEAD' ? undefined : BUSY_PAGE);
      return false;
    },

    dropped() {
      count('dropped');
    },
  };
}

/**
 * An HTTP server for `listener` behind the limit and the time limits.
 *
 * @param {http.RequestListener} listener
 * @param {Limits} [limits]
 * @returns {http.Server}
 */
export function limitedServer(listener, limits = {}) {
  const { max = DEFAULT_MAX_CONNECTIONS, headersMs, requestMs, idleMs, checkMs, everyMs, log } = { ...LIMITS, ...limits };
  const limit = connectionLimit({ max, everyMs, ...(log ? { log } : {}) });
  const server = http.createServer({ headersTimeout: headersMs, requestTimeout: requestMs, connectionsCheckingInterval: checkMs }, (req, res) => {
    if (limit.admit(req, res)) listener(req, res);
  });
  server.timeout = idleMs;
  // Node's own limit is the backstop, a little above ours: it closes a connection unanswered.
  server.maxConnections = max + SPARE_CONNECTIONS;
  server.on('connection', limit.connection);
  server.on('drop', limit.dropped);
  return server;
}
