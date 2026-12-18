// ============================================================================
// COMPOSE C1-2: where each of the Treasurer's four amounts appears in the text
// of the issue's minutes. The site never judges a sign, a word or a currency
// next to it: it shows the passage, the amount marked, and the Editor reads
// it and ticks. No character can make it claim a match; the worst it does is
// show a passage the Editor reads and sets aside.
//
//   minutesText   the minutes as print shows them: each block's inline text
//                 joined with nothing between (an amount may be split across
//                 bold and plain text), blocks apart on their own lines. A
//                 withheld passage and a picture are a line break. Invisible
//                 characters go, as print drops them. A block holding a
//                 direction embedding, override or isolate is left out: on
//                 screen its order is not its order in the text.
//   passagesOf    the places an amount's digits appear as a whole number:
//                 1234.50, 1,234.50 (grouping ignored), or whole dollars
//                 (1,234) for an amount with no cents; never inside a longer
//                 run of digits of any script. Full-width digits count. Up to
//                 three, in text order, each with about 40 characters either
//                 side, cut at its line or at a space (never inside a word or
//                 a number) but always keeping the 24 characters that touch
//                 the amount, the amount as written marked apart.
// ============================================================================
import type { Block, Inline, Tree } from './tree.js';

/** The direction embeddings, overrides and isolates, and the two marks. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** What print drops: the invisible characters, and the controls but tab and newline. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}|(?![\t\n])\p{Cc}/gu;
/** A candidate: an ASCII digit, then ASCII digits, commas and points (in the text with full-width forms folded). */
const CANDIDATE = /[0-9][0-9,.]*/g;
/** Grouped by threes with no leading zero, or plain; then two decimals or none. */
const SHAPE = /^(?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d*)(?:\.(\d{2}))?$/;
/** A digit of any script, a superscript or a fraction: next to a candidate, it makes one longer number. */
const NUMERIC = /\p{N}/u;
/** The full-width forms of ASCII, folded one code unit for one, so an index in the folded text is one in the text. */
const FULL_WIDTH = /[\uff01-\uff5e]/gu;
/** Characters of passage either side of an amount. */
const CONTEXT = 40;
/** Characters next to the amount a passage always keeps, whatever the cut at a space does. */
const KEEP = 24;
/** Passages given per amount. */
const MAX_PASSAGES = 3;

/**
 * A place an amount appears: the text before it on its line, the amount as written, the text after it; and whether
 * either side was cut short of its line (at a space when the window holds one, so no word or number shows in part).
 */
export interface Passage {
  before: string;
  amount: string;
  after: string;
  clippedBefore: boolean;
  clippedAfter: boolean;
}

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

const isHigh = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;
/** The character (a whole code point) just before `index`, or ''. */
function charBefore(text: string, index: number): string {
  if (index <= 0) return '';
  return index >= 2 && isLow(text.charCodeAt(index - 1)) && isHigh(text.charCodeAt(index - 2)) ? text.slice(index - 2, index) : (text[index - 1] as string);
}
/** The character (a whole code point) at `index`, or ''. */
const charAt = (text: string, index: number): string => (index < text.length ? String.fromCodePoint(text.codePointAt(index) as number) : '');
const numeric = (c: string): boolean => c !== '' && NUMERIC.test(c);

/** Each whole number in `text` (full-width folded), with where it is and its value in cents. */
function numbersIn(folded: string): Array<{ start: number; end: number; cents: bigint }> {
  const found: Array<{ start: number; end: number; cents: bigint }> = [];
  for (const match of folded.matchAll(CANDIDATE)) {
    const start = match.index;
    const number = match[0].replace(/[.,]+$/, '');
    const end = start + number.length;
    const shape = SHAPE.exec(number);
    if (shape === null) continue;
    // Never part of a longer number: a digit of any script right beside it, or beyond a point or comma.
    const before = charBefore(folded, start);
    if (numeric(before) || ((before === '.' || before === ',') && numeric(charBefore(folded, start - 1)))) continue;
    const after = charAt(folded, end);
    if (numeric(after) || ((after === '.' || after === ',') && numeric(charAt(folded, end + 1)))) continue;
    const [whole, decimals = '00'] = number.split('.') as [string, string?];
    found.push({ start, end, cents: BigInt(whole.replaceAll(',', '')) * 100n + BigInt(decimals) });
  }
  return found;
}

/** `from` moved onto a character boundary, toward `toward`. */
const onBoundary = (text: string, from: number, toward: number): number => (from !== toward && isLow(text.charCodeAt(from)) ? from + Math.sign(toward - from) : from);

const SPACE = /\s/u;
const spaceAt = (text: string, index: number): boolean => SPACE.test(text.charAt(index));

function passageAt(text: string, start: number, end: number): Passage {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const newline = text.indexOf('\n', end);
  const lineEnd = newline === -1 ? text.length : newline;
  // What touches the amount is always kept: KEEP characters each side (more by one rather than split a character).
  let keepFrom = Math.max(lineStart, start - KEEP);
  if (keepFrom > lineStart && isLow(text.charCodeAt(keepFrom))) keepFrom -= 1;
  let keepTo = Math.min(lineEnd, end + KEEP);
  if (keepTo < lineEnd && isLow(text.charCodeAt(keepTo))) keepTo += 1;
  let from = Math.max(lineStart, start - CONTEXT);
  // Cut inside a word or a number: move on to just after the first space before what is kept, when there is one.
  if (from > lineStart && !spaceAt(text, from - 1)) {
    const space = text.slice(from, keepFrom).search(SPACE);
    from = space === -1 ? onBoundary(text, from, start) : from + space + 1;
  }
  let to = Math.min(lineEnd, end + CONTEXT);
  if (to < lineEnd && !spaceAt(text, to)) {
    const window = text.slice(keepTo, to);
    const space = Math.max(...[...window.matchAll(/\s/gu)].map((m) => m.index), -1);
    to = space === -1 ? onBoundary(text, to, end) : keepTo + space;
  }
  return { before: text.slice(from, start), amount: text.slice(start, end), after: text.slice(end, to), clippedBefore: from > lineStart, clippedAfter: to < lineEnd };
}

/** Up to three places `cents` (its digits; the sign is never judged) appears in `text` as a whole number. */
export function passagesOf(text: string, cents: bigint): Passage[] {
  const want = cents < 0n ? -cents : cents;
  const folded = text.replace(FULL_WIDTH, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  return numbersIn(folded)
    .filter((n) => n.cents === want)
    .slice(0, MAX_PASSAGES)
    .map((n) => passageAt(text, n.start, n.end));
}

/** For each named amount, its passages in `text`. */
export function locate<K extends string>(text: string, amounts: Readonly<Record<K, bigint>>): Record<K, Passage[]> {
  return Object.fromEntries(Object.entries<bigint>(amounts).map(([name, cents]) => [name, passagesOf(text, cents)])) as Record<K, Passage[]>;
}
