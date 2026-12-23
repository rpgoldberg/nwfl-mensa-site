// ============================================================================
// The one rule for a person's name, typed (a sign-up, a profile)
// or taken from the sign-in token. An approver judges a person by what they
// see, so a name holds nothing that draws nothing or turns the text round, and
// has something to see (platform/seen.ts).
//
//   hidden   a control or format character (zero-width, direction marks,
//            overrides and isolates: content/controls.ts refuses only the last
//            two in a text), a line separator, a character ignored when shown
//            (a Hangul filler, a tag, a soft hyphen), a blank braille cell, a
//            private or unassigned character; and more than eight marks on one
//            letter, which cover the lines around them.
//   blank    nothing a reader sees.
//
// Real names pass: accents, hyphens, apostrophes of every kind, spaces, one
// letter, every script. Some scripts spell with characters refused elsewhere,
// so those are taken exactly there: a joiner (U+200C, U+200D) between two
// letters of an Arabic script, or after the sign that joins two consonants in
// an Indian script; and the selector of a written form after a Han character.
//
// apps/web/server/names.mjs is the same rule. test/fixtures/name-rules.json is
// the list both are held to.
// ============================================================================
import { seenText } from '../platform/seen.js';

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

/** `name` with everything taken out that no name holds; a line separator becomes a space. */
function without(name: string): string {
  return name.replace(EACH, (found, needed?: string) => needed ?? (SEPARATOR.test(found) ? ' ' : '')).replace(TOO_MANY_MARKS, '$1');
}

/** What is wrong with a name as typed, trimmed by the caller, or nothing. */
export function nameProblem(name: string): 'hidden' | 'blank' | undefined {
  if (without(name) !== name) return 'hidden';
  return seenText(name) === null ? 'blank' : undefined;
}

/** A name from the sign-in token, which its owner cannot retype here: what no name holds is taken out; empty when nothing is left to see. */
export function cleanName(given: string): string {
  const name = without(given).trim();
  return seenText(name) === null ? '' : name;
}
