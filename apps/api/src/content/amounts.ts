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
// THE RULE: any doubt is "not found", never "found". A number a reader may
// read another way is no amount at all:
//   - part of a longer number: a letter, a digit, a point, or a grouping mark
//     joined to a digit next to it; digits grouped by a space (1 234.50);
//   - a sign not sure: any other dash, or a minus, bracket or $ with a space
//     between it and the number (only "$ 30.00" alone reads one way); a
//     bracket with a space inside;
//   - digits that are not ASCII: only full-width forms fold to ASCII. A
//     superscript, circled or fraction digit or a combining mark next to a
//     digit spoils the number;
//   - another currency (any but $), CR or DR after it, # before it, a
//     fraction slash next to it; cents without $ next to am or pm, or after
//     "section", "sec." or the section sign. "10.30" with no marker counts.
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
const WORDISH = /[\p{L}\p{N}_]/u;
const DIGIT = /\p{N}/u;
/** Marks that group digits in other customs: a number joined by one to a digit is one number. */
const GROUPING = new Set(["'", '\u2019']);
/** Every space but the plain one (NBSP, thin, figure...): read as a grouping mark. */
const OTHER_SPACE = /(?! )\p{Zs}/gu;
/** The full-width forms of ASCII: the only characters folded (U+FF01 to U+FF5E). */
const FULL_WIDTH = /[\uff01-\uff5e]/gu;
/** A character outside the first plane: one code unit with its class, so a neighbour is one index away. */
const ASTRAL = /[\u{10000}-\u{10ffff}]/gu;
/** Combining marks after a letter go (the letter stays joined); any other mark reads as a foreign digit. */
const MARK_AFTER_LETTER = /(?<=\p{L})\p{M}+/gu;
const MARK = /\p{M}+/gu;
const FOREIGN_DIGIT = '\u0660';
const MINUS = new Set(['-', '\u2212']);
const PREFIX = new Set(['$', '(', '-', '\u2212']);
const SPACE = /\s/u;
/** What may stand between a word and the number: spaces, signs, brackets, currencies, dashes, #, the section sign. */
const LEAD = /[\s$(\u2212\p{Pd}\p{Sc}#\u00a7]/u;
const DASH = /[\p{Pd}\u2212]/u;
const CURRENCY = /\p{Sc}/u;
const SLASHES = new Set(['/', '\u2044', '\u2215']);
const CREDIT = /^(?:cr|dr)(?![\p{L}\p{N}_])/iu;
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
const isWordish = (c: string): boolean => c !== '' && WORDISH.test(c);
const isSpace = (c: string): boolean => c !== '' && SPACE.test(c);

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
  // Between the word before and that prefix: spaces only, or a lone "$ " before a bare number. Any dash, minus,
  // bracket, other currency, # or section sign there makes the sign or the number doubtful.
  let lead = left;
  while (LEAD.test(at(text, lead - 1))) lead -= 1;
  const between = text.slice(lead, left).replace(/\s/gu, '');
  if (between === '$' && prefix.length === 0) dollars = 1;
  else if (between !== '') return undefined;
  if (!cents && dollars === 0) return undefined;
  // What comes before: joined to it, no letter or digit, no point, no grouping mark or slash after a digit; across a
  // space, no digit (1 234.50 is one number) and no comma after a digit (even across a line).
  const before = at(text, lead - 1);
  const joined = lead === left || !isSpace(at(text, lead));
  if (joined && (isWordish(before) || before === '.')) return undefined;
  if (joined && GROUPING.has(before) && isDigit(at(text, lead - 2))) return undefined;
  if (joined && SLASHES.has(before) && (before !== '/' || isDigit(at(text, lead - 2)))) return undefined;
  if (!joined && prefix.length === 0 && isDigit(before)) return undefined;
  let back = lead - 1;
  while (isSpace(at(text, back))) back -= 1;
  if (at(text, back) === ',' && isDigit(at(text, back - 1))) return undefined;
  if (cents && dollars === 0 && SECTION.test(text.slice(0, lead))) return undefined;
  // What comes after: the closing bracket an opening one needs, then no letter, digit, minus, percent or currency,
  // no grouping mark, comma or point that joins it to a digit, no slash to a digit; then, across spaces, no other
  // currency, no CR or DR, no digit after whole dollars, and no am or pm after cents without a $.
  let end = start + number.length;
  if (brackets === 1) {
    if (at(text, end) !== ')') return undefined;
    end += 1;
  }
  const after = at(text, end);
  if (isWordish(after) || MINUS.has(after) || after === '%' || CURRENCY.test(after)) return undefined;
  if (GROUPING.has(after) && isDigit(at(text, end + 1))) return undefined;
  if (SLASHES.has(after) && (after !== '/' || isDigit(at(text, end + 1)))) return undefined;
  if (after === ',' || after === '.') {
    let next = end + 1;
    while (isSpace(at(text, next))) next += 1;
    if (isDigit(at(text, next))) return undefined;
  }
  let ahead = end;
  while (isSpace(at(text, ahead))) ahead += 1;
  const rest = text.slice(ahead, ahead + 8);
  if ((CURRENCY.test(at(text, ahead)) && at(text, ahead) !== '$') || CREDIT.test(rest)) return undefined;
  if (!cents && ahead > end && isDigit(at(text, ahead))) return undefined;
  if (cents && dollars === 0 && CLOCK.test(rest)) return undefined;
  const [whole, decimals = '00'] = number.split('.') as [string, string?];
  const value = BigInt(whole.replaceAll(',', '')) * 100n + BigInt(decimals);
  return signs === 1 || brackets === 1 ? -value : value;
}

/** One code unit standing for a character outside the first plane, of the same kind as it is read here. */
const astral = (c: string): string =>
  /\p{L}/u.test(c) ? 'x' : DIGIT.test(c) || /\p{M}/u.test(c) ? FOREIGN_DIGIT : CURRENCY.test(c) ? '\u00a4' : DASH.test(c) ? '\u2010' : '\ufffd';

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
