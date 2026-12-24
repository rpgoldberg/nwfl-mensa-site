// @ts-check
// The server's record of each signed-in session: its tokens (W4), which never
// reach the browser. A session is valid only while its record is here, so
// sign-out ends it at once, and a restart signs everyone out: the site runs as
// one replica until W5a's shared store. One store per process: the site's
// bundle and the server wrapper load this file separately, so it lives on
// globalThis.

/** The most sign-ins one person has at a time. */
export const MAX_PER_PERSON = 10;

/** @template {object} T */
export class TokenStore {
  /** @type {Map<string, { tokens: T, until: number, person: string }>} in the order they were made */
  #entries = new Map();

  /** @param {number} cap the most records kept */
  constructor(cap = 10_000) {
    this.cap = cap;
  }

  /**
   * A new record, unless the store is full: then false, and nothing changes, for a sign-in never ends somebody
   * else's. One person has at most MAX_PER_PERSON: their own oldest goes first. Records that have run out
   * are dropped before either count.
   *
   * @param {string} sid
   * @param {T} tokens
   * @param {number} until seconds
   * @param {{ person?: string, now?: number }} [who] whose sign-in it is (the subject); its own when not said
   * @returns {boolean}
   */
  put(sid, tokens, until, { person = sid, now = 0 } = {}) {
    /** @type {string[]} */
    const theirs = [];
    for (const [id, entry] of this.#entries) {
      if (entry.until <= now) this.#entries.delete(id);
      else if (entry.person === person) theirs.push(id);
    }
    for (const id of theirs.slice(0, Math.max(0, theirs.length + 1 - MAX_PER_PERSON))) this.#entries.delete(id);
    if (this.#entries.size >= this.cap) return false;
    this.#entries.set(sid, { tokens, until, person });
    return true;
  }

  /** @param {string} sid @param {number} now @returns {T | undefined} */
  get(sid, now) {
    const entry = this.#entries.get(sid);
    if (entry && entry.until > now) return entry.tokens;
    this.#entries.delete(sid);
    return undefined;
  }

  /** Whether the session is still live. @param {string} sid @param {number} now */
  has(sid, now) {
    return this.get(sid, now) !== undefined;
  }

  /** The tokens, and the record gone with them (sign-out). @param {string} sid @param {number} now */
  take(sid, now) {
    const tokens = this.get(sid, now);
    this.#entries.delete(sid);
    return tokens;
  }

  /** A renewed session keeps its record as long. @param {string} sid @param {number} until */
  extend(sid, until) {
    const entry = this.#entries.get(sid);
    if (entry) entry.until = until;
  }
}

const SHARED = Symbol.for('nwfl-mensa.token-store');

/** @returns {TokenStore<any>} */
export function sharedTokenStore() {
  const global = /** @type {Record<symbol, TokenStore<any> | undefined>} */ (/** @type {unknown} */ (globalThis));
  return (global[SHARED] ??= new TokenStore());
}
