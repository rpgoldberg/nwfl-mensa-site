// @ts-check
// What the web server holds at once: its memory stays bounded, and each visitor has a share.
//
// CONNECTIONS. Of the limit (MAX_CONNECTIONS), all but SPARE_CONNECTIONS may be served at the
// same time. The spare ones let the health check through, and a refusal out, while every serving place is taken:
//   - a connection past the limit closes the one that has waited longest: nothing sent yet, half a header, or
//     kept open after its answer. One that is being served is never closed for another;
//   - a request that finds every serving place taken gets a short 503 page and its connection is closed.
//     /healthz is always answered.
//
// FORMS. A request with a body holds its place until the body is there, which its sender decides. At most
// FORMS_AT_ONCE of them are served at the same time, and pages have the other places.
//
// VISITORS (in production, behind the tunnel). Each address has a share of the requests in progress, of the
// forms, of the large answers and of new requests (visitor.mjs); past it, that visitor gets a short 429 page.
// Requests that name nobody share one small share. But as long as none has named its visitor since the start,
// something is amiss on our side, as only the tunnel and our own programs reach this server: then they are held to
// the site's totals alone, and the log warns.
//
// LARGE ANSWERS (over LARGE_BYTES: the viewer's files; a PDF's page counts its bytes itself, src/lib/pdf-answer.ts).
// Up to KERNEL_BYTES of an answer wait in the kernel for its reader, in this pod's memory. So large answers
// have a budget, and an answer counts in it until its reader has taken all of it: the server says Connection: close, ends its side, and waits for the
// reader to end theirs, which comes after the last byte.
//
// CLOSING. Every connection is ended that way; one that is not finished in time is reset, which gives its memory back.
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { setBodyTime, setShare, watchPlaces } from './answer.mjs';
import { logEntry } from './log.mjs';
import { securityHeaders } from './policy.mjs';
import { UNNAMED_VISITOR, visitorOf, visitorShares } from './visitor.mjs';

/** Kept back from serving, for health checks and refusals. */
export const SPARE_CONNECTIONS = 16;
export const DEFAULT_MAX_CONNECTIONS = 256;
/** The most requests with a body served at once. */
export const FORMS_AT_ONCE = 60;
/** How long a body may take to arrive, and the longest a page can ask for one (bodyMayTake, answer.mjs). */
export const BODY_MS = 30_000;
export const LONGEST_BODY_MS = 150_000;
const LEAST = 32;
const MOST = 4096;

const MB = 1024 * 1024;
/** An answer over this is a large one. */
const LARGE_BYTES = 128 * 1024;
/** The most of one answer that waits in memory: Linux's default send buffer (tcp_wmem, 4 MiB) and node's own. */
const KERNEL_BYTES = 4 * MB + 128 * 1024;
/** What all large answers but PDFs may hold together. PDFs have ROOM (src/lib/file-room.ts), event pictures PICTURE_LIMITS (src/lib/picture-room.ts). */
export const LARGE_BUDGET = 24 * MB;

/**
 * max: the most connections open at once. headersMs: for the whole header to arrive. requestMs: for the
 * body after it (at most 64 KiB, astro.config.mjs). bodyMs: the most of that for a page that asks for more; node's own limit, for the whole request, ends it there. idleMs: no byte either way while a request is
 * answered; longer than the longest call to the API (a file's, 60 s). checkMs: how often the first two are
 * checked. largeMs: for a large answer to be taken, from its first byte,
 * or as long as a reader of `slowest` bytes a second needs for a very large one. stallMs: for its reader to take
 * nothing, besides the time a reader of `slowest` bytes a second needs for the whole of it: at its
 * end there is no sign of them. lingerMs: for the end of any other answer.
 * budget: LARGE_BUDGET. shares: count each visitor. everyMs: how often the log says that a limit is still being met.
 * unnamedMs: and that no request has named its visitor.
 *
 * @typedef {{ max?: number, headersMs?: number, requestMs?: number, bodyMs?: number, idleMs?: number, checkMs?: number, largeMs?: number, stallMs?: number, slowest?: number, lingerMs?: number, budget?: number, shares?: boolean, everyMs?: number, unnamedMs?: number, log?: (line: string) => void }} Limits
 */
const LIMITS = {
  max: DEFAULT_MAX_CONNECTIONS,
  headersMs: 10_000,
  requestMs: BODY_MS,
  bodyMs: LONGEST_BODY_MS,
  idleMs: 120_000,
  checkMs: 5_000,
  largeMs: 300_000,
  stallMs: 30_000,
  slowest: 20 * 1024,
  lingerMs: 10_000,
  budget: LARGE_BUDGET,
  shares: false,
  everyMs: 60_000,
  unnamedMs: 3_600_000,
  log: /** @param {string} line */ (line) => console.log(line),
};

/**
 * MAX_CONNECTIONS, or DEFAULT_MAX_CONNECTIONS when unset. Anything but a whole number from LEAST to MOST refuses to start, as a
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

/** A page of the site's words only: no style, script or picture, which would each be one more request. @param {string} title @param {string} wait */
function page(title, wait) {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
</head>
<body>
<h1>${title}</h1>
<h2>${wait}</h2>
<h2>If you were sending a form, it was not sent. Please send it again.</h2>
</body>
</html>
`;
  const headers = Object.freeze({
    ...securityHeaders({}),
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Retry-After': '30',
    Connection: 'close',
  });
  return { html, headers };
}
const BUSY = { status: 503, ...page('The site is very busy', 'Please wait a minute, then load this page again.') };
const YOURS = { status: 429, ...page('Too many pages were asked for at once', 'They came from your internet connection. Please wait a minute, then load this page again.') };

/** @typedef {import('node:net').Socket} Socket */

/**
 * The counts, and the server's hooks for them.
 *
 * @param {Limits} [limits]
 */
export function connectionLimit(limits = {}) {
  const { max, requestMs, largeMs, stallMs, slowest, lingerMs, budget, shares, everyMs, unnamedMs, log } = { ...LIMITS, ...limits };
  const serving = max - SPARE_CONNECTIONS;
  const visitors = shares ? visitorShares() : undefined;
  /** Sockets with a request under way or a large answer not yet taken, and how many. @type {Map<Socket, number>} */
  const active = new Map();
  /** Sockets without one, the longest waiting first. @type {Set<Socket>} */
  const waiting = new Set();
  /** Sockets the server has ended, or will after this answer. @type {WeakSet<Socket>} */
  const ending = new WeakSet();
  /** Of the budget, in use. */
  let large = 0;
  let forms = 0;

  /** visitor: past an address's share, the unnamed visitor's in `unnamed`. */
  const none = () => ({ refused: 0, visitor: 0, unnamed: 0, closed: 0, dropped: 0 });
  let counts = none();
  const turnAway = watchPlaces(() => active.size >= serving);
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  /** Said at once, then at most every everyMs while it goes on: counts only. */
  const say = () => {
    if (Object.values(counts).every((n) => n === 0)) {
      timer = undefined;
      return;
    }
    log(logEntry({ level: 'warn', msg: 'connection limit reached', limit: max, ...counts }));
    counts = none();
    timer = setTimeout(say, everyMs).unref();
  };
  /** @param {keyof typeof counts} what */
  const count = (what) => {
    counts[what]++;
    if (timer === undefined) say();
  };

  /** Whether any request has named its visitor since the start. */
  let named = false;
  let nameless = 0;
  /** @type {NodeJS.Timeout | undefined} */
  let hourly;
  /** A request without its visitor's name, before there has been any with one: said at once, then once an hour. */
  const nobodyNamed = () => {
    nameless++;
    if (hourly !== undefined) return;
    const warn = () => {
      hourly = undefined;
      if (named || nameless === 0) return;
      log(logEntry({ level: 'warn', msg: 'no request names its visitor', requests: nameless }));
      nameless = 0;
      hourly = setTimeout(warn, unnamedMs).unref();
    };
    warn();
  };

  /** End our side, and wait for the reader to end theirs; reset when they have not by then. @param {Socket} socket @param {number} ms */
  const linger = (socket, ms) => {
    ending.add(socket);
    socket.end();
    const late = setTimeout(() => socket.resetAndDestroy(), ms).unref();
    socket.once('close', () => clearTimeout(late));
  };

  /**
   * One more request on this socket, and what ends it.
   *
   * @param {Socket} socket
   */
  const begin = (socket) => {
    waiting.delete(socket);
    active.set(socket, (active.get(socket) ?? 0) + 1);
    return () => {
      const left = (active.get(socket) ?? 1) - 1;
      if (left > 0) {
        active.set(socket, left);
        return;
      }
      active.delete(socket);
      if (!socket.destroyed) waiting.add(socket);
    };
  };

  /**
   * The time a request's body has. At its end the connection goes, with Node's own 408 if nothing was answered yet.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  const timeBody = (req, res) => {
    const late = () => {
      if (req.complete) return;
      if (!res.headersSent) req.socket.write('HTTP/1.1 408 Request Timeout\r\nConnection: close\r\n\r\n');
      req.socket.destroy();
    };
    let timer = setTimeout(late, requestMs).unref();
    setBodyTime(res, (ms) => {
      clearTimeout(timer);
      if (!res.closed) timer = setTimeout(late, ms).unref();
    });
    res.once('close', () => clearTimeout(timer));
  };

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res @param {typeof BUSY} refusal */
  const refuse = (req, res, { status, html, headers }) => {
    for (const name of res.getHeaderNames()) res.removeHeader(name);
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : html);
  };

  /**
   * Hold a large answer to the budget and its visitor's share, decided when its size is known: at its header.
   * Past either, the refusal goes out in its place, and what the handler still writes goes nowhere.
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {import('./visitor.mjs').Place | undefined} place
   * @param {import('./answer.mjs').Share} share
   * @param {() => void} keep called when the answer is a large one that goes out
   */
  const watch = (req, res, place, share, keep) => {
    const { writeHead, write, end } = res;
    const { socket } = req;
    let refused = false;
    const restore = () => {
      res.writeHead = writeHead;
      res.write = write;
      res.end = end;
    };
    /** @this {http.ServerResponse} @param {[any, ...any[]]} args */
    function head(...args) {
      res.writeHead = writeHead;
      // The site policy (siteServer.mjs) has set every header by now, the handler's own among them.
      const bytes = req.method === 'HEAD' || args[0] === 304 ? 0 : Number(res.getHeader('content-length') ?? 0);
      // On a connection that ends with an earlier answer, this one is never sent: nothing of it reaches the kernel.
      if (!(bytes > LARGE_BYTES) || ending.has(socket)) {
        restore();
        return writeHead.apply(this, /** @type {any} */ (args));
      }
      // A PDF's page has counted its bytes already, against its own total and its visitor's share (takeBytes).
      const held = share.asked ? 0 : Math.min(bytes, KERNEL_BYTES);
      const whose = large + held > budget ? BUSY : place && !share.asked && !place.bytes(bytes, 'files') ? YOURS : undefined;
      if (whose) {
        restore();
        count(whose === BUSY ? 'refused' : 'visitor');
        refuse(req, res, whose);
        refused = true;
        res.write = () => true;
        res.end = () => res;
        return res;
      }
      restore();
      large += held;
      keep();
      ending.add(socket);
      const patience = stallMs + (bytes / slowest) * 1000;
      const whole = Math.max(largeMs, patience);
      // A page that counts its own bytes times its reader too.
      socket.setTimeout(share.asked ? 0 : patience);
      const late = share.asked ? undefined : setTimeout(() => socket.resetAndDestroy(), whole).unref();
      socket.once('close', () => {
        clearTimeout(late);
        large -= held;
      });
      res.setHeader('Connection', 'close');
      return writeHead.apply(this, /** @type {any} */ (args));
    }
    res.writeHead = /** @type {typeof res.writeHead} */ (/** @type {unknown} */ (head));
    // Node sends the header with the first piece of the body: here it goes first, so that a refusal can take the body's place.
    res.write = /** @type {typeof res.write} */ (
      /** @param {[any, ...any[]]} args */ (...args) => {
        res.writeHead(res.statusCode);
        return refused ? true : write.apply(res, /** @type {any} */ (args));
      }
    );
    res.end = /** @type {typeof res.end} */ (
      /** @param {any[]} args */ (...args) => {
        const [body] = args;
        const bytes = typeof body === 'string' || body instanceof Uint8Array ? Buffer.byteLength(body) : 0;
        if (!res.headersSent && bytes > LARGE_BYTES) {
          if (!res.hasHeader('content-length')) res.setHeader('Content-Length', bytes);
          res.writeHead(res.statusCode);
          if (refused) return res;
        }
        return end.apply(res, /** @type {any} */ (args));
      }
    );
  };

  return {
    /** @param {Socket} socket */
    connection(socket) {
      waiting.add(socket);
      // Node closes this way after a last answer: it would not wait for the reader (CLOSING, above).
      socket.destroySoon = () => {
        // A large answer has its own, longer time.
        if (ending.has(socket)) socket.end();
        else linger(socket, lingerMs);
      };
      socket.once('close', () => {
        waiting.delete(socket);
        active.delete(socket);
      });
      if (active.size + waiting.size <= max) return;
      // There is always one: the newcomer itself, when all the others are being answered.
      const [oldest] = waiting;
      if (!oldest) return;
      waiting.delete(oldest);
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
      // Sent after a request whose answer closes the connection: nobody waits for this one.
      if (ending.has(socket)) return false;
      const over = begin(socket);
      let taken = false;
      res.once('close', () => {
        if (!taken) over();
      });
      if (req.url === '/healthz') return true;
      const form = Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
      if (active.size > serving || (form && forms >= Math.min(FORMS_AT_ONCE, serving))) {
        count('refused');
        if (active.size > serving) turnAway();
        refuse(req, res, BUSY);
        return false;
      }
      let visitor = visitors && visitorOf(req.headers);
      if (visitor === UNNAMED_VISITOR && !named) {
        nobodyNamed();
        visitor = undefined;
      } else if (visitor !== undefined) named = true;
      const place = visitor === undefined ? undefined : visitors?.take(visitor, form);
      if (visitor !== undefined && !place) {
        count(visitor === UNNAMED_VISITOR ? 'unnamed' : 'visitor');
        refuse(req, res, YOURS);
        return false;
      }
      if (form) {
        forms++;
        res.once('close', () => forms--);
        timeBody(req, res);
      }
      if (place) res.once('close', () => taken || place.done());
      let said = false;
      const share = setShare(res, (bytes, part) => {
        if (!place || place.bytes(bytes, part)) return true;
        // One reader, however often the page asks for them.
        if (!said) count('visitor');
        said = true;
        return false;
      });
      watch(req, res, place, share, () => {
        taken = true;
        // Its place, and its visitor's, until the reader has it all.
        socket.once('close', () => place?.done());
      });
      return true;
    },

    /** Silence: in the middle of an answer, or after one. @param {Socket} socket */
    timeout(socket) {
      if (active.has(socket)) socket.resetAndDestroy();
      else if (!ending.has(socket)) linger(socket, lingerMs);
    },

    /** Node closed a connection unopened (the backstop, limitedServer). */
    dropped() {
      count('dropped');
    },
  };
}

/** How long pages are started in one go before what has arrived meanwhile is looked at. */
const TURN_MS = 20;
/** How long newcomers may keep the pages that wait from being started. */
const ARRIVALS_MS = 40;

/**
 * Starts pages in order, a little at a time, and only when nobody new is at the door. So newcomers, the health check
 * among them, are let in between pages, and the pages that wait still get their turn every ARRIVALS_MS.
 */
function inTurns() {
  /** @type {(() => void)[]} */
  const queue = [];
  let spent = 0;
  let planned = false;
  let arrival = false;
  let worked = 0;
  /** @param {() => void} work */
  const run = (work) => {
    const from = performance.now();
    work();
    worked = performance.now();
    spent += worked - from;
    plan();
  };
  const turn = () => {
    planned = false;
    spent = 0;
    const wait = arrival && performance.now() - worked < ARRIVALS_MS;
    arrival = false;
    if (wait) return plan();
    while (spent < TURN_MS) {
      const work = queue.shift();
      if (!work) return;
      run(work);
    }
  };
  const plan = () => {
    if (planned) return;
    planned = true;
    setImmediate(turn);
  };
  return {
    /** A new connection. */
    arrived() {
      arrival = true;
      plan();
    },
    /** @param {() => void} work */
    start(work) {
      if (queue.length === 0 && spent < TURN_MS && !arrival) run(work);
      else {
        queue.push(work);
        plan();
      }
    },
  };
}

/**
 * An HTTP server for `listener` behind the limits.
 *
 * @param {http.RequestListener} listener
 * @param {Limits} [limits]
 * @returns {http.Server}
 */
export function limitedServer(listener, limits = {}) {
  const { max, headersMs, bodyMs, idleMs, checkMs } = { ...LIMITS, ...limits };
  const limit = connectionLimit(limits);
  const turns = inTurns();
  const server = http.createServer({ headersTimeout: headersMs, requestTimeout: headersMs + bodyMs, connectionsCheckingInterval: checkMs }, (req, res) => {
    if (!limit.admit(req, res)) return;
    if (req.url === '/healthz') listener(req, res);
    else {
      turns.start(() => {
        // Its reader may have gone while it waited.
        if (!res.destroyed) listener(req, res);
      });
    }
  });
  server.timeout = idleMs;
  // Node's own limit is the backstop, a little above ours: it closes a connection unanswered.
  server.maxConnections = max + SPARE_CONNECTIONS;
  server.on('connection', turns.arrived);
  server.on('connection', limit.connection);
  server.on('timeout', limit.timeout);
  server.on('drop', limit.dropped);
  return server;
}
