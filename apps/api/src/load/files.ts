// ============================================================================
// What the issue loader looks for itself in a bundle's two PDFs (nwfl-issue/3),
// so that a mistake in the bundle never gives the public what was cut.
//
// THE RULE: on every page, the public words are the members words without
// exactly the claimed cuts. Nothing else is missing, and nothing is new.
//
//   - Both PDFs open, page for page, and have the same number of pages.
//   - Words are read as the marks are found (PDFium's characters, annotations
//     and form fields drawn in): a word is a run of letters and digits. Each is
//     compared by how often it is on the page, so another reading order refuses
//     nothing.
//   - `cuts` claims what was taken out: ranges of a members page's words, by
//     their places in the server's order (readPages). They come from the cutting
//     tool's own list, never from comparing the two files: a claim made from the
//     difference proves nothing. The members PDF is approved by its sha256, so a
//     range fixes its words, and a refusal or an approval never holds one.
//   - The lines the cutting tool writes itself (CAPTIONS) are the one thing the
//     public page may have more; the approval has their number.
//   - A page with no word in one of the files is claimed as such (noWords): a
//     person has looked at it. { picture } says something was cut in a picture,
//     on a members page that has one. Neither changes the comparison.
//   - A marked passage that is not claimed is still read as that passage in the
//     public file, not only its words.
//
// What it cannot see: words kept in a picture, and a passage nobody claimed and
// nobody cut. Those rest on the pages being looked at before the bundle is made.
// ============================================================================
import { createHash } from 'node:crypto';
import { canonicalJson } from '../content/hash.js';
import { type Box, type PageChar, hull, matchedChars } from '../pdf/match.js';
import { Document, pdfium } from '../pdf/pdfium.js';
import { LoadError, known, object, own, wholeNumber } from './input.js';

export const MAX_CUTS = 1000;
const MAX_PAGE = 10_000;
const MAX_WORDS = 1_000_000;

/** What a bundle claims of a page (from 1): words cut out of the members page, `words` of them from number `start` (from 0); a cut in a picture; or a page with no word. */
export type Cut = { page: number; start: number; words: number } | { page: number; picture: true } | { page: number; noWords: true };

/** The lines the archive's cutting tool writes on a page, letter for letter; the longer ones first. */
const CAPTIONS = [
  'For members only. Sign in to the site to read these minutes.',
  'For members only. Sign in to the site to read this report.',
  'For members only. Sign in to the site to see this list.',
  'This page is a picture. Its words were read by machine.',
  'This page is a picture. It is in the members copy.',
  'The words on this page could not be read by machine.',
  'For members only.',
].map((line) => line.toLowerCase().match(/[a-z]+/g) as string[]);

/** Ranges first, by their start, then the picture, then noWords: the order the hash is taken in. */
const order = (cut: Cut): number => ('words' in cut ? cut.start : 'picture' in cut ? MAX_WORDS + 1 : MAX_WORDS + 2);

export function parseCuts(value: unknown): Cut[] {
  if (!Array.isArray(value)) throw new LoadError('cuts must be a list');
  if (value.length > MAX_CUTS) throw new LoadError(`a bundle holds at most ${MAX_CUTS} cuts`);
  const cuts = value.map((entry, n): Cut => {
    const where = `cuts[${n}]`;
    const json = object(entry, where);
    const said = (['picture', 'noWords'] as const).find((key) => Object.hasOwn(json, key));
    known(json, where, said === undefined ? ['page', 'start', 'words'] : ['page', said]);
    const page = wholeNumber(own(json, 'page'), `${where}.page`, MAX_PAGE);
    if (said === undefined) return { page, start: wholeNumber(own(json, 'start'), `${where}.start`, MAX_WORDS, 0), words: wholeNumber(own(json, 'words'), `${where}.words`, MAX_WORDS) };
    if (json[said] !== true) throw new LoadError(`${where}.${said} must be true`);
    return said === 'picture' ? { page, picture: true } : { page, noWords: true };
  });
  // Each entry against the one before it on its page: ranges do not overlap, and the other two are said once.
  const sorted = sortedCuts(cuts);
  for (const [n, cut] of sorted.entries()) {
    const last = sorted[n - 1];
    if (last?.page !== cut.page) continue;
    if ('words' in last ? order(cut) < last.start + last.words : order(cut) === order(last)) throw new LoadError(`cuts[${cuts.indexOf(cut)}]: it overlaps another cut of page ${cut.page}`);
  }
  return cuts;
}

const sortedCuts = (cuts: readonly Cut[]): Cut[] => [...cuts].sort((a, b) => a.page - b.page || order(a) - order(b));

/** The cuts' hash, as they are approved: SHA-256 of the canonical JSON of the cuts, by page, then ranges by start, picture, noWords. */
export const cutsSha256 = (cuts: readonly Cut[]): string => createHash('sha256').update(canonicalJson({ v: 1, cuts: sortedCuts(cuts) })).digest('hex');

/** How many cuts there are of each kind. */
export function countCuts(cuts: readonly Cut[]): { ranges: number; pictures: number; noWords: number } {
  const pictures = cuts.filter((cut) => 'picture' in cut).length;
  const noWords = cuts.filter((cut) => 'noWords' in cut).length;
  return { ranges: cuts.length - pictures - noWords, pictures, noWords };
}

/** A letter, digit or mark, or a glyph with no text of its own: that one is never passed over. */
const IN_WORD = /[\p{L}\p{M}\p{N}\p{Co}\uFFFD]/u;

interface PageWords {
  chars: readonly PageChar[];
  /** Each word's characters, by their places in `chars`. */
  words: number[][];
}

function wordsIn(chars: readonly PageChar[]): PageWords {
  const words: number[][] = [];
  let last = -2;
  chars.forEach((c, i) => {
    if (!IN_WORD.test(c.text.normalize('NFKC'))) return;
    if (last === i - 1) words.at(-1)?.push(i);
    else words.push([i]);
    last = i;
  });
  return { chars, words };
}

const textOf = ({ chars }: PageWords, word: readonly number[]): string => word.map((i) => chars[i]?.text).join('').normalize('NFKC').toLowerCase();

/** An open PDF, read a page at a time. */
class Pages {
  private constructor(
    private readonly doc: Document,
    readonly audience: string,
  ) {}

  static async open(bytes: Uint8Array, audience: string): Promise<Pages> {
    const doc = Document.open(await pdfium(), bytes);
    if (doc === null) throw new LoadError(`the ${audience} PDF cannot be opened`);
    const pages = new Pages(doc, audience);
    const broken = Array.from({ length: Math.max(1, doc.pageCount) }, (_, index) => index).find((index) => index >= doc.pageCount || !doc.page(index, (page) => page.handle !== 0));
    if (broken === undefined) return pages;
    doc.close();
    throw new LoadError(`page ${broken + 1} of the ${audience} PDF cannot be opened`);
  }

  get count(): number {
    return this.doc.pageCount;
  }

  /** The page's words (from 0), annotations and form fields drawn in, as the marks and the redaction read it. */
  read(index: number): PageWords {
    this.doc.flatten(index);
    return wordsIn(this.doc.page(index, (page) => page.chars().chars));
  }

  hasPicture(index: number): boolean {
    return this.doc.page(index, (page) => page.allPictures().length > 0);
  }

  close(): void {
    this.doc.close();
  }
}

/** A word as a cut counts it: its place in the list is its number. `box` is in points from the page's lower left corner; none when no character has a place. */
export interface PlacedWord {
  text: string;
  box: Box | null;
}

/** Every page's words in the server's order: for whoever makes a bundle, so that its ranges count as the loader does. */
export async function readPages(pdf: Uint8Array): Promise<PlacedWord[][]> {
  const pages = await Pages.open(pdf, 'given');
  try {
    return Array.from({ length: pages.count }, (_, index) => {
      const page = pages.read(index);
      return page.words.map((word) => ({ text: textOf(page, word), box: hull(word.flatMap((i) => page.chars[i]?.box ?? [])) }));
    });
  } finally {
    pages.close();
  }
}

export interface Files {
  pdfs: { public?: Uint8Array; members: Uint8Array };
  /** Empty: the approval says that nothing was cut. */
  cuts?: readonly Cut[];
  marks: readonly { quote: string }[];
  approval: { captions?: number };
}

/** How often each word is there more often in one list than in another: below 0 for a word it has less often. */
function difference(words: readonly string[], other: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const word of words) out.set(word, (out.get(word) ?? 0) + 1);
  for (const word of other) out.set(word, (out.get(word) ?? 0) - 1);
  return out;
}

const above0 = (counts: Iterable<number>): number => [...counts].reduce((sum, n) => sum + Math.max(0, n), 0);

/** The cutting tool's lines among a page's words, in their order; a line is never taken as the shorter one it begins with. */
function captionsIn(words: readonly string[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < words.length; ) {
    const line = CAPTIONS.findIndex((caption) => caption.every((word, k) => words[i + k] === word));
    if (line >= 0) out.push(line);
    i += CAPTIONS[line]?.length ?? 1;
  }
  return out;
}

const some = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The words, by their numbers, that hold any character of a marked passage. */
function markedWords({ chars, words }: PageWords, quotes: readonly string[]): number[] {
  const marked = matchedChars(chars, quotes);
  return words.flatMap((word, n) => (word.some((i) => marked.has(i)) ? [n] : []));
}

/** One page of both files: the public one is the members one without the claimed words. Returns how many of the cutting tool's lines it has. */
function comparePage(page: number, full: PageWords, shown: PageWords, claimed: ReadonlySet<number>, quotes: readonly string[]): number {
  const text = (of: PageWords) => (n: number): string => textOf(of, of.words[n] as number[]);
  const publicWords = shown.words.map((word) => textOf(shown, word));
  const rest = full.words.map((word) => textOf(full, word)).filter((_word, n) => !claimed.has(n));
  // A line the members page has too was printed there; only the ones over that are the tool's.
  const captions = [...difference(captionsIn(publicWords).map(String), captionsIn(rest).map(String))].flatMap(([line, n]) => Array.from({ length: Math.max(0, n) }, () => CAPTIONS[Number(line)] as string[]));
  const counts = [...difference(publicWords, [...rest, ...captions.flat()]).values()];
  const added = above0(counts);
  if (added > 0) throw new LoadError(`page ${page} of the public PDF has ${some(added, 'word')} that the members page without its cuts does not have`);
  const lacking = above0(counts.map((n) => -n));
  if (lacking > 0) throw new LoadError(`page ${page} of the public PDF lacks ${some(lacking, 'word')} of the members page that no cut claims`);
  // The same words in another order can still take a marked passage apart, and then nothing would find it there.
  const passages = markedWords(full, quotes).filter((n) => !claimed.has(n));
  const torn = above0(difference(passages.map(text(full)), markedWords(shown, quotes).map(text(shown))).values());
  if (torn > 0) throw new LoadError(`page ${page} of the public PDF has ${some(torn, 'word')} of a marked passage, and not as that passage`);
  return captions.length;
}

/** The places of the words claimed on this page. A claim that is not true of the page is refused. */
function claimedOn(page: number, cuts: readonly Cut[], full: PageWords, shown: PageWords, hasPicture: () => boolean): Set<number> {
  const claimed = new Set<number>();
  let noWords = false;
  for (const [n, cut] of cuts.entries()) {
    if (cut.page !== page) continue;
    if ('words' in cut) {
      const end = cut.start + cut.words;
      if (end > full.words.length) throw new LoadError(`cuts[${n}]: page ${page} of the members PDF has ${some(full.words.length, 'word')}, and the cut goes to word ${end}`);
      for (let word = cut.start; word < end; word++) claimed.add(word);
    } else if ('picture' in cut) {
      if (!hasPicture()) throw new LoadError(`cuts[${n}]: page ${page} of the members PDF has no picture`);
    } else {
      if (full.words.length > 0 && shown.words.length > 0) throw new LoadError(`cuts[${n}]: page ${page} has words in both PDFs`);
      noWords = true;
    }
  }
  if (!noWords && (full.words.length === 0 || shown.words.length === 0)) throw new LoadError(`page ${page} has no word in one of the PDFs, and no cut says so (noWords)`);
  return claimed;
}

/** Refuses a bundle whose PDFs are not what it says of them (see the header). Nothing here touches the database. */
export async function checkFiles({ pdfs, cuts = [], marks, approval }: Files): Promise<void> {
  const members = await Pages.open(pdfs.members, 'members');
  let shown: Pages | undefined;
  try {
    if (pdfs.public === undefined) return;
    shown = await Pages.open(pdfs.public, 'public');
    if (shown.count !== members.count) throw new LoadError(`the public PDF has ${some(shown.count, 'page')} and the members PDF ${members.count}`);
    const beyond = cuts.findIndex((cut) => cut.page > members.count);
    if (beyond >= 0) throw new LoadError(`cuts[${beyond}]: the members PDF has no page ${cuts[beyond]?.page}`);
    const quotes = marks.map((mark) => mark.quote);
    let captions = 0;
    for (let index = 0; index < members.count; index++) {
      const full = members.read(index);
      const publicPage = shown.read(index);
      captions += comparePage(index + 1, full, publicPage, claimedOn(index + 1, cuts, full, publicPage, () => members.hasPicture(index)), quotes);
    }
    if (captions !== (approval.captions ?? 0)) throw new LoadError(`lines of the cutting tool in the public PDF: approved ${approval.captions ?? 0}, found ${captions}`);
  } finally {
    members.close();
    shown?.close();
  }
}
