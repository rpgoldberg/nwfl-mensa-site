// @ts-check
// The answer (Node's ServerResponse) of the request being served, for a page that writes at its reader's
// pace (src/lib/pdf-answer.ts): Astro hands a page the web Request alone. siteServer.mjs sets it around
// every request.
//
// The store lives on globalThis, as trace.mjs's does and for the same reason: the server bundle
// carries its own copy of this module.
import { AsyncLocalStorage } from 'node:async_hooks';

/** @typedef {import('node:http').ServerResponse} Answer */

const SHARED = Symbol.for('nwfl-mensa.answer');

/** @returns {AsyncLocalStorage<Answer>} */
function store() {
  const global = /** @type {Record<symbol, AsyncLocalStorage<Answer> | undefined>} */ (/** @type {unknown} */ (globalThis));
  return (global[SHARED] ??= new AsyncLocalStorage());
}

/**
 * @template T
 * @param {Answer} answer
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithAnswer(answer, fn) {
  return store().run(answer, fn);
}

/** @returns {Answer | undefined} the answer of the request being served, if any */
export function currentAnswer() {
  return store().getStore();
}

/** Whether the reader asked for the headers alone. For a page, which never holds the request itself. @param {Answer} answer */
export function headersOnly(answer) {
  return answer.req.method === 'HEAD';
}

/** The connection the reader asked on; known from the start, also while the answer waits its turn there. @param {Answer} answer */
export function readersConnection(answer) {
  return answer.req.socket;
}

/**
 * Runs `run` once the reader has the answer: when it has closed, and, where the connection ends with it (a large
 * answer, connection-limit.mjs), when that has closed too. Until then the connection may still hold what they have not taken.
 *
 * @param {Answer} answer
 * @param {() => void} run
 */
export function whenTaken(answer, run) {
  if (answer.destroyed || answer.closed) return run();
  answer.once('close', () => {
    const socket = answer.getHeader('connection') === 'close' ? readersConnection(answer) : undefined;
    if (!socket || socket.destroyed) run();
    else socket.once('close', run);
  });
}

const BODY_TIME = Symbol.for('nwfl-mensa.body-time');

/** connection-limit.mjs: what gives this request's body more time. @param {Answer} answer @param {(ms: number) => void} set */
export function setBodyTime(answer, set) {
  /** @type {any} */ (answer)[BODY_TIME] = set;
}

/**
 * For the one page that takes a long body (src/lib/editor/picture-upload.ts), once it knows who sends it: the body
 * may take `ms` from now on, up to the longest the server gives any.
 *
 * @param {Answer} answer
 * @param {number} ms
 */
export function bodyMayTake(answer, ms) {
  /** @type {any} */ (answer)[BODY_TIME]?.(ms);
}

/** Somebody who got no place is told to come again in a minute, and counts as waiting until then. */
export const TOLD_MS = 60_000;
const PLACES = Symbol.for('nwfl-mensa.places');

/**
 * connection-limit.mjs: `full` says whether every place of the server is taken now. The function answered is called for
 * each request that found it so.
 *
 * @param {() => boolean} full
 */
export function watchPlaces(full) {
  const places = { full, from: 0, last: -Infinity };
  /** @type {any} */ (globalThis)[PLACES] = places;
  return () => {
    const now = performance.now();
    if (now - places.last >= TOLD_MS) places.from = now;
    places.last = now;
  };
}

/** Since when (performance.now()) somebody waits whom the server had no place for, and has none yet. @returns {number | undefined} */
export function turnedAwaySince() {
  /** @type {{ full: () => boolean, from: number, last: number } | undefined} */
  const places = /** @type {any} */ (globalThis)[PLACES];
  return places?.full() && performance.now() - places.last < TOLD_MS ? places.from : undefined;
}

/** The visitor's share, and whether the page has asked for it. @typedef {{ may(bytes: number, part?: import('./visitor.mjs').Part): boolean, asked: boolean }} Share */
const SHARE = Symbol.for('nwfl-mensa.answer-share');

/**
 * connection-limit.mjs: `may` says whether this answer's visitor may have so many more bytes, and counts them until
 * the connection has given them all to the reader.
 *
 * @param {Answer} answer
 * @param {Share['may']} may
 * @returns {Share}
 */
export function setShare(answer, may) {
  return (/** @type {any} */ (answer)[SHARE] = { may, asked: false });
}

/**
 * For a page that counts an answer's bytes against a total of its own (a PDF, src/lib/pdf-answer.ts; an event
 * picture, src/lib/pictures.ts), before it reads them: whether the visitor may have them. The budget of the other large answers then leaves this one out.
 *
 * @param {Answer} answer
 * @param {number} bytes
 * @param {import('./visitor.mjs').Part} [part]
 */
export function takeBytes(answer, bytes, part) {
  /** @type {Share | undefined} */
  const share = /** @type {any} */ (answer)[SHARE];
  if (!share) return true;
  share.asked = true;
  return share.may(bytes, part);
}
