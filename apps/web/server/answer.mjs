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

/** The visitor's share, and whether the page has asked for it. @typedef {{ may(bytes: number): boolean, asked: boolean }} Share */
const SHARE = Symbol.for('nwfl-mensa.answer-share');

/**
 * connection-limit.mjs: `may` says whether this answer's visitor may have so many more bytes, and counts them until
 * the connection has given them all to the reader.
 *
 * @param {Answer} answer
 * @param {(bytes: number) => boolean} may
 * @returns {Share}
 */
export function setShare(answer, may) {
  return (/** @type {any} */ (answer)[SHARE] = { may, asked: false });
}

/**
 * For a page that counts an answer's bytes against a total of its own (a PDF, src/lib/pdf-answer.ts), before it
 * reads them: whether the visitor may have them. The budget of the other large answers then leaves this one out.
 *
 * @param {Answer} answer
 * @param {number} bytes
 */
export function takeBytes(answer, bytes) {
  /** @type {Share | undefined} */
  const share = /** @type {any} */ (answer)[SHARE];
  if (!share) return true;
  share.asked = true;
  return share.may(bytes);
}
