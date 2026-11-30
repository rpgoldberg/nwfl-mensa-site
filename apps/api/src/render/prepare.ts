// ============================================================================
// NEWS-RENDER R0: what the renderer accepts, and the data it hands the
// template (render/issue.typ).
//
// The input is `issue-render/1`, R0's skeleton fields; R1 builds it from the
// edition through the audience lens (PR2a's export). It is validated to the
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
//     bytes within the cap; any other image node is dropped before the
//     template sees it, with an image-refused warning (item 3). The template
//     checks the id against the list again, and builds the path itself;
//   - a word over LONG_WORD characters is counted in a long-word warning; the
//     template gives it break opportunities, so nothing is lost (item 11).
// A warning names a code, a count and at most code points: never text.
// ============================================================================
import { type Block, type Inline, type Tree, normalizeTree } from '../content/tree.js';
import type { Coverage } from './fonts.js';
import { normaliseText } from '../content/controls.js';
import { THEME } from './theme.js';

export const SCHEMA = 'issue-render/1';
/** A word longer than this many characters is broken by the template (issue.typ brk) and warned about. */
export const LONG_WORD = 24;
export const MAX_STRING = 100_000;
export const MAX_EVENTS = 20_000;
export const MAX_ITEMS = 1_000;
export const MAX_IMAGES = 64;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_LISTED_GLYPHS = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SLOTS = ['front', 'column', 'general', 'end'] as const;
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/** The input does not have the shape issue-render/1 names. The message says where, never what. */
export class RenderInputError extends Error {
  override readonly name = 'RenderInputError';
  constructor(where: string) {
    super(`issue-render input refused at ${where}`);
  }
}

export type WarningCode = 'glyph-missing' | 'image-refused' | 'long-word';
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
  for (const key of Object.keys(value)) if (!fields.includes(key)) throw new RenderInputError(`${at}.${key}`);
  return value;
}
function str(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.length > MAX_STRING) throw new RenderInputError(at);
  return value;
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
  missing: Set<number>;
  longWords: number;
  refusedImages: number;
  accepted: ReadonlySet<string>;
}

/** Normalised, then every character no font draws marked: the printed form of a stored string (item 1's "defined normalisation"). */
export function forPrint(coverage: Coverage, text: string, missing?: Set<number>): string {
  const normal = normaliseText(text);
  const gaps = new Set(coverage.missing(normal));
  if (gaps.size === 0) return normal;
  for (const cp of gaps) missing?.add(cp);
  let out = '';
  for (const { segment } of GRAPHEMES.segment(normal)) {
    if (!coverage.missing(segment).length) {
      out += segment;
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
      out += marking ? `[U+${cp.toString(16).toUpperCase().padStart(4, '0')}]` : ch;
    }
  }
  return out;
}

function printed(c: Collect, text: string): string {
  for (const word of text.split(/\s+/u)) if ([...word].length > LONG_WORD) c.longWords++;
  return forPrint(c.coverage, text, c.missing);
}

/** Drops, before the tree normaliser sees them, the image nodes whose id is not an accepted image (item 3). */
function dropImages(c: Collect, value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => {
        if (!isObject(item) || item['type'] !== 'image') return true;
        if (typeof item['fileId'] === 'string' && c.accepted.has(item['fileId'])) return true;
        c.refusedImages++;
        return false;
      })
      .map((item) => dropImages(c, item));
  }
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, dropImages(c, inner)]));
  return value;
}

function printInline(c: Collect, node: Inline): Inline {
  switch (node.type) {
    case 'text':
      return { ...node, text: printed(c, node.text) };
    case 'link':
    case 'members':
      return { ...node, children: node.children.map((child) => printInline(c, child)) };
    default:
      return node;
  }
}

function printBlock(c: Collect, node: Block): Block {
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return { ...node, children: node.children.map((child) => printInline(c, child)) };
    case 'list':
      return { ...node, items: node.items.map((item) => item.map((child) => printBlock(c, child))) };
    case 'quote':
    case 'members':
      return { ...node, children: node.children.map((child) => printBlock(c, child)) };
    case 'image':
      return { ...node, alt: normaliseText(node.alt) };
    default:
      return node;
  }
}

function printTree(c: Collect, value: unknown): Tree {
  const tree = normalizeTree(dropImages(c, value));
  return { blocks: tree.blocks.map((block) => printBlock(c, block)) };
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

/** Validates the input and prepares the template's data. Throws RenderInputError. */
export function prepareIssue(input: unknown, options: { coverage: Coverage; images: readonly RenderImage[] }): Prepared {
  const accepted = acceptImages(options.images);
  const c: Collect = { coverage: options.coverage, missing: new Set(), longWords: 0, refusedImages: 0, accepted: new Set(accepted.keys()) };
  const p = (value: unknown, at: string): string => printed(c, str(value, at));
  const top = fieldsOf(input, '$', ['schema', 'audience', 'edition', 'standing', 'offices', 'pieces', 'treasurer', 'events', 'puzzle', 'ballot']);
  if (top['schema'] !== SCHEMA) throw new RenderInputError('$.schema');
  const audience = oneOf(top['audience'], '$.audience', ['members', 'public'] as const);

  const e = fieldsOf(top['edition'], '$.edition', ['masthead', 'title', 'volume', 'issueNumber', 'calendarMonths', 'mastheadImage']);
  const mastheadImage = nullable(e['mastheadImage'], (v) => str(v, '$.edition.mastheadImage'));
  if (mastheadImage !== null && !c.accepted.has(mastheadImage)) c.refusedImages++;
  const edition = {
    masthead: p(e['masthead'], '$.edition.masthead'),
    title: p(e['title'], '$.edition.title'),
    volume: int(e['volume'], '$.edition.volume', 1, 999),
    issueNumber: int(e['issueNumber'], '$.edition.issueNumber', 1, 99),
    calendarMonths: list(e['calendarMonths'], '$.edition.calendarMonths', 3, (m, at) => {
      const month = fieldsOf(m, at, ['year', 'month']);
      return { year: int(month['year'], `${at}.year`, 2000, 2200), month: int(month['month'], `${at}.month`, 1, 12) };
    }),
    mastheadImage: mastheadImage !== null && c.accepted.has(mastheadImage) ? mastheadImage : null,
  };
  const standing = list(top['standing'], '$.standing', MAX_ITEMS, (s, at) => ({ tree: printTree(c, fieldsOf(s, at, ['tree'])['tree']) }));
  const offices = list(top['offices'], '$.offices', MAX_ITEMS, (o, at) => {
    const office = fieldsOf(o, at, ['title', 'holders']);
    return { title: p(office['title'], `${at}.title`), holders: list(office['holders'], `${at}.holders`, MAX_ITEMS, p) };
  });
  const pieces = list(top['pieces'], '$.pieces', MAX_ITEMS, (x, at) => {
    const piece = fieldsOf(x, at, ['slot', 'title', 'tree']);
    return { slot: oneOf(piece['slot'], `${at}.slot`, SLOTS), title: p(piece['title'], `${at}.title`), tree: printTree(c, piece['tree']) };
  });
  const treasurer = nullable(top['treasurer'], (t) => {
    const at = '$.treasurer';
    const r = fieldsOf(t, at, ['period', 'beginningCents', 'depositsCents', 'checksCents', 'endingCents']);
    const cents = (key: string): number => int(r[key], `${at}.${key}`, -1e13, 1e13);
    return { period: p(r['period'], `${at}.period`), beginningCents: cents('beginningCents'), depositsCents: cents('depositsCents'), checksCents: cents('checksCents'), endingCents: cents('endingCents') };
  });
  const events = list(top['events'], '$.events', MAX_EVENTS, (x, at) => {
    const ev = fieldsOf(x, at, ['date', 'time', 'title', 'venue', 'location', 'phone', 'url']);
    const url = str(ev['url'], `${at}.url`);
    return {
      date: date(ev['date'], `${at}.date`),
      time: p(ev['time'], `${at}.time`),
      title: p(ev['title'], `${at}.title`),
      venue: p(ev['venue'], `${at}.venue`),
      location: p(ev['location'], `${at}.location`),
      phone: p(ev['phone'], `${at}.phone`),
      url: /^https:\/\/[^\s]+$/.test(url) ? url : '',
    };
  });
  const puzzle = nullable(top['puzzle'], (x) => ({ tree: printTree(c, fieldsOf(x, '$.puzzle', ['tree'])['tree']) }));
  const ballot = nullable(top['ballot'], (x) => {
    const b = fieldsOf(x, '$.ballot', ['title', 'rows']);
    return {
      title: p(b['title'], '$.ballot.title'),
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
  return {
    data: { schema: SCHEMA, audience, theme: THEME, images: [...accepted.keys()].sort(), edition, standing, offices, pieces, treasurer, events, puzzle, ballot },
    images: accepted,
    warnings,
  };
}
