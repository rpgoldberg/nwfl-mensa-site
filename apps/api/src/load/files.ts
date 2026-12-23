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
//   - Pictures the same way: the public page has the members page's pictures
//     without exactly the claimed ones ({ picture }, by its place in the order
//     the page draws them), compared by their content. A picture claimed as cut
//     is nowhere on the public page. A picture painted over in part ({ picture,
//     painted }) is gone too, and one new picture stands for it: as large, one
//     colour in every claimed area, where it was not that before, and the same
//     everywhere else. The area is one colour on the page as it is drawn, too,
//     apart from the words there, which are compared as words. A picture with a
//     mask is never taken as painted, since the mask could still show what was
//     there; and the picture as it was stands on no page of the public file.
//   - A page with no word in one of the files is claimed as such (noWords): a
//     person has looked at it. Only there, and only when each page is one
//     picture and no more, may that picture be another one: a scan that had to
//     be painted over.
//   - A marked passage that is not claimed is still read as that passage in the
//     public file, not only its words.
//
//   - Pictures that the public file only stores, wherever they hide, and the
//     masks of a claimed one: pictures.ts.
//
// What it cannot see: whether a painted area covers all it should, what a scan
// painted over shows, words drawn as lines and shapes or as a shading, a passage
// nobody claimed and nobody cut, and a picture that rightly or wrongly stays on
// one page though it was taken out of another. Those rest on the pages being
// looked at before the bundle is made.
// ============================================================================
import { createHash } from 'node:crypto';
import { PDFDict, PDFDocument, PDFName, type PDFObject, PDFStream } from '@cantoo/pdf-lib';
import { canonicalJson } from '../content/hash.js';
import { type Box, type PageChar, hull, matchedChars } from '../pdf/match.js';
import { Document, type Page, pdfium } from '../pdf/pdfium.js';
import { type PageClaims, checkStored } from './pictures.js';
import { isUnreadable } from '../pdf/unreadable.js';
import { LoadError, known, object, own, wholeNumber } from './input.js';

export const MAX_CUTS = 1000;
const MAX_PAGE = 10_000;
const MAX_WORDS = 1_000_000;
const MAX_AREAS = 1000;
/** How far apart the colours of a painted area may be, in steps of each channel. */
const SAME_COLOUR = 2;
/** The same for a pixel nobody painted: two decoders of one JPEG were measured up to 5 apart. Too faint a step to read anything in. */
const SAME_PIXEL = 8;

/** An area of a picture in its own pixels, from its top left corner: [x0, y0, x1, y1], the last two not in it. */
export type Area = readonly [number, number, number, number];

/** What a bundle claims of a page (from 1): words cut out of the members page, `words` of them from number `start` (from 0); the picture with that number (from 0) taken out, or painted over in these areas; or a page with no word. */
export type Cut = { page: number; start: number; words: number } | { page: number; picture: number; painted?: Area[] } | { page: number; noWords: true };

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

/** Ranges first, by their start, then pictures by their number, then noWords: the order the hash is taken in. */
const order = (cut: Cut): number => ('words' in cut ? cut.start : 'picture' in cut ? MAX_WORDS + 1 + cut.picture : Infinity);

export function parseCuts(value: unknown): Cut[] {
  if (!Array.isArray(value)) throw new LoadError('cuts must be a list');
  if (value.length > MAX_CUTS) throw new LoadError(`a bundle holds at most ${MAX_CUTS} cuts`);
  const cuts = value.map((entry, n): Cut => {
    const where = `cuts[${n}]`;
    const json = object(entry, where);
    const said = (['picture', 'noWords'] as const).find((key) => Object.hasOwn(json, key));
    known(json, where, said === undefined ? ['page', 'start', 'words'] : ['page', said, ...(said === 'picture' ? ['painted'] : [])]);
    const page = wholeNumber(own(json, 'page'), `${where}.page`, MAX_PAGE);
    if (said === undefined) return { page, start: wholeNumber(own(json, 'start'), `${where}.start`, MAX_WORDS, 0), words: wholeNumber(own(json, 'words'), `${where}.words`, MAX_WORDS) };
    if (said === 'picture') {
      const picture = wholeNumber(json[said], `${where}.picture`, MAX_WORDS, 0);
      return Object.hasOwn(json, 'painted') ? { page, picture, painted: areasOf(json['painted'], `${where}.painted`) } : { page, picture };
    }
    if (json[said] !== true) throw new LoadError(`${where}.noWords must be true`);
    return { page, noWords: true };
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

function areasOf(value: unknown, where: string): Area[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_AREAS) throw new LoadError(`${where} must be a list of 1 to ${MAX_AREAS} areas`);
  return value.map((area: unknown, n) => {
    if (!Array.isArray(area) || area.length !== 4) throw new LoadError(`${where}[${n}] must be four numbers: x0, y0, x1, y1`);
    const [x0, y0, x1, y1] = area.map((at: unknown) => wholeNumber(at, `${where}[${n}]`, MAX_WORDS, 0)) as [number, number, number, number];
    if (x0 >= x1 || y0 >= y1) throw new LoadError(`${where}[${n}] is empty`);
    return [x0, y0, x1, y1];
  });
}

const sortedCuts = (cuts: readonly Cut[]): Cut[] => [...cuts].sort((a, b) => a.page - b.page || (order(a) < order(b) ? -1 : 1));

/** The cuts' hash, as they are approved: SHA-256 of the canonical JSON of the cuts, by page, then ranges by start, picture, noWords. */
export const cutsSha256 = (cuts: readonly Cut[]): string => createHash('sha256').update(canonicalJson({ v: 1, cuts: sortedCuts(cuts) })).digest('hex');

/** How many cuts there are of each kind. */
export function countCuts(cuts: readonly Cut[]): { ranges: number; pictures: number; painted: number; noWords: number } {
  const painted = cuts.filter((cut) => 'picture' in cut && cut.painted !== undefined).length;
  const pictures = cuts.filter((cut) => 'picture' in cut).length - painted;
  const noWords = cuts.filter((cut) => 'noWords' in cut).length;
  return { ranges: cuts.length - pictures - painted - noWords, pictures, painted, noWords };
}

/** A letter, digit or mark, or a glyph with no text of its own (unreadable.ts): that one is never passed over. */
const inWord = (c: PageChar): boolean => c.unmapped === true || isUnreadable(c.text) || /[\p{L}\p{M}\p{N}]/u.test(c.text.normalize('NFKC'));

interface PageWords {
  chars: readonly PageChar[];
  /** Each word's characters, by their places in `chars`. */
  words: number[][];
  pictures: Array<{ box: Box; sha256: string; size: string }>;
  /** A picture's pixels, by its place in `pictures`; null when they cannot be read. */
  pixels: (n: number) => ReturnType<Page['picturePixels']>;
  /** Whether this picture has a mask of any kind, or the page has one that size with a mask. */
  masked: (n: number) => boolean;
  /** Page.unevenArea, apart from the page's words. */
  uneven: (n: number, size: { width: number; height: number }, areas: readonly Area[]) => number | null;
}

function wordsIn(chars: readonly PageChar[]): number[][] {
  const words: number[][] = [];
  let last = -2;
  chars.forEach((c, i) => {
    if (!inWord(c)) return;
    if (last === i - 1) words.at(-1)?.push(i);
    else words.push([i]);
    last = i;
  });
  return words;
}

const textOf = ({ chars }: PageWords, word: readonly number[]): string => word.map((i) => chars[i]?.text).join('').normalize('NFKC').toLowerCase();

/** A character's box and a point around it, for what of its ink reaches over. */
const grown = ({ left, right, bottom, top }: Box): Box => ({ left: left - 1, right: right + 1, bottom: bottom - 1, top: top + 1 });

/** On a page that sets a soft mask for whatever is drawn after it, or has a picture in an annotation: every picture there counts as masked. */
const ANY_SIZE = 'any';

/** Every stream an annotation's appearance names: one for each way it can look (normal, rolled over, pressed) and for each state of that. */
function eachStream(looks: PDFObject | undefined, take: (stream: PDFStream) => void): void {
  if (looks instanceof PDFStream) take(looks);
  else if (looks instanceof PDFDict) for (const name of looks.keys()) eachStream(looks.lookup(name), take);
}

/** For each page, the sizes of its pictures, in its forms at any depth too, that have a soft mask (in a JPEG 2000 file too), a mask or a colour key, or ANY_SIZE. A stencil is known by Page.isStencil. */
export async function maskedSizes(bytes: Uint8Array): Promise<Array<Set<string>>> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  return doc.getPages().map((page) => {
    const sizes = new Set<string>();
    /** Looks through what these resources name, and says whether a picture is among them. */
    const look = (resources: PDFObject | undefined, seen = new Set<PDFObject>()): boolean => {
      if (!(resources instanceof PDFDict)) return false;
      const states = resources.lookup(PDFName.of('ExtGState'));
      if (states instanceof PDFDict && states.keys().some((name) => { const state = states.lookup(name); return state instanceof PDFDict && state.has(PDFName.of('SMask')) && state.lookup(PDFName.of('SMask')) !== PDFName.of('None'); })) sizes.add(ANY_SIZE);
      const names = resources.lookup(PDFName.of('XObject'));
      if (!(names instanceof PDFDict)) return false;
      let found = false;
      for (const [name] of names.entries()) {
        const drawn = names.lookup(name);
        if (!(drawn instanceof PDFStream) || seen.has(drawn)) continue;
        seen.add(drawn);
        const { dict } = drawn;
        if (dict.lookup(PDFName.of('Subtype')) === PDFName.of('Form')) {
          if (look(dict.lookup(PDFName.of('Resources')), seen)) found = true;
          continue;
        }
        found = true;
        if (['SMask', 'Mask'].some((key) => dict.has(PDFName.of(key))) || String(dict.lookup(PDFName.of('SMaskInData')) ?? 0) !== '0') sizes.add(`${String(dict.lookup(PDFName.of('Width')))}x${String(dict.lookup(PDFName.of('Height')))}`);
      }
      return found;
    };
    look(page.node.Resources());
    // An annotation is drawn into the page as it is read, and its pictures are the page's then. One that holds any is enough.
    const notes = page.node.Annots();
    for (let n = 0; n < (notes?.size() ?? 0); n++) {
      const note = notes?.lookup(n);
      const looks = note instanceof PDFDict ? note.lookup(PDFName.of('AP')) : undefined;
      // Each on its own: the page may name the same picture among its own.
      eachStream(looks, (drawn) => {
        if (look(drawn.dict.lookup(PDFName.of('Resources')))) sizes.add(ANY_SIZE);
      });
    }
    return sizes;
  });
}

/** An open PDF, read a page at a time. */
class Pages {
  private constructor(
    private readonly doc: Document,
    readonly audience: string,
  ) {}

  /** For each page, the sizes ("96x48") of its pictures that have a soft mask, a mask or a colour key; see findMasks. */
  private masks: Array<Set<string>> | undefined;

  static async open(bytes: Uint8Array, audience: string): Promise<Pages> {
    const doc = Document.open(await pdfium(), bytes);
    if (doc === null) throw new LoadError(`the ${audience} PDF cannot be opened`);
    const pages = new Pages(doc, audience);
    const broken = Array.from({ length: Math.max(1, doc.pageCount) }, (_, index) => index).find((index) => index >= doc.pageCount || !doc.page(index, (page) => page.handle !== 0));
    if (broken === undefined) return pages;
    doc.close();
    throw new LoadError(`page ${broken + 1} of the ${audience} PDF cannot be opened`);
  }

  /** Looks for masks in the file itself, since PDFium names none. A file that cannot be read so has no answer, and every picture counts as masked. */
  async findMasks(bytes: Uint8Array): Promise<void> {
    this.masks = await maskedSizes(bytes).catch(() => undefined);
  }

  /** The first page (from 1) that draws a picture with this content, and its number there. */
  placeOf(sha256: string): { page: number; picture: number } | undefined {
    this.drawn ??= Array.from({ length: this.count }, (_, index) => this.read(index).pictures.map((picture, n) => ({ sha256: picture.sha256, page: index + 1, picture: n }))).flat();
    return this.drawn.find((place) => place.sha256 === sha256);
  }
  private drawn: Array<{ sha256: string; page: number; picture: number }> | undefined;

  get count(): number {
    return this.doc.pageCount;
  }

  /** The page (from 0), annotations and form fields drawn in, as the marks and the redaction read it. */
  read(index: number): PageWords {
    this.doc.flatten(index);
    return this.doc.page(index, (page) => {
      const { chars } = page.chars();
      return {
        chars,
        words: wordsIn(chars),
        pictures: page.pictureContents(),
        pixels: (n) => this.doc.page(index, (again) => again.picturePixels(n)),
        masked: (n) => this.doc.page(index, (again) => {
          const size = again.picturePixels(n);
          return size === null || again.isStencil(n) || this.masks === undefined || [`${size.width}x${size.height}`, ANY_SIZE].some((key) => this.masks?.[index]?.has(key) !== false);
        }),
        uneven: (n, size, areas) => this.doc.page(index, (again) => again.unevenArea(n, size, areas, chars.flatMap((c) => (c.box === null ? [] : [grown(c.box)])), SAME_PIXEL)),
      };
    });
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

/** A page as a cut counts it: the place of a word or a picture in its list is its number. */
export interface PlacedPage {
  words: PlacedWord[];
  pictures: Array<{ box: Box }>;
}

/** Every page's words and pictures in the server's order: for whoever makes a bundle, so that its cuts count as the loader does. */
export async function readPages(pdf: Uint8Array): Promise<PlacedPage[]> {
  const pages = await Pages.open(pdf, 'given');
  try {
    return Array.from({ length: pages.count }, (_, index) => {
      const page = pages.read(index);
      return {
        words: page.words.map((word) => ({ text: textOf(page, word), box: hull(word.flatMap((i) => page.chars[i]?.box ?? [])) })),
        pictures: page.pictures.map(({ box }) => ({ box })),
      };
    });
  } finally {
    pages.close();
  }
}

export const NO_WORDS = 'none';

/** A SHA-256 of the words of every page, whatever their order on it: the same for two PDFs with the same words. NO_WORDS for a PDF with none, which says nothing of what it is. */
function wordsSha256(pages: ReadonlyArray<readonly string[]>): string {
  return pages.some((words) => words.length > 0) ? createHash('sha256').update(canonicalJson({ v: 1, pages: pages.map((words) => [...words].sort()) })).digest('hex') : NO_WORDS;
}

/** wordsSha256 of a stored original; NO_WORDS when it does not open. */
export async function wordsOfOriginal(pdf: Uint8Array): Promise<string> {
  const pages = await readPages(pdf).catch(() => []);
  return wordsSha256(pages.map(({ words }) => words.map((word) => word.text)));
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

/** One page of both files: the public one is the members one without what was claimed. Returns how many of the cutting tool's lines it has, and what became of its pictures. */
function comparePage(page: number, full: PageWords, shown: PageWords, claims: Claimed, quotes: readonly string[], placeOf: PlaceOf): { captions: number; pictures: PageClaims } {
  const { words: claimed } = claims;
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
  return { captions: captions.length, pictures: comparePictures(page, full, shown, claims, placeOf) };
}

/** The public page's pictures are the members page's without the claimed ones, each painted one with its new picture in its place. */
function comparePictures(page: number, full: PageWords, shown: PageWords, { pictures, painted, noWords }: Claimed, placeOf: PlaceOf): PageClaims {
  const sizes = (of: PageWords): string[] => of.pictures.map((picture) => picture.size);
  const claims: PageClaims = { members: sizes(full), public: sizes(shown), claimed: new Set([...pictures, ...painted.keys()]), fresh: new Set() };
  const digests = (of: PageWords): string[] => of.pictures.map((picture) => picture.sha256);
  const gone = new Set(digests(full).filter((_digest, n) => pictures.has(n) || painted.has(n)));
  const kept = digests(shown).filter((digest) => gone.has(digest)).length;
  if (kept > 0) throw new LoadError(`page ${page} of the public PDF still has ${some(kept, 'picture')} claimed as cut`);
  // One scan for another: only where the pages are nothing else, and a person has looked at them (noWords).
  if (noWords && full.words.length === 0 && full.pictures.length === 1 && shown.pictures.length === 1 && gone.size === 0) return full.pictures[0]?.sha256 === shown.pictures[0]?.sha256 ? claims : { ...claims, claimed: new Set([0]), fresh: new Set([0]) };
  // Each picture that stays takes one like it off the public page's list; what is left there is new.
  const fresh = digests(shown).map((digest, n) => ({ digest, n }));
  let lost = 0;
  for (const digest of digests(full).filter((_digest, n) => !pictures.has(n) && !painted.has(n))) {
    const at = fresh.findIndex((picture) => picture.digest === digest);
    if (at < 0) lost++;
    else fresh.splice(at, 1);
  }
  for (const [n, { cut, areas }] of painted) {
    if (full.masked(n)) throw new LoadError(`cuts[${cut}]: picture ${n} of page ${page} has a mask, or cannot be told from one that has: take it out whole`);
    const still = placeOf(digests(full)[n] as string);
    if (still !== undefined) throw new LoadError(`cuts[${cut}]: picture ${n} of page ${page}, claimed as painted over, still stands unpainted in the public PDF: picture ${still.picture} of page ${still.page}`);
    const said = fresh.map((picture) =>
      shown.masked(picture.n) ? 'the new picture has a mask, or cannot be told from one that has' : paintedOver(full.pixels(n), shown.pixels(picture.n), areas) || paintSeen(picture.n, shown, areas),
    );
    const at = said.indexOf('');
    if (at < 0) throw new LoadError(`cuts[${cut}]: page ${page} of the public PDF has no picture painted so: ${said[0] ?? 'it has no new picture'}`);
    claims.fresh.add((fresh[at] as { n: number }).n);
    fresh.splice(at, 1);
  }
  if (fresh.length > 0) throw new LoadError(`page ${page} of the public PDF has ${some(fresh.length, 'picture')} that the members page does not have`);
  if (lost > 0) throw new LoadError(`page ${page} of the public PDF lacks ${some(lost, 'picture')} of the members page that no cut claims`);
  return claims;
}

/** Pages.placeOf, of the public file. */
type PlaceOf = Pages['placeOf'];

/** Whether the paint is what the page shows: '' when it is, else what is wrong. */
function paintSeen(n: number, shown: PageWords, areas: readonly Area[]): string {
  const { width, height } = shown.pixels(n) as NonNullable<Pixels>;
  const uneven = shown.uneven(n, { width, height }, areas);
  if (uneven === null) return 'the page cannot be drawn to look at it';
  return uneven < 0 ? '' : `area ${uneven} is not one colour on the page as it is drawn`;
}

type Pixels = ReturnType<Page['picturePixels']>;

/** Whether `after` is `before` painted over in exactly these areas, each in one colour: '' when it is, else what is wrong. */
function paintedOver(before: Pixels, after: Pixels, areas: readonly Area[]): string {
  if (before === null || after === null) return 'a picture cannot be decoded';
  const { width, height } = before;
  if (after.width !== width || after.height !== height) return `the new picture is ${after.width} by ${after.height} pixels, not ${width} by ${height}`;
  const covered = new Uint8Array(width * height);
  for (const [k, [x0, y0, x1, y1]] of areas.entries()) {
    if (x1 > width || y1 > height) return `area ${k} goes past its ${width} by ${height} pixels`;
    let changed = false;
    const [least, most] = [[255, 255, 255, 255], [0, 0, 0, 0]];
    for (let y = y0; y < y1; y++) {
      covered.fill(1, y * width + x0, y * width + x1);
      for (let at = (y * width + x0) * 4; at < (y * width + x1) * 4; at++) {
        const value = after.rgba[at] as number;
        least[at % 4] = Math.min(least[at % 4] as number, value);
        most[at % 4] = Math.max(most[at % 4] as number, value);
        changed ||= Math.abs(value - (before.rgba[at] as number)) > SAME_PIXEL;
      }
    }
    if (most.some((value, channel) => value - (least[channel] as number) > SAME_COLOUR)) return `area ${k} is not one colour`;
    if (!changed) return `area ${k} is as it was before`;
  }
  for (let at = 0; at < before.rgba.length; at++) {
    if (covered[at >> 2] === 0 && Math.abs((before.rgba[at] as number) - (after.rgba[at] as number)) > SAME_PIXEL) return 'it differs outside the claimed areas';
  }
  return '';
}

/** What the bundle claims of one page: the numbers of the words and pictures cut, the pictures painted over with the place of that cut in the list, and whether it says that the page has no word. */
interface Claimed {
  words: Set<number>;
  pictures: Set<number>;
  painted: Map<number, { cut: number; areas: readonly Area[] }>;
  noWords: boolean;
}

/** What is claimed on this page. A claim that is not true of the page is refused. */
function claimedOn(page: number, cuts: readonly Cut[], full: PageWords, shown: PageWords): Claimed {
  const claimed: Claimed = { words: new Set(), pictures: new Set(), painted: new Map(), noWords: false };
  for (const [n, cut] of cuts.entries()) {
    if (cut.page !== page) continue;
    if ('words' in cut) {
      const end = cut.start + cut.words;
      if (end > full.words.length) throw new LoadError(`cuts[${n}]: page ${page} of the members PDF has ${some(full.words.length, 'word')}, and the cut goes to word ${end}`);
      for (let word = cut.start; word < end; word++) claimed.words.add(word);
    } else if ('picture' in cut) {
      if (cut.picture >= full.pictures.length) throw new LoadError(`cuts[${n}]: page ${page} of the members PDF has ${some(full.pictures.length, 'picture')}, and none with number ${cut.picture}`);
      if (cut.painted === undefined) claimed.pictures.add(cut.picture);
      else claimed.painted.set(cut.picture, { cut: n, areas: cut.painted });
    } else {
      if (full.words.length > 0 && shown.words.length > 0) throw new LoadError(`cuts[${n}]: page ${page} has words in both PDFs`);
      claimed.noWords = true;
    }
  }
  if (!claimed.noWords && (full.words.length === 0 || shown.words.length === 0)) throw new LoadError(`page ${page} has no word in one of the PDFs, and no cut says so (noWords)`);
  return claimed;
}

/** Each file's wordsSha256, by which it is known again under another address however it was saved. */
export interface WordsRead {
  public?: string;
  members?: string;
}

/** Refuses a bundle whose PDFs are not what it says of them (see the header), and gives what was read. Nothing here touches the database. */
export async function checkFiles({ pdfs, cuts = [], marks, approval }: Files): Promise<WordsRead> {
  const members = await Pages.open(pdfs.members, 'members');
  let shown: Pages | undefined;
  try {
    const texts = (page: PageWords): string[] => page.words.map((word) => textOf(page, word));
    if (pdfs.public === undefined) return { members: wordsSha256(Array.from({ length: members.count }, (_, index) => texts(members.read(index)))) };
    shown = await Pages.open(pdfs.public, 'public');
    if (shown.count !== members.count) throw new LoadError(`the public PDF has ${some(shown.count, 'page')} and the members PDF ${members.count}`);
    const beyond = cuts.findIndex((cut) => cut.page > members.count);
    if (beyond >= 0) throw new LoadError(`cuts[${beyond}]: the members PDF has no page ${cuts[beyond]?.page}`);
    const quotes = marks.map((mark) => mark.quote);
    if (countCuts(cuts).painted > 0) await Promise.all([members.findMasks(pdfs.members), shown.findMasks(pdfs.public)]);
    const placeOf = shown.placeOf.bind(shown);
    let captions = 0;
    const pictures: PageClaims[] = [];
    const read: { public: string[][]; members: string[][] } = { public: [], members: [] };
    for (let index = 0; index < members.count; index++) {
      const full = members.read(index);
      const publicPage = shown.read(index);
      const compared = comparePage(index + 1, full, publicPage, claimedOn(index + 1, cuts, full, publicPage), quotes, placeOf);
      captions += compared.captions;
      pictures.push(compared.pictures);
      read.members.push(texts(full));
      read.public.push(texts(publicPage));
    }
    if (captions !== (approval.captions ?? 0)) throw new LoadError(`lines of the cutting tool in the public PDF: approved ${approval.captions ?? 0}, found ${captions}`);
    // One PDF for both stores what it stores.
    if (!Buffer.from(pdfs.public).equals(pdfs.members)) await checkStored({ public: pdfs.public, members: pdfs.members }, pictures);
    return { public: wordsSha256(read.public), members: wordsSha256(read.members) };
  } finally {
    members.close();
    shown?.close();
  }
}
