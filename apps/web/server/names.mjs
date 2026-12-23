// @ts-check
// The one rule for a person's name, typed in a form (src/lib/signup.ts) or taken from the sign-in
// (session.mjs). The same rule as the API's (apps/api/src/membership/names.ts, which says why each part is there),
// and held to the same list of examples (apps/api/test/fixtures/name-rules.json): nothing hidden, nothing that turns
// the text round, no pile of marks, and something to see. Real names of every script pass.

const JOINED = [
  String.raw`(?<=[\p{scx=Arab}\p{scx=Syrc}])[\u200c\u200d](?=[\p{scx=Arab}\p{scx=Syrc}])`,
  String.raw`(?<=[\u094d\u09cd\u0a4d\u0acd\u0b4d\u0bcd\u0c4d\u0ccd\u0d4d\u0dca])[\u200c\u200d]`,
  String.raw`(?<=\p{Script=Han})[\u{e0100}-\u{e01ef}]`,
].join('|');
const NOT_SEEN = String.raw`[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\ufffc\u{1d159}]`;
/** The first group is a character its script needs there; a match without it is one no name holds. */
const EACH = new RegExp(`(${JOINED})|${NOT_SEEN}`, 'gu');
const MAX_MARKS = 8;
const TOO_MANY_MARKS = new RegExp(`(\\p{M}{${MAX_MARKS}})\\p{M}+`, 'gu');
const SEPARATOR = /[\p{Zl}\p{Zp}]/u;
/** Something a reader sees: not a mark with no letter under it, nor a space. */
const VISIBLE = /[^\p{M}\p{Z}\p{C}\p{Default_Ignorable_Code_Point}\u2800\ufffc\u{1d159}]/u;

/** `name` with everything taken out that no name holds; a line separator becomes a space. @param {string} name */
const without = (name) =>
  name
    .replace(EACH, (/** @type {string} */ found, /** @type {string | undefined} */ needed) => needed ?? (SEPARATOR.test(found) ? ' ' : ''))
    .replace(TOO_MANY_MARKS, '$1');

/**
 * What is wrong with a name as typed, trimmed by the caller, or nothing.
 *
 * @param {string} name
 * @returns {'hidden' | 'blank' | undefined}
 */
export function nameProblem(name) {
  if (without(name) !== name) return 'hidden';
  return VISIBLE.test(name) ? undefined : 'blank';
}

/** A name from the sign-in, cleaned; empty when nothing is left to see. @param {string} given */
export function cleanName(given) {
  const name = without(given).trim();
  return VISIBLE.test(name) ? name : '';
}
