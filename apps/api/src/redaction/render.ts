// ============================================================================
// The per-audience lens (REDACT R2a), as pure functions: what one audience may
// see of an item, given the group's policy (0012) and the item's marks (0014).
// Every read path builds its response from what the lens returns, never from
// the stored text beside it.
//
//   A passage mark withholds its text wherever it appears in the item, matched
//   as whole words after folding (see Matching), when the policy REDACTS its category for
//   this audience. The text becomes "[withheld]": one fixed placeholder, so the
//   length of what was there is not given away.
//   An item is dropped when a passage mark's category is HIDDEN, or when a
//   whole-item mark's category is anything but SHOWN, or when a passage mark
//   this audience redacts no longer matches the item's text anywhere (fail
//   closed). Adding a new mark does not lift that: only removing the stale
//   mark does, and removal needs two officers, because showing the item again
//   is a public loosening. An unknown audience, category or action reads as
//   HIDE (policy.ts).
//
// In a body tree the text is matched across emphasis runs and links within a
// block, a link whose target carries the text loses the target, and if the
// text still appears anywhere afterwards (it crossed a block boundary), the
// whole body is withheld.
// ============================================================================
import type { Block, Inline, Tree } from '../content/tree.js';
import { LOOKALIKES } from './confusables.js';
import { type Action, type Policy, resolveAction } from './policy.js';

export const WITHHELD = '[withheld]';

export type SubjectKind = 'content_item' | 'event_series' | 'event_occurrence';

/**
 * An active mark, as the lens needs it: whose it is, its text (null: the whole item), its category,
 * and where its text was found: the content versions, or the event subject, it matches in (lens.ts
 * sets this for every mark it loads; a text mark without it is not anchor-checked).
 *
 * A file mark (0020) is a content item's passage in its stored PDFs: anchoredIn holds the versions
 * whose files its quote was found in when it was added. Its quote is withheld wherever it appears in
 * the item's own text, as a text mark's is; it hides the item when it is not anchored in the version
 * shown, or has no anchoredIn at all (fail closed). It does not count in affected or withheld.
 */
export interface MarkRow {
  /** The mark's own id, where the caller tells one mark from another (withholding). */
  id?: string;
  subject: string;
  quote: string | null;
  category: string;
  anchoredIn?: ReadonlySet<string>;
  file?: boolean;
}

export const subjectKey = (kind: SubjectKind, id: string): string => `${kind}:${id}`;

/** A venue's category: only a business is a business venue; a home, a virtual room or anything unknown is private. */
export const venueCategory = (kind: string): 'business_venue' | 'private_venue' => (kind === 'business' ? 'business_venue' : 'private_venue');

export interface Lens {
  readonly audience: string;
  /** The policy's action for a structured field's category, fail-closed. */
  action(category: string): Action;
  /**
   * Whether these subjects' item is dropped for this audience. `version` is the content version
   * about to be shown: a passage mark this audience redacts must be found in it, or the item is
   * dropped (fail closed: the text was changed so the mark no longer finds it).
   */
  hidden(subjects: readonly string[], version?: string): boolean;
  /** Whether any mark on these subjects changes what this audience sees. */
  affected(subjects: readonly string[]): boolean;
  /** How many marks on these subjects change what this audience sees (the ledger's passages withheld). */
  withheld(subjects: readonly string[]): number;
  /**
   * The marks `withheld` counts, by id, and whether each drops the item whole (a hidden category, or a whole-item
   * mark). For a copy whose words were fixed earlier (render/frozen-events.ts): which marks it had then, and has now.
   */
  withholding(subjects: readonly string[]): Array<{ id: string; hides: boolean }>;
  text(value: string, subjects: readonly string[]): string;
  tree(tree: Tree, subjects: readonly string[]): Tree;
}

const PLACEHOLDER: Tree = { blocks: [{ type: 'redacted' }] };

// ---------------------------------------------------------------------------
// Matching. Text and quote are both folded before they are compared: percent-
// encodings decoded (twice-encoded too), combining marks kept with their base
// letter, NFKD (full-width and compatibility forms), a full case fold (ß and
// SS alike, \u0130 and I alike), NFKD again, then combining marks (accents)
// and Default_Ignorable_Code_Point characters (soft hyphens, zero-width
// spaces and joiners) removed. Each folded character remembers the span of
// the original it came from, so a match cuts the original text.
//
// Look-alike letters (UTS #39 skeletons, confusables.ts): each letter of the
// folded quote also matches every letter or digit that Unicode lists as
// confusable with it, so a Cyrillic or Greek look-alike of a marked name is
// withheld like the name, alone or beside it.
//
// A quote matches as whole words: its words (runs of letters, runs of digits,
// runs of CJK characters) in order, separated by any run of characters that
// are not letters, digits or marks (spaces, dots, hyphens, a "+" in a link),
// and never inside a longer word: "Ann" does not match "Annual", "555" does
// not match "8555". A digit, an emoji or a CJK character ends a word of
// letters, so "Ann2" holds "Ann"; CJK text has no spaces, so a CJK word
// matches anywhere.
// ---------------------------------------------------------------------------

interface Unit {
  text: string;
  start: number;
  end: number;
}

/** Scripts written without spaces between words. */
const CJK = '\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Hangul}\\p{sc=Bopomofo}';
/** A letter that belongs to a word: any letter or mark but a CJK one (a `v`-flag class). */
const LETTER = `[[\\p{L}\\p{M}]--[${CJK}]]`;
const TOKEN = new RegExp(`${LETTER}+|\\p{N}+|[${CJK}]+`, 'gv');
const SEPARATOR = '[^\\p{L}\\p{N}\\p{M}]*';
const LETTER_FIRST = new RegExp(`^${LETTER}`, 'v');
const DIGIT_FIRST = /^\p{N}/u;
const HEX = /^[0-9a-f]$/i;
const COMBINING = /^\p{M}/u;
const MARKS = /\p{M}/gu;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const utf8 = new TextDecoder('utf-8');

/** Runs of %XX decoded as UTF-8; each decoded character spans the whole run. */
function percentDecoded(units: Unit[]): Unit[] {
  const out: Unit[] = [];
  for (let i = 0; i < units.length; ) {
    const bytes: number[] = [];
    let j = i;
    while (units[j]?.text === '%' && HEX.test(units[j + 1]?.text ?? '') && HEX.test(units[j + 2]?.text ?? '')) {
      bytes.push(parseInt(`${(units[j + 1] as Unit).text}${(units[j + 2] as Unit).text}`, 16));
      j += 3;
    }
    if (bytes.length === 0) {
      out.push(units[i] as Unit);
      i += 1;
      continue;
    }
    const span = { start: (units[i] as Unit).start, end: (units[j - 1] as Unit).end };
    for (const ch of utf8.decode(new Uint8Array(bytes))) out.push({ text: ch, ...span });
    i = j;
  }
  return out;
}

/** The folded form of a run of text, one folded character per entry, each with the original span it came from. */
function fold(value: string): Unit[] {
  let units: Unit[] = [];
  let at = 0;
  for (const ch of value) {
    units.push({ text: ch, start: at, end: at + ch.length });
    at += ch.length;
  }
  for (let pass = 0; pass < 3; pass++) {
    const decoded = percentDecoded(units);
    if (decoded.length === units.length) break;
    units = decoded;
  }
  // A combining mark stays with its base: the base keeps the mark's span when the mark is removed.
  const clusters: Unit[] = [];
  for (const unit of units) {
    const last = clusters.at(-1);
    if (last !== undefined && COMBINING.test(unit.text)) {
      last.text += unit.text;
      last.end = unit.end;
    } else clusters.push({ ...unit });
  }
  const out: Unit[] = [];
  for (const cluster of clusters) {
    const folded = cluster.text.normalize('NFKD').toUpperCase().toLowerCase().normalize('NFKD').replace(MARKS, '').replace(IGNORABLE, '');
    for (const ch of folded) out.push({ text: ch, start: cluster.start, end: cluster.end });
  }
  return out;
}

const foldedText = (value: string): string => fold(value).map((unit) => unit.text).join('');

/** Each folded look-alike's Latin letters, and each Latin letter's folded look-alikes. */
const LATIN_OF = new Map<string, string[]>();
const LOOKALIKES_OF = new Map<string, string[]>();
for (const [latin, sources] of Object.entries(LOOKALIKES)) {
  const folded = [...new Set([...sources].map(foldedText))];
  LOOKALIKES_OF.set(latin, folded);
  for (const char of folded) LATIN_OF.set(char, [...(LATIN_OF.get(char) ?? []), latin]);
}

/** A folded character as a pattern: itself, the Latin letters it looks like, and their other look-alikes. */
function lookalikes(char: string): string {
  const latin = /^[a-z]$/.test(char) ? [char] : (LATIN_OF.get(char) ?? []);
  const all = new Set([char, ...latin, ...latin.flatMap((letter) => LOOKALIKES_OF.get(letter) ?? [])]);
  return all.size === 1 ? char : `[${[...all].join('')}]`;
}

/**
 * The quote as a pattern over folded text: whole words, any non-word run between them. Without
 * `wholeWords` the words may run on into more letters (a PDF's letter-spaced run, rejoined).
 */
function patternOf(quote: string, wholeWords = true): RegExp {
  const folded = foldedText(quote);
  const words = folded.match(TOKEN);
  if (words === null) return new RegExp(folded.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gu');
  // A word of letters or of digits may not run on into more of the same; a CJK word may.
  const edge = (word: string): string => (!wholeWords ? '' : LETTER_FIRST.test(word) ? LETTER : DIGIT_FIRST.test(word) ? '\\p{N}' : '');
  const before = edge(words[0]);
  const after = edge(words.at(-1) as string);
  const body = words.map((word) => [...word].map(lookalikes).join('')).join(SEPARATOR);
  return new RegExp(`${before === '' ? '' : `(?<!${before})`}${body}${after === '' ? '' : `(?!${after})`}`, 'gv');
}

/** Every match of every pattern, as spans of the ORIGINAL text, merged where they touch or overlap, in order. */
function ranges(value: string, patterns: readonly RegExp[]): Array<[number, number]> {
  const units = fold(value);
  const offsets: number[] = [];
  let folded = '';
  for (const unit of units) {
    offsets.push(folded.length);
    folded += unit.text;
  }
  // The unit each folded UTF-16 index belongs to.
  const unitAt = (index: number): Unit => {
    let low = 0;
    let high = offsets.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((offsets[mid] as number) <= index) low = mid;
      else high = mid - 1;
    }
    return units[low] as Unit;
  };
  const found: Array<[number, number]> = [];
  for (const pattern of patterns) {
    for (const match of folded.matchAll(pattern)) {
      if (match[0] === '') continue;
      found.push([unitAt(match.index).start, unitAt(match.index + match[0].length - 1).end]);
    }
  }
  return merged(found);
}

/** Spans in order, merged where they touch or overlap. */
function merged(found: Array<[number, number]>): Array<[number, number]> {
  found.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const [start, end] of found) {
    const last = out.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else out.push([start, end]);
  }
  return out;
}

function withhold(value: string, patterns: readonly RegExp[]): string {
  let out = '';
  let at = 0;
  for (const [start, end] of ranges(value, patterns)) {
    out += value.slice(at, start) + WITHHELD;
    at = end;
  }
  return out + value.slice(at);
}

const matches = (value: string, patterns: readonly RegExp[]): boolean => ranges(value, patterns).length > 0;

/** Whether a quote matches, folded and as whole words, in any of these texts. */
export const quoteMatches = (quote: string, texts: readonly string[]): boolean => {
  const pattern = [patternOf(quote)];
  return texts.some((value) => matches(value, pattern));
};

/** Every match of these quotes in the value, as merged spans of the value (PDF text, R3a). */
export const quoteSpans = (value: string, quotes: readonly string[], wholeWords = true): Array<[number, number]> =>
  ranges(value, quotes.map((quote) => patternOf(quote, wholeWords)));

/** A character of the folded text as the patterns read it (`v`): a letter of a word (LETTER), a digit, one of a SEPARATOR's. */
const WORD_LETTER = new RegExp(`^${LETTER}$`, 'v');
const WORD_DIGIT = /^\p{N}$/u;
const BETWEEN_WORDS = /^[^\p{L}\p{N}\p{M}]$/u;

/** The code points a folded character's lookalikes pattern matches: itself, or each one its class lists. */
const lookalikeSet = (char: string): ReadonlySet<string> => new Set(lookalikes(char).replace(/^\[(.*)\]$/su, '$1'));

/**
 * Every match of these quotes in the value where a stand-in letter of the value takes the place of one or more of the
 * quote's ligatures, each within a word (LIGATURE, PDF text, match.ts): what quoteSpans finds for each reading of a
 * quote with some of its ligatures as the stand-in (folded, look-alikes, whole words unless not `wholeWords`), with at
 * least one stand-in in the match. Read in one pass along the value for each quote, no reading listed (LIGATURE fix 2,
 * S1): a state is how many of the quote's letters are read and whether a stand-in is among them, and holds the earliest
 * place a match reaching it starts, so the matches ending at one place cover exactly the span from there. The cost is
 * the value's length times the quote's letters times the ligatures that start at a letter (two lengths at most).
 */
export function standInSpans(value: string, quotes: readonly string[], ligatures: readonly string[], standIn: string, wholeWords = true): Array<[number, number]> {
  const units = fold(value);
  const texts = units.map((unit) => unit.text);
  const found: Array<[number, number]> = [];
  if (!texts.includes(standIn)) return found;
  const isLetter = texts.map((text) => WORD_LETTER.test(text));
  const isDigit = texts.map((text) => WORD_DIGIT.test(text));
  const isBetween = texts.map((text) => BETWEEN_WORDS.test(text));
  for (const quote of quotes) {
    const words = foldedText(quote).match(TOKEN);
    if (words === null) continue;
    // Each letter's look-alikes; whether a word starts at it after another (a separator may come first); the lengths
    // of the ligatures that start at it, in its word.
    const sets: Array<ReadonlySet<string>> = [];
    const gap: boolean[] = [];
    const jumps: number[][] = [];
    for (const word of words) {
      const letters = [...word];
      letters.forEach((char, k) => {
        gap.push(k === 0 && sets.length > 0);
        sets.push(lookalikeSet(char));
        const rest = letters.slice(k).join('');
        jumps.push([...new Set(ligatures.filter((ligature) => rest.startsWith(ligature)).map((ligature) => ligature.length))]);
      });
    }
    if (jumps.every((lengths) => lengths.length === 0)) continue;
    const m = sets.length;
    const edge = (word: string): readonly boolean[] | null => (!wholeWords ? null : LETTER_FIRST.test(word) ? isLetter : DIGIT_FIRST.test(word) ? isDigit : null);
    const before = edge(words[0]);
    const after = edge(words.at(-1) as string);
    // A state is s * (m + 1) + j: j letters read, s = 1 once a stand-in is among them. at[state] is the earliest start
    // of a match in it, or -1; only the states listed in `live` hold one.
    let at = new Int32Array(2 * (m + 1)).fill(-1);
    let atNext = new Int32Array(2 * (m + 1)).fill(-1);
    let live: number[] = [];
    let liveNext: number[] = [];
    const reach = (state: number, from: number): void => {
      const was = atNext[state] as number;
      if (was === -1) liveNext.push(state);
      if (was === -1 || from < was) atNext[state] = from;
    };
    const first = sets[0] as ReadonlySet<string>;
    const firstJumps = (jumps[0] as number[]).length > 0;
    for (let i = 0; i < texts.length; i++) {
      const text = texts[i] as string;
      // A match starts here only on a word's edge, and at a character that reads as the quote's first letter or more.
      if ((before === null || i === 0 || before[i - 1] !== true) && (first.has(text) || (firstJumps && text === standIn))) {
        at[0] = i;
        live.push(0);
      }
      for (const state of live) {
        const from = at[state] as number;
        const s = state > m ? 1 : 0;
        const j = state - s * (m + 1);
        if (j === m) continue;
        if (gap[j] === true && isBetween[i] === true) reach(state, from);
        if ((sets[j] as ReadonlySet<string>).has(text)) reach(state + 1, from);
        if (text === standIn) for (const length of jumps[j] as number[]) reach(m + 1 + j + length, from);
      }
      const done = atNext[2 * m + 1] as number;
      if (done !== -1 && (after === null || i + 1 === texts.length || after[i + 1] !== true)) found.push([(units[done] as Unit).start, (units[i] as Unit).end]);
      for (const state of live) at[state] = -1;
      const spent = at;
      at = atNext;
      atNext = spent;
      const gone = live;
      live = liveNext;
      liveNext = gone;
      liveNext.length = 0;
    }
  }
  return merged(found);
}

/**
 * A loose, fast test for a quote (the PDF output gate, R3a): its folded letters in order, each with
 * its look-alikes, anything but a letter or digit between any two. It matches wherever patternOf
 * can in any reading of a text, once the text is probeFolded; null when the quote has no word.
 */
export function quoteProbe(quote: string): RegExp | null {
  const words = foldedText(quote).match(TOKEN);
  return words === null ? null : new RegExp(words.join('').split('').map(lookalikes).join('[^\\p{L}\\p{N}]*'), 'v');
}

/** The quote's folded letters and digits in order, each a test of one folded character with its look-alikes (LIGATURE, unreadable.ts); null when it has none. */
export function quoteLetters(quote: string): RegExp[] | null {
  const words = foldedText(quote).match(TOKEN);
  return words === null ? null : [...words.join('')].map((char) => new RegExp(`^${lookalikes(char)}$`, 'v'));
}

/** Text folded as fold does, but whole and natively (fast on megabytes), with its spaces taken out: what quoteProbe tests. */
export function probeFolded(value: string): string {
  let text = value;
  for (let pass = 0; pass < 3 && /%[0-9a-f]{2}/i.test(text); pass++) {
    text = text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => utf8.decode(Buffer.from(run.replaceAll('%', ''), 'hex')));
  }
  // Whole-string case mapping differs from fold's per-character one only at a final sigma.
  return text.normalize('NFKD').toUpperCase().toLowerCase().normalize('NFKD').replace(MARKS, '').replace(IGNORABLE, '').replaceAll('ς', 'σ').replace(/\s+/g, '');
}

/** A link whose target carries the text keeps its words but loses the target, at any depth. */
function unwrapLinks(nodes: Inline[], patterns: readonly RegExp[]): Inline[] {
  return nodes.flatMap((node): Inline[] => {
    if (node.type === 'link') {
      const children = unwrapLinks(node.children, patterns);
      return matches(node.href, patterns) ? children : [{ ...node, children }];
    }
    if (node.type === 'members') return [{ ...node, children: unwrapLinks(node.children, patterns) }];
    return [node];
  });
}

/** A run of inlines with the marked text cut out across its text nodes. */
function redactInlines(nodes: Inline[], patterns: readonly RegExp[]): Inline[] {
  const unwrapped = unwrapLinks(nodes, patterns);
  // The text leaves, in order: the run is matched as their joined text.
  const leaves: Array<{ text: string }> = [];
  const collect = (list: Inline[]): void =>
    list.forEach((node) => {
      if (node.type === 'text') leaves.push(node);
      else if (node.type === 'link' || node.type === 'members') collect(node.children);
    });
  collect(unwrapped);
  const joined = leaves.map((leaf) => leaf.text).join('');
  const cut = ranges(joined, patterns);
  if (cut.length === 0) return unwrapped;
  // Each leaf keeps its characters outside the cut; a cut's placeholder goes where it starts.
  const replaced = new Map<{ text: string }, string>();
  let offset = 0;
  for (const leaf of leaves) {
    let out = '';
    for (let i = offset; i < offset + leaf.text.length; i++) {
      const inside = cut.find(([from, to]) => i >= from && i < to);
      if (inside === undefined) out += joined[i];
      else if (inside[0] === i) out += WITHHELD;
    }
    offset += leaf.text.length;
    replaced.set(leaf, out);
  }
  const rebuild = (list: Inline[]): Inline[] =>
    list.flatMap((node): Inline[] => {
      if (node.type === 'text') {
        const text = replaced.get(node) as string;
        return text === '' ? [] : [{ ...node, text }];
      }
      if (node.type === 'link' || node.type === 'members') return [{ ...node, children: rebuild(node.children) }];
      return [node];
    });
  return rebuild(unwrapped);
}

function redactBlock(node: Block, patterns: readonly RegExp[]): Block {
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return { ...node, children: redactInlines(node.children, patterns) };
    case 'list':
      return { ...node, items: node.items.map((item) => item.map((child) => redactBlock(child, patterns))) };
    case 'quote':
    case 'members':
      return { ...node, children: node.children.map((child) => redactBlock(child, patterns)) };
    case 'image':
      return { ...node, alt: withhold(node.alt, patterns) };
    default:
      return node;
  }
}

/** Every string a tree carries, block by block, for the after-check. */
function strings(node: Block | Inline, out: string[]): void {
  switch (node.type) {
    case 'text':
      out.push(node.text);
      return;
    case 'image':
      out.push(' ', node.alt, ' ');
      return;
    case 'link':
      out.push(' ', node.href, ' ');
      node.children.forEach((child) => strings(child, out));
      return;
    case 'list':
      node.items.forEach((item) => item.forEach((child) => strings(child, out)));
      return;
    case 'redacted':
      return;
    default:
      out.push(' ');
      (node.children as Array<Block | Inline>).forEach((child) => strings(child, out));
      out.push(' ');
  }
}

/** Every string a tree carries, as one text: what a mark must be found in. */
export function treeText(tree: Tree): string {
  const out: string[] = [];
  tree.blocks.forEach((node) => {
    strings(node, out);
    out.push('\n');
  });
  return out.join('');
}

export function lensFor(audience: string, policy: Policy, marks: readonly MarkRow[]): Lens {
  const actionOf = (category: string): Action => resolveAction(policy, audience, category);
  const of = (subjects: readonly string[]): MarkRow[] => marks.filter((mark) => subjects.includes(mark.subject));
  /** The marks on the subjects' own text: file marks are in their PDFs. */
  const inText = (subjects: readonly string[]): MarkRow[] => of(subjects).filter((mark) => mark.file !== true);
  // Every passage mark, file marks included: a file-marked quote is withheld from the text too.
  const patterns = (subjects: readonly string[]): RegExp[] =>
    of(subjects).flatMap((mark) => (mark.quote !== null && actionOf(mark.category) === 'redact' ? [patternOf(mark.quote)] : []));

  return {
    audience,
    action: actionOf,
    hidden: (subjects, version) =>
      of(subjects).some((mark) => {
        const action = actionOf(mark.category);
        if (action === 'hide' || (mark.quote === null && action !== 'show')) return true;
        if (action !== 'redact' || (mark.anchoredIn === undefined && mark.file !== true)) return false;
        const scope = mark.subject.startsWith('content_item:') ? version : mark.subject;
        return scope === undefined || mark.anchoredIn?.has(scope) !== true;
      }),
    affected: (subjects) => inText(subjects).some((mark) => actionOf(mark.category) !== 'show'),
    withheld: (subjects) => inText(subjects).filter((mark) => actionOf(mark.category) !== 'show').length,
    withholding: (subjects) =>
      inText(subjects).flatMap((mark) => {
        const action = actionOf(mark.category);
        return action === 'show' ? [] : [{ id: mark.id ?? '', hides: action === 'hide' || mark.quote === null }];
      }),
    text: (value, subjects) => {
      const list = patterns(subjects);
      return list.length === 0 ? value : withhold(value, list);
    },
    tree: (tree, subjects) => {
      const list = patterns(subjects);
      if (list.length === 0) return tree;
      const out: Tree = { blocks: tree.blocks.map((node) => redactBlock(node, list)) };
      return matches(treeText(out), list) ? PLACEHOLDER : out;
    },
  };
}
