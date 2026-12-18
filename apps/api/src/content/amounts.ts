// ============================================================================
// COMPOSE C1-2: the Treasurer's four amounts looked for in the text of the
// issue's minutes. An aid for the Editor, never proof: they confirm it with
// one tick. A wrong "found" is the failure that matters, so a number that can
// be read two ways is not an amount at all.
//
//   minutesText   the minutes as print shows them: each block's inline text
//                 joined with nothing between (an amount may be split across
//                 bold and plain text), blocks apart on their own lines. A
//                 withheld passage and a picture are a line break. Invisible
//                 characters go, as print drops them; full-width digits read
//                 as the digits they show (NFKC, in amountsIn). A block holding a direction
//                 embedding, override or isolate is left out: on screen its
//                 order is not its order in the text.
//   amountsIn     every amount in a text, in signed cents. An amount is
//                 1234.50, 1,234.50 or $1,234.50 (two decimals), or whole
//                 dollars with the sign: $1,234. A minus (- or U+2212) right
//                 before it or brackets right around it make it negative.
//
// THE RULE: any doubt is "not found", never "found". The edges of a number
// are ALLOW-lists, so a character nobody listed can never make a "found":
//   - right before the number or its sign ($ ( - U+2212): the start, a space,
//     or : ; , " “ ” ‘ ’ ! ? (not after a digit). Across spaces: the start,
//     that punctuation, . or ), a Latin letter, or a digit after a sign (no
//     sign: 1 234.50 is one number). "$ 30.00" alone may stand apart;
//   - right after it (and its closing bracket, when it opened one): the end,
//     a space, or . , : ; " ” ’ ! ? (not before a digit). Across spaces: the
//     end, that punctuation, ) $ (, a Latin letter, a digit (not after whole
//     dollars), or a minus that starts the next amount;
//   - the word before or after it (any case): minus, less, negative, credit,
//     debit, CR, DR or a currency code but USD; cents without $ next to am or
//     pm, or after "section" or "sec.";
//   - only ASCII digits and their full-width forms are digits. A superscript,
//     circled or fraction digit, a combining mark next to a digit, a letter,
//     symbol or punctuation not listed: doubtful. "10.30" alone counts.
// ============================================================================
import type { Block, Inline, Tree } from './tree.js';

/** The direction embeddings, overrides and isolates, and the two marks. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** What print drops: the invisible characters, and the controls but tab and newline. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}|(?![\t\n])\p{Cc}/gu;
/** A candidate: an ASCII digit, then ASCII digits, commas and points. */
const CANDIDATE = /[0-9][0-9,.]*/g;
/** Grouped by threes with no leading zero, or plain; then two decimals or none. */
const SHAPE = /^(?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.(\d{2}))?$/;
const DIGIT = /\p{N}/u;
/** Every space but the plain one (NBSP, thin, figure...): read as a grouping mark, which is on no allow-list. */
const OTHER_SPACE = /(?! )\p{Zs}/gu;
/** The full-width forms of ASCII: the only characters folded (U+FF01 to U+FF5E). */
const FULL_WIDTH = /[\uff01-\uff5e]/gu;
/** A character outside the first plane: one code unit with its class, so a neighbour is one index away. */
const ASTRAL = /[\u{10000}-\u{10ffff}]/gu;
/** Combining marks after a letter go (the letter stays joined); any other mark reads as a foreign digit. */
const MARK_AFTER_LETTER = /(?<=\p{L})\p{M}+/gu;
const MARK = /\p{M}+/gu;
const FOREIGN_DIGIT = '\u0660';
/** A letter outside the first plane: one no allow-list holds. */
const FOREIGN_LETTER = '\u0416';
const MINUS = new Set(['-', '\u2212']);
const PREFIX = new Set(['$', '(', '-', '\u2212']);
const SPACE = /\s/u;
/** The allow-lists: right before the number or its sign, and right after it. */
const BEFORE = new Set([':', ';', ',', '"', '\u201c', '\u201d', '\u2018', '\u2019', '!', '?']);
const AFTER = new Set(['.', ',', ':', ';', '"', '\u201d', '\u2019', '!', '?']);
/** Across spaces, besides those: before it, the end of a sentence or an aside; after it, an aside or the next amount. */
const FAR_BEFORE = new Set([...BEFORE, '.', ')']);
const FAR_AFTER = new Set([...AFTER, ')', '$', '(']);
const ASCII_DIGIT = /^[0-9]$/;
const LATIN = /\p{Script=Latin}/u;
const LETTER = /\p{L}/u;
const MODIFIER = /\p{Lm}/u;
/** Words that make the number's sign or currency doubtful (a currency code is any but USD). */
const DOUBT_WORDS = new Set(['minus', 'less', 'negative', 'credit', 'debit', 'cr', 'dr']);
const CODES = new Set(Intl.supportedValuesOf('currency').map((code) => code.toLowerCase()).filter((code) => code !== 'usd'));
const CLOCK = /^[ap]\.?m(?![\p{L}\p{N}_])/iu;
const SECTION = /(?:^|[^\p{L}\p{N}_])(?:section|sec\.)\s*$/iu;

const inlineText = (nodes: readonly Inline[]): string =>
  nodes.map((node) => (node.type === 'text' ? node.text : node.type === 'redacted' ? '\n' : inlineText(node.children))).join('');

function blockLines(blocks: readonly Block[], lines: string[]): void {
  for (const block of blocks) {
    if (block.type === 'paragraph' || block.type === 'heading') lines.push(inlineText(block.children));
    else if (block.type === 'list') for (const item of block.items) blockLines(item, lines);
    else if (block.type === 'quote' || block.type === 'members') blockLines(block.children, lines);
    else lines.push('');
  }
}

/** The minutes' text as print shows it, one line per block, every piece after the last. */
export function minutesText(trees: readonly Tree[]): string {
  const lines: string[] = [];
  for (const tree of trees) blockLines(tree.blocks, lines);
  return lines
    .map((line) => (DIRECTION.test(line) ? '' : line.replace(INVISIBLE, '')))
    .join('\n');
}

const at = (text: string, index: number): string => (index >= 0 && index < text.length ? (text[index] as string) : '');
const isDigit = (c: string): boolean => c !== '' && DIGIT.test(c);
const isSpace = (c: string): boolean => c !== '' && SPACE.test(c);
/** A letter a word of the minutes is made of: Latin, not a modifier letter. */
const isLatin = (c: string): boolean => c !== '' && LATIN.test(c) && LETTER.test(c) && !MODIFIER.test(c);
const doubtful = (word: string): boolean => DOUBT_WORDS.has(word) || CODES.has(word);

/** The word ending just before `index`, over spaces and the punctuation allowed before an amount, lower case. */
function wordBefore(text: string, index: number): string {
  let end = index;
  while (isSpace(at(text, end - 1)) || BEFORE.has(at(text, end - 1))) end -= 1;
  let begin = end;
  while (LETTER.test(at(text, begin - 1))) begin -= 1;
  return text.slice(begin, end).toLowerCase();
}

/** The word starting at `index`, over spaces and the punctuation allowed after an amount, lower case. */
function wordAfter(text: string, index: number): string {
  let begin = index;
  while (isSpace(at(text, begin)) || AFTER.has(at(text, begin))) begin += 1;
  let end = begin;
  while (LETTER.test(at(text, end))) end += 1;
  return text.slice(begin, end).toLowerCase();
}

/** The amount the candidate at `start` (`raw` long) stands for, in signed cents; undefined when it may be read another way. */
function amountAt(text: string, start: number, raw: string): bigint | undefined {
  const number = raw.replace(/[.,]+$/, '');
  const shape = SHAPE.exec(number);
  if (shape === null) return undefined;
  const cents = shape[1] !== undefined;
  // The sign, the dollar mark and an opening bracket, each at most once, right before it.
  let left = start;
  const prefix: string[] = [];
  while (PREFIX.has(at(text, left - 1)) && prefix.length < 3) prefix.unshift(at(text, --left));
  if (PREFIX.has(at(text, left - 1))) return undefined;
  const signs = prefix.filter((c) => MINUS.has(c)).length;
  const brackets = prefix.filter((c) => c === '(').length;
  let dollars = prefix.filter((c) => c === '$').length;
  if (signs > 1 || brackets > 1 || dollars > 1 || (signs === 1 && brackets === 1)) return undefined;
  // A lone "$ " before a bare number stands for its dollar sign.
  let lead = left;
  let gap = left;
  while (isSpace(at(text, gap - 1))) gap -= 1;
  if (prefix.length === 0 && gap < left && at(text, gap - 1) === '$') {
    dollars = 1;
    lead = gap - 1;
  }
  if (!cents && dollars === 0) return undefined;

  // BEFORE: the allow-list right before it; then, across spaces, the one for what stands apart from it.
  const before = at(text, lead - 1);
  if (before !== '' && !isSpace(before) && !BEFORE.has(before)) return undefined;
  if (BEFORE.has(before) && isDigit(at(text, lead - 2))) return undefined;
  let far = lead;
  while (isSpace(at(text, far - 1))) far -= 1;
  if (far < lead) {
    const c = at(text, far - 1);
    const digitAfterSign = ASCII_DIGIT.test(c) && prefix.length > 0;
    if (c !== '' && !FAR_BEFORE.has(c) && !isLatin(c) && !digitAfterSign) return undefined;
    if (c === ',' && isDigit(at(text, far - 2))) return undefined;
  }
  if (doubtful(wordBefore(text, lead))) return undefined;
  if (cents && dollars === 0 && SECTION.test(text.slice(0, lead))) return undefined;

  // AFTER: the closing bracket an opening one needs, then the allow-list right after it; then, across spaces, the one
  // for what stands apart from it.
  let end = start + number.length;
  if (brackets === 1) {
    if (at(text, end) !== ')') return undefined;
    end += 1;
  }
  const after = at(text, end);
  if (after !== '' && !isSpace(after) && !AFTER.has(after)) return undefined;
  if (AFTER.has(after)) {
    let next = end + 1;
    while (isSpace(at(text, next))) next += 1;
    if (isDigit(at(text, next))) return undefined;
  }
  let ahead = end;
  while (isSpace(at(text, ahead))) ahead += 1;
  if (ahead > end) {
    const c = at(text, ahead);
    const nextAmount = MINUS.has(c) && (ASCII_DIGIT.test(at(text, ahead + 1)) || at(text, ahead + 1) === '$');
    if (c !== '' && !FAR_AFTER.has(c) && !isLatin(c) && !ASCII_DIGIT.test(c) && !nextAmount) return undefined;
    if (!cents && ASCII_DIGIT.test(c)) return undefined;
  }
  const word = wordAfter(text, end);
  if (doubtful(word) || (cents && dollars === 0 && CLOCK.test(text.slice(ahead, ahead + 8)))) return undefined;
  const [whole, decimals = '00'] = number.split('.') as [string, string?];
  const value = BigInt(whole.replaceAll(',', '')) * 100n + BigInt(decimals);
  return signs === 1 || brackets === 1 ? -value : value;
}

/** One code unit standing for a character outside the first plane: a digit or a mark a foreign digit, else a foreign letter. */
const astral = (c: string): string => (DIGIT.test(c) || /\p{M}/u.test(c) ? FOREIGN_DIGIT : FOREIGN_LETTER);

/**
 * Every amount in `text`, in signed cents. Only full-width forms fold to ASCII (not NFKC: a superscript or circled
 * digit stays a foreign digit and spoils its number); a combining mark not on a letter reads as a foreign digit.
 */
export function amountsIn(text: string): Set<bigint> {
  const amounts = new Set<bigint>();
  const shown = text
    .replace(OTHER_SPACE, "'")
    .replace(FULL_WIDTH, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(ASTRAL, astral)
    .replace(MARK_AFTER_LETTER, '')
    .replace(MARK, FOREIGN_DIGIT);
  for (const match of shown.matchAll(CANDIDATE)) {
    const value = amountAt(shown, match.index, match[0]);
    if (value !== undefined) amounts.add(value);
  }
  return amounts;
}

/** For each named amount, whether `text` holds it, sign included. */
export function findAmounts<K extends string>(text: string, amounts: Readonly<Record<K, bigint>>): Record<K, boolean> {
  const present = amountsIn(text);
  return Object.fromEntries(Object.entries<bigint>(amounts).map(([name, cents]) => [name, present.has(cents)])) as Record<K, boolean>;
}
