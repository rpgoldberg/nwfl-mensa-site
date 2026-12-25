// ============================================================================
// NEWS-RENDER R0: what the renderer accepts, and the data it hands the
// template (render/issue.typ).
//
// The input is `issue-render/1`, R0's skeleton fields; R1 builds it from the
// edition through the audience lens (PR2a's export). R3a: every piece, standing
// box and table carries its place (section, position; a piece and a box their
// size), and the figures (treasurer, membership) are refused in a public input
// (D5: members only). It is validated to the
// field: exactly the fields named here, each of its type and within its cap,
// or the render is refused (RenderInputError names where, never what). Every
// body tree is rebuilt by the site's own normaliser (content/tree.ts), so a
// node it cannot vouch for becomes the bare placeholder.
//
// Then, on the way to the template:
//   - every printed string is normalised (content/controls.ts, item 1) and every
//     character no shipped font draws becomes a visible [U+XXXX] marker,
//     named in a glyph-missing warning (fonts.ts, item 10);
//   - an image is drawn only when its id is a uuid the caller gave as PNG
//     bytes within the cap, AND the piece (or standing page, or puzzle) whose
//     tree names it lists it in its own `pictures` (R5a, PIC-PER-PIECE: a
//     picture is drawn only where its owning piece names it; none listed, none
//     drawn); any other image node is dropped before the template sees it,
//     with an image-refused warning (item 3). The template checks the id
//     against the list again, and builds the path itself;
//   - a word over LONG_WORD characters is counted in a long-word warning; the
//     template gives it break opportunities, so nothing is lost (item 11);
//   - a link points at its percent-encoded form, https: or mailto: only, and
//     an event url prints through forPrint like any text (S2);
//   - quotes nested past MAX_QUOTE_DEPTH join their parent, with a
//     quote-depth warning (S3).
// A warning names a code, a count and at most code points: never text.
// Preparing counts inside the render's wall time: past its deadline it stops
// with RenderLimitError (S1).
// ============================================================================
import { type Block, type Inline, type Tree, normalizeTree, withoutOldLinks } from '../content/tree.js';
import type { Coverage } from './fonts.js';
import { normaliseText } from '../content/controls.js';
import { isOldSiteUrl } from '../links/old-site.js';
import { THEME } from './theme.js';

export const SCHEMA = 'issue-render/1';
/** A word longer than this many characters is broken by the template (issue.typ brk) and warned about. */
export const LONG_WORD = 24;
export const MAX_STRING = 100_000;
/**
 * S4: a title Typst sets as a heading (the H1, a box's repeating header) keeps the cap its stored column
 * has (edition and office titles 120, a content version's title 200): a 5,000-character box title does
 * not fit a repeating header and Typst drops it, and a 100,000-character H1 runs past the memory limit.
 */
export const MAX_EDITION_TITLE = 120;
export const MAX_BOX_TITLE = 200;
export const MAX_EVENTS = 20_000;
export const MAX_ITEMS = 1_000;
export const MAX_IMAGES = 64;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Typst stops at 15 nested quotes (its show rule depth); past 12, a quote's blocks join its parent's (S3). */
export const MAX_QUOTE_DEPTH = 12;
const MAX_LISTED_GLYPHS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** An edition's sections (0038), in print order; a standing box's are the cover and the back (R3a LAYOUT-RENDER). */
const SECTIONS = ['cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler'] as const;
const STANDING_SECTIONS = ['cover', 'back'] as const;
const SIZES = ['small', 'normal', 'large'] as const;
/** A place's position: the Editor's 1-999, an unplaced piece's 1000 on, the tables' 2000 on (issue-input.ts). */
export const MAX_POSITION = 9999;
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/** How many characters prepareIssue handles between two looks at the clock. */
const CLOCK_EVERY = 4096;

/** Preparing the input took the render's wall time (S1): the render is refused as `limit`. */
export class RenderLimitError extends Error {
  override readonly name = 'RenderLimitError';
  constructor() {
    super('preparing the input took the wall time');
  }
}

/** The input does not have the shape issue-render/1 names. The message says where, never what. */
export class RenderInputError extends Error {
  override readonly name = 'RenderInputError';
  constructor(where: string) {
    super(`issue-render input refused at ${where}`);
  }
}

export type WarningCode = 'glyph-missing' | 'image-refused' | 'long-word' | 'quote-depth';
export interface RenderWarning {
  code: WarningCode;
  count: number;
  /** glyph-missing only: the code points, at most 20, then "...". */
  detail?: string;
}

export interface RenderImage {
  id: string;
  bytes: Uint8Array;
}

export interface Prepared {
  /** What the template reads as /issue.json. */
  data: Record<string, unknown>;
  /** The images it may draw, by id: written to img/<id>.png. */
  images: Map<string, Uint8Array>;
  warnings: RenderWarning[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads one object to the field: each `fields` key once, nothing else. */
function fieldsOf(value: unknown, at: string, fields: readonly string[]): Json {
  if (!isObject(value)) throw new RenderInputError(at);
  // N4: at most a key's first 64 characters are named (a key over the reply's detail cap made it unreadable).
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new RenderInputError(`${at}.${key.slice(0, 64)}`);
  return value;
}
function str(value: unknown, at: string, max = MAX_STRING): string {
  if (typeof value !== 'string' || value.length > max) throw new RenderInputError(at);
  return value;
}
/**
 * A title under its stored cap, counted as the database counts it (Postgres length(): code points, so an emoji is one
 * character, not its two UTF-16 units). A code point is one or two units, so past twice the cap in units it is over
 * without counting, and within the cap it is under.
 */
function title(value: unknown, at: string, max: number): string {
  const s = str(value, at, 2 * max);
  if (s.length > max && [...s].length > max) throw new RenderInputError(at);
  return s;
}
function int(value: unknown, at: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new RenderInputError(at);
  return value;
}
function list<T>(value: unknown, at: string, max: number, each: (item: unknown, at: string) => T): T[] {
  if (!Array.isArray(value) || value.length > max) throw new RenderInputError(at);
  return value.map((item, i) => each(item, `${at}[${i}]`));
}
function oneOf<T extends string>(value: unknown, at: string, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw new RenderInputError(at);
  return value as T;
}
function date(value: unknown, at: string): string {
  const s = str(value, at);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const parsed = match ? new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))) : null;
  if (parsed === null || parsed.toISOString().slice(0, 10) !== s) throw new RenderInputError(at);
  return s;
}
const nullable = <T>(value: unknown, read: (value: unknown) => T): T | null => (value === null || value === undefined ? null : read(value));

/** What the walk collects while it prepares. */
interface Collect {
  coverage: Coverage;
  /** Counts characters handled, and throws RenderLimitError past the deadline (checked every CLOCK_EVERY). */
  tick: (characters: number) => void;
  missing: Set<number>;
  longWords: number;
  refusedImages: number;
  flattenedQuotes: number;
  accepted: ReadonlySet<string>;
}

/**
 * Normalised, then every character no font draws marked: the printed form of a stored string (item 1's
 * "defined normalisation"). Built as a list of pieces joined once (S1: appending to one string per
 * character left V8 a rope of millions of nodes). `tick` is told of each cluster handled.
 */
export function forPrint(coverage: Coverage, text: string, missing?: Set<number>, tick: (characters: number) => void = () => {}): string {
  // Composed (NFC): Typst 0.15.1 can write a cluster's text twice in the PDF's text layer when one font
  // draws a letter and two or more marks glyph by glyph; composing leaves fewer such clusters.
  const normal = normaliseText(text).normalize('NFC');
  tick(normal.length);
  const gaps = new Set(coverage.missing(normal));
  if (gaps.size === 0) return normal;
  for (const cp of gaps) missing?.add(cp);
  const out: string[] = [];
  for (const { segment } of GRAPHEMES.segment(normal)) {
    tick(segment.length);
    if (!coverage.missing(segment).length) {
      out.push(segment);
      continue;
    }
    // A cluster holding a missing character: what comes before the first missing one is printed, and
    // from there each character is a marker, so no mark is left to sit on a marker's bracket; its
    // joiners and variation selectors go (a joiner between two markers would join their brackets).
    let marking = false;
    for (const ch of segment) {
      const cp = ch.codePointAt(0) as number;
      marking ||= gaps.has(cp);
      if (IGNORABLE.test(ch)) continue;
      out.push(marking ? `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]` : ch);
    }
  }
  return out.join('');
}

function printed(c: Collect, text: string): string {
  for (const word of text.split(/\s+/u)) if ([...word].length > LONG_WORD) c.longWords++;
  return forPrint(c.coverage, text, c.missing, c.tick);
}

/**
 * How deep dropImages walks a tree's JSON (N5): far past what the tree normaliser keeps (MAX_DEPTH 24
 * nodes, at most 3 levels of JSON each), short of the stack.
 */
const MAX_JSON_DEPTH = 100;

/**
 * Drops, before the tree normaliser sees them, the image nodes whose id is not an accepted image (item 3) or not one
 * of the pictures the tree's own piece lists (`owned`, PIC-PER-PIECE).
 */
function dropImages(c: Collect, value: unknown, at: string, owned: ReadonlySet<string>, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) throw new RenderInputError(at);
  if (Array.isArray(value)) {
    return value
      .filter((item) => {
        if (!isObject(item) || item['type'] !== 'image') return true;
        if (typeof item['fileId'] === 'string' && c.accepted.has(item['fileId']) && owned.has(item['fileId'])) return true;
        c.refusedImages++;
        return false;
      })
      .map((item) => dropImages(c, item, at, owned, depth + 1));
  }
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, dropImages(c, inner, at, owned, depth + 1)]));
  return value;
}

const LINK_SCHEMES = ['https:', 'mailto:'] as const;

/**
 * What a link points at (S2): the WHATWG form of `href` (non-ASCII, controls and bidi characters
 * percent-encoded, a host in punycode) when it parses as one of `schemes` and is printable ASCII
 * throughout; otherwise '', and nothing is linked.
 */
export function linkTarget(href: string, schemes: readonly string[] = LINK_SCHEMES): string {
  if (href !== href.trim()) return '';
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return '';
  }
  return schemes.includes(url.protocol) && /^[\x21-\x7e]+$/.test(url.href) ? url.href : '';
}

function printInline(c: Collect, node: Inline): Inline {
  switch (node.type) {
    case 'text':
      return { ...node, text: printed(c, node.text) };
    case 'link':
      return { ...node, href: linkTarget(node.href), children: node.children.map((child) => printInline(c, child)) };
    case 'members':
      return { ...node, children: node.children.map((child) => printInline(c, child)) };
    default:
      return node;
  }
}

/** A block as printed; a quote nested past MAX_QUOTE_DEPTH gives its blocks to its parent instead (S3). */
function printBlock(c: Collect, node: Block, quotes: number): Block[] {
  const all = (children: readonly Block[], depth: number): Block[] => children.flatMap((child) => printBlock(c, child, depth));
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return [{ ...node, children: withoutOldLinks(node.children).map((child) => printInline(c, child)) }];
    case 'list':
      return [{ ...node, items: node.items.map((item) => all(item, quotes)) }];
    case 'quote':
      if (quotes >= MAX_QUOTE_DEPTH) {
        c.flattenedQuotes++;
        return all(node.children, quotes);
      }
      return [{ ...node, children: all(node.children, quotes + 1) }];
    case 'members':
      return [{ ...node, children: all(node.children, quotes) }];
    case 'image':
      return [{ ...node, alt: normaliseText(node.alt) }];
    default:
      return [node];
  }
}

/** The pictures a piece owns (`pictures`, optional: none listed, none drawn), each a uuid. */
function owns(value: unknown, at: string): Set<string> {
  if (value === undefined) return new Set();
  return new Set(list(value, at, MAX_IMAGES, (id, where) => {
    const s = str(id, where, 36);
    if (!UUID.test(s)) throw new RenderInputError(where);
    return s;
  }));
}

function printTree(c: Collect, value: unknown, at: string, owned: ReadonlySet<string>): Tree {
  const tree = normalizeTree(dropImages(c, value, at, owned));
  return { blocks: tree.blocks.flatMap((block) => printBlock(c, block, 0)) };
}

function acceptImages(images: readonly RenderImage[]): Map<string, Uint8Array> {
  if (images.length > MAX_IMAGES) throw new RenderInputError('images');
  const out = new Map<string, Uint8Array>();
  for (const image of images) {
    const bytes = Buffer.from(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
    if (UUID.test(image.id) && bytes.length <= MAX_IMAGE_BYTES && bytes.subarray(0, 8).equals(PNG)) out.set(image.id, image.bytes);
  }
  return out;
}

export interface PrepareOptions {
  coverage: Coverage;
  images: readonly RenderImage[];
  /** When the render's wall time ends (ms on `now`'s clock); default: none. */
  deadline?: number;
  now?: () => number;
}

/** A tick that looks at the clock each time CLOCK_EVERY more characters are handled. */
function clockTick(deadline: number | undefined, now: () => number): (characters: number) => void {
  if (deadline === undefined) return () => {};
  let handled = 0;
  let next = 0;
  return (characters) => {
    handled += characters;
    if (handled < next) return;
    next = handled + CLOCK_EVERY;
    if (now() > deadline) throw new RenderLimitError();
  };
}

/** Validates the input and prepares the template's data. Throws RenderInputError, or RenderLimitError past the deadline. */
export function prepareIssue(input: unknown, options: PrepareOptions): Prepared {
  const accepted = acceptImages(options.images);
  const c: Collect = {
    coverage: options.coverage,
    tick: clockTick(options.deadline, options.now ?? Date.now),
    missing: new Set(),
    longWords: 0,
    refusedImages: 0,
    flattenedQuotes: 0,
    accepted: new Set(accepted.keys()),
  };
  const p = (value: unknown, at: string, max = MAX_STRING): string => printed(c, str(value, at, max));
  const t = (value: unknown, at: string, max: number): string => printed(c, title(value, at, max));
  const top = fieldsOf(input, '$', ['schema', 'audience', 'edition', 'standing', 'offices', 'pieces', 'treasurer', 'membership', 'events', 'puzzle', 'ballot']);
  if (top['schema'] !== SCHEMA) throw new RenderInputError('$.schema');
  const audience = oneOf(top['audience'], '$.audience', ['members', 'public'] as const);

  const e = fieldsOf(top['edition'], '$.edition', ['masthead', 'title', 'volume', 'issueNumber', 'calendarMonths', 'mastheadImage']);
  const mastheadImage = nullable(e['mastheadImage'], (v) => str(v, '$.edition.mastheadImage'));
  if (mastheadImage !== null && !c.accepted.has(mastheadImage)) c.refusedImages++;
  const edition = {
    masthead: t(e['masthead'], '$.edition.masthead', MAX_EDITION_TITLE),
    title: t(e['title'], '$.edition.title', MAX_EDITION_TITLE),
    // A proof before the volume and issue are set (A12): null, and the template says they are not set.
    volume: nullable(e['volume'], (v) => int(v, '$.edition.volume', 1, 999)),
    issueNumber: nullable(e['issueNumber'], (v) => int(v, '$.edition.issueNumber', 1, 99)),
    calendarMonths: list(e['calendarMonths'], '$.edition.calendarMonths', 3, (m, at) => {
      const month = fieldsOf(m, at, ['year', 'month']);
      return { year: int(month['year'], `${at}.year`, 2000, 2200), month: int(month['month'], `${at}.month`, 1, 12) };
    }),
    mastheadImage: mastheadImage !== null && c.accepted.has(mastheadImage) ? mastheadImage : null,
  };
  const position = (value: unknown, at: string): number => int(value, at, 1, MAX_POSITION);
  const standing = list(top['standing'], '$.standing', MAX_ITEMS, (x, at) => {
    const s = fieldsOf(x, at, ['section', 'position', 'size', 'tree', 'pictures']);
    return {
      section: oneOf(s['section'], `${at}.section`, STANDING_SECTIONS),
      position: position(s['position'], `${at}.position`),
      size: oneOf(s['size'], `${at}.size`, SIZES),
      tree: printTree(c, s['tree'], `${at}.tree`, owns(s['pictures'], `${at}.pictures`)),
    };
  });
  const offices = list(top['offices'], '$.offices', MAX_ITEMS, (o, at) => {
    const office = fieldsOf(o, at, ['title', 'holders']);
    return { title: p(office['title'], `${at}.title`), holders: list(office['holders'], `${at}.holders`, MAX_ITEMS, p) };
  });
  const pieces = list(top['pieces'], '$.pieces', MAX_ITEMS, (x, at) => {
    const piece = fieldsOf(x, at, ['section', 'position', 'size', 'title', 'outline', 'tree', 'pictures']);
    const outline = piece['outline'] ?? false;
    if (typeof outline !== 'boolean') throw new RenderInputError(`${at}.outline`);
    return {
      section: oneOf(piece['section'], `${at}.section`, SECTIONS),
      position: position(piece['position'], `${at}.position`),
      size: oneOf(piece['size'], `${at}.size`, SIZES),
      title: t(piece['title'], `${at}.title`, MAX_BOX_TITLE),
      outline,
      tree: printTree(c, piece['tree'], `${at}.tree`, owns(piece['pictures'], `${at}.pictures`)),
    };
  });
  // R3a: each table takes a section and a position like any piece.
  const treasurer = nullable(top['treasurer'], (t) => {
    const at = '$.treasurer';
    const r = fieldsOf(t, at, ['section', 'position', 'period', 'beginningCents', 'depositsCents', 'checksCents', 'endingCents']);
    const cents = (key: string): number => int(r[key], `${at}.${key}`, -1e13, 1e13);
    return {
      section: oneOf(r['section'], `${at}.section`, SECTIONS),
      position: position(r['position'], `${at}.position`),
      period: p(r['period'], `${at}.period`),
      beginningCents: cents('beginningCents'),
      depositsCents: cents('depositsCents'),
      checksCents: cents('checksCents'),
      endingCents: cents('endingCents'),
    };
  });
  const membership = nullable(top['membership'], (x) => {
    const at = '$.membership';
    const m = fieldsOf(x, at, ['section', 'position', 'period', 'entered', 'exited', 'total']);
    const count = (key: string): number => int(m[key], `${at}.${key}`, 0, 1e9);
    return {
      section: oneOf(m['section'], `${at}.section`, SECTIONS),
      position: position(m['position'], `${at}.position`),
      period: p(m['period'], `${at}.period`),
      entered: count('entered'),
      exited: count('exited'),
      total: count('total'),
    };
  });
  // D5: the figures print in the members copy only; a public input carrying one is refused, never printed.
  if (audience === 'public' && treasurer !== null) throw new RenderInputError('$.treasurer');
  if (audience === 'public' && membership !== null) throw new RenderInputError('$.membership');
  const events = list(top['events'], '$.events', MAX_EVENTS, (x, at) => {
    const ev = fieldsOf(x, at, ['date', 'time', 'title', 'venue', 'location', 'phone', 'url']);
    const given = linkTarget(str(ev['url'], `${at}.url`), ['https:']);
    // An address of the group's earlier site is never a link: it prints as text when no place is named, and else not at all.
    const old = isOldSiteUrl(given);
    const url = old ? '' : given;
    const printsUrl = old ? ev['venue'] === '' && ev['location'] === '' : url !== '';
    return {
      date: date(ev['date'], `${at}.date`),
      time: p(ev['time'], `${at}.time`),
      title: p(ev['title'], `${at}.title`),
      venue: p(ev['venue'], `${at}.venue`),
      location: p(ev['location'], `${at}.location`),
      phone: p(ev['phone'], `${at}.phone`),
      // The link goes to the encoded form; what prints is the url as stored, through forPrint (S2). A url
      // is long by nature: the template breaks it like any long word, without a long-word warning.
      url,
      urlText: !printsUrl ? '' : forPrint(c.coverage, ev['url'] as string, c.missing, c.tick),
    };
  });
  const puzzle = nullable(top['puzzle'], (x) => {
    const p = fieldsOf(x, '$.puzzle', ['tree', 'pictures']);
    return { tree: printTree(c, p['tree'], '$.puzzle.tree', owns(p['pictures'], '$.puzzle.pictures')) };
  });
  const ballot = nullable(top['ballot'], (x) => {
    const b = fieldsOf(x, '$.ballot', ['title', 'rows']);
    return {
      title: t(b['title'], '$.ballot.title', MAX_BOX_TITLE),
      rows: list(b['rows'], '$.ballot.rows', MAX_ITEMS, (r, at) => {
        const row = fieldsOf(r, at, ['position', 'name']);
        return { position: p(row['position'], `${at}.position`), name: p(row['name'], `${at}.name`) };
      }),
    };
  });

  const warnings: RenderWarning[] = [];
  if (c.missing.size > 0) {
    const listed = [...c.missing].sort((a, b) => a - b).map((cp) => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    warnings.push({ code: 'glyph-missing', count: listed.length, detail: listed.length > MAX_LISTED_GLYPHS ? `${listed.slice(0, MAX_LISTED_GLYPHS).join(' ')} ...` : listed.join(' ') });
  }
  if (c.refusedImages > 0) warnings.push({ code: 'image-refused', count: c.refusedImages });
  if (c.longWords > 0) warnings.push({ code: 'long-word', count: c.longWords });
  if (c.flattenedQuotes > 0) warnings.push({ code: 'quote-depth', count: c.flattenedQuotes });
  return {
    data: { schema: SCHEMA, audience, theme: THEME, images: [...accepted.keys()].sort(), edition, standing, offices, pieces, treasurer, membership, events, puzzle, ballot },
    images: accepted,
    warnings,
  };
}
