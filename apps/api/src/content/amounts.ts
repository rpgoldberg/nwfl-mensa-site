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
//                 dollars with the sign: $1,234. A minus (- or U+2212) before
//                 it or brackets around it make it negative. Never part of a
//                 longer number: a letter, a digit, a point, or a grouping
//                 mark joined to a digit next to it spoils it.
// ============================================================================
import type { Block, Inline, Tree } from './tree.js';

/** The direction embeddings, overrides and isolates, and the two marks. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** What print drops: the invisible characters, and the controls but tab and newline. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}|(?![\t\n])\p{Cc}/gu;
/** A candidate: a digit, then digits, commas and points. */
const CANDIDATE = /[0-9][0-9,.]*/g;
/** Grouped by threes with no leading zero, or plain; then two decimals or none. */
const SHAPE = /^(?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.(\d{2}))?$/;
const WORDISH = /[\p{L}\p{N}_]/u;
const DIGIT = /\p{N}/u;
/** Marks that group digits in other customs: a number joined by one to a digit is one number. */
const GROUPING = new Set(["'", '\u2019']);
/** Every space but the plain one (NBSP, thin, figure...): read as a grouping mark, before NFKC makes it a plain space. */
const OTHER_SPACE = /(?! )\p{Zs}/gu;
const MINUS = new Set(['-', '\u2212']);
const PREFIX = new Set(['$', '(', '-', '\u2212']);
const SPACE = /\s/u;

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
  // The sign, the dollar mark and an opening bracket, each at most once, right before it.
  let left = start;
  const prefix: string[] = [];
  while (PREFIX.has(at(text, left - 1)) && prefix.length < 3) prefix.unshift(at(text, --left));
  if (PREFIX.has(at(text, left - 1))) return undefined;
  const signs = prefix.filter((c) => MINUS.has(c)).length;
  const brackets = prefix.filter((c) => c === '(').length;
  const dollars = prefix.filter((c) => c === '$').length;
  if (signs > 1 || brackets > 1 || dollars > 1 || (signs === 1 && brackets === 1)) return undefined;
  if (shape[1] === undefined && dollars === 0) return undefined;
  // What comes before: no letter or digit, no point, no grouping mark after a digit, no comma after a digit even
  // across a line.
  const before = at(text, left - 1);
  if (isWordish(before) || before === '.') return undefined;
  if (GROUPING.has(before) && isDigit(at(text, left - 2))) return undefined;
  let back = left - 1;
  while (isSpace(at(text, back))) back -= 1;
  if (at(text, back) === ',' && isDigit(at(text, back - 1))) return undefined;
  // What comes after: the closing bracket an opening one needs, then no letter, digit, minus or percent, and no
  // grouping mark, comma or point that joins it to a digit.
  let end = start + number.length;
  if (brackets === 1) {
    if (at(text, end) !== ')') return undefined;
    end += 1;
  }
  const after = at(text, end);
  if (isWordish(after) || MINUS.has(after) || after === '%') return undefined;
  if (GROUPING.has(after) && isDigit(at(text, end + 1))) return undefined;
  if (after === ',' || after === '.') {
    let next = end + 1;
    while (isSpace(at(text, next))) next += 1;
    if (isDigit(at(text, next))) return undefined;
  }
  const [whole, cents = '00'] = number.split('.') as [string, string?];
  const value = BigInt(whole.replaceAll(',', '')) * 100n + BigInt(cents);
  return signs === 1 || brackets === 1 ? -value : value;
}

/** Every amount in `text` (read as NFKC), in signed cents. */
export function amountsIn(text: string): Set<bigint> {
  const amounts = new Set<bigint>();
  const shown = text.replace(OTHER_SPACE, "'").normalize('NFKC');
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
