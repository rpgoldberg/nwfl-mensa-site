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
