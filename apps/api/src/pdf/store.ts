// ============================================================================
// REDACT R3b: PDF originals and their redacted copies, stored in Postgres
// (0015_pdf_store.sql), and what each audience is given.
//
// An audience's inputs for a PDF file come from its policy cells and the
// active marks on the items the file belongs to (its version's item, or the
// items its edition prints):
//
//   hidden     a mark hides the item from this audience (its category is
//              "hide", or a whole-item mark's is anything but "show");
//   original   officers, while every one of their cells is "show";
//   copy       otherwise, members always: the engine is given the marked
//              passages this audience redacts (none, when members show all). The copy is keyed by a hash of the
//              original's sha256, those passages, the image action and the engine version, so
//              audiences given the same inputs share one copy.
//
// A read serves only the copy whose key is the inputs' hash now. There is no
// such copy until the background job (regenerate.ts) has made it: the read
// says "not ready", and never falls back to a stale copy or the original.
//
// LINKS L3: a copy's inputs also name the links it may carry (0024): the
// file's links active then (the latest status at or before `asOf`), less any
// whose target holds one of the passages this audience redacts
// (load/links.ts targetHolds, the loader's own check, per audience), each with
// its id, page, rect (to hundredths of a point) and label ("Link to <host>"),
// and the origin they point to (LINK_ORIGIN). inputHash v2 covers both, each
// link with its url, so a link turned off, a mark that now holds a target, or
// a new origin remakes the copy (the worker's boot sweep, regenerate.ts).
//
// BOXLABEL: a copy's request also says, for each of its quotes, whether
// members withhold it too (membersWithhold, one boolean per quote), so the
// engine labels its box "Private" or "Members Only" (labels.ts). For the
// public, a quote is withheld from members when members are not given the
// file at all (hidden), or any active mark of it (its text trimmed) is in a
// category the members' policy does not show; for members and officers,
// every quote is. Only booleans: no text of another audience's request is
// added. inputHash v3 covers the quotes members withhold, so a change to
// the members' policy remakes the public's copy.
// ============================================================================
import { type CopyRow, copyHash } from './copy-hash.js';
import { createHash } from 'node:crypto';
import type { Db } from '../db/pool.js';
import type { StructuredLogger } from '../platform/logger.js';
import { inTurn, readBytes } from '../db/bytes.js';
import { type TxClient, inSnapshot } from '../db/tx.js';
import { markActive, policyCells } from '../redaction/lens.js';
import { CATEGORIES, TENANT, cellKey, resolveAction } from '../redaction/policy.js';
import { targetHolds, wideEnough } from '../load/links.js';
import type { ImageAction } from './images.js';
import { DEFAULT_LINK_ORIGIN, type EngineLink, type Rect, linkLabel, linkOrigin, roundRect } from './link-annots.js';
import type { RedactRequest } from './redact.js';

type Query = Pick<Db, 'query'>;

/**
 * Bumped when the engine's output bytes change: its libraries, or a revision of what it writes (box-exact:
 * REDACT-LOOK's exact-fit boxes; links-1: LINKS L3's link annotations; labels-1: BOXLABEL's "Members Only",
 * "Mbrs Only" and "Private" in place of "withheld"; ligature-1: LIGATURE's boxes over a quote drawn with a glyph
 * whose text does not read as its letters, a copy that showed one before; lineend-1: LINKS-LINEEND's links kept at a
 * line's end on a page with a redaction, which the engine dropped before; layout-2: GATE-LAYOUT's copies of files
 * refused before for the original's own black rectangles, which the label check took for boxes, and its refusal of
 * text nobody can see on one, judged since its fix round 1 by what lies under and over the glyph; layout-1, the same
 * before that round, never left its branch), and when a revision of the gate must re-check every stored copy (glyphs-1: GLYPHMAP's glyph-name reading and its refusal of a tiling pattern that shows
 * text; the bytes are as they were). A new one changes every key, so the worker's boot sweep makes every copy again
 * (regenerate.ts), each through the gate (rerun.ts). The gate runs only before pdf_copy_put, and readPdf serves a
 * stored copy as it is, so a gate revision with no bump does not re-check a copy stored before it.
 * The ledger reports an older row's engine as changed rather than re-render it (ledger.ts fileVerdict).
 */
export const ENGINE_VERSION = 'pdfium-2.15.1+pdf-lib-2.11.1+pdfjs-6.4.299+gate-r3b+box-exact+links-1+labels-1+glyphs-1+ligature-1+lineend-1+layout-2';
export { DEFAULT_LINK_ORIGIN, linkOrigin };
/** R11: a PDF original is at most 10 MiB. */
export const MAX_ORIGINAL_BYTES = 10 * 1024 * 1024;

/** What a copy is made from: the engine's request, its links always listed (none for a file with no links). */
export type CopyRequest = RedactRequest & { links: readonly EngineLink[] };
export type Inputs = { kind: 'hidden' } | { kind: 'original' } | { kind: 'copy'; hash: Buffer; request: CopyRequest };

export type ReadResult =
  /** copy: the prepared copy's id, when the bytes are one's; recorded: an original's hash as its row has it. */
  | { kind: 'pdf'; pdf: Uint8Array; original: boolean; copy?: string; recorded?: Buffer }
  | { kind: 'not_ready' }
  /** The engine or the gate refused this audience's copy; the reason is for officers. */
  | { kind: 'refused'; reason: string }
  | { kind: 'hidden' }
  | { kind: 'not_found' };

const RANK: Readonly<Record<string, number>> = { public: 0, members: 1, officers: 2 };

/** The key of a copy: the same for the same original, passages (in any order) and engine. */
const canonicalQuotes = (quotes: readonly string[]): string[] => [...new Set(quotes.map((quote) => quote.trim()).filter((quote) => quote !== ''))].sort();

/** The quotes members withhold too, canonically (BOXLABEL): every quote when the request names none. */
const membersQuotes = (request: RedactRequest): string[] => canonicalQuotes(request.quotes.filter((_, i) => request.membersWithhold?.[i] !== false));

/**
 * The text a copy's key is the hash of (v 3): the engine, the original's sha256, redactsAny, the quotes, the quotes
 * members withhold too (BOXLABEL), the image action, the origin (LINK_ORIGIN's when the request has none) and the
 * links sorted by id, each with its url (`urls`, by id: the engine is never given it) and its rect to hundredths.
 */
export function canonicalInputs(sha256: Uint8Array, request: RedactRequest, engine = ENGINE_VERSION, urls: Readonly<Record<string, string>> = {}): string {
  const links = [...(request.links ?? [])]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((link) => {
      const url = urls[link.id];
      if (url === undefined) throw new Error('every link needs its url to be hashed');
      return { id: link.id, page: link.page, rect: [...roundRect(link.rect)], url, label: link.label };
    });
  return JSON.stringify({
    v: 3,
    engine,
    original: Buffer.from(sha256).toString('hex'),
    redactsAny: request.redactsAny,
    quotes: canonicalQuotes(request.quotes),
    membersWithhold: membersQuotes(request),
    image: request.image ?? 'show',
    origin: request.origin ?? linkOrigin(),
    links,
  });
}

export function inputHash(sha256: Uint8Array, request: RedactRequest, engine = ENGINE_VERSION, urls: Readonly<Record<string, string>> = {}): Buffer {
  return createHash('sha256').update(canonicalInputs(sha256, request, engine, urls)).digest();
}

/**
 * The key of a copy made before LINKS L3 (v 1: the engine, the original's sha256, redactsAny, the quotes and the image
 * action; no origin and no links), exactly as main's inputHash made it: the ledger rebuilds its older rows with it,
 * under the engine each recorded (fix 2, N5).
 */
export function inputHashV1(sha256: Uint8Array, request: RedactRequest, engine: string): Buffer {
  const canonical = JSON.stringify({ v: 1, engine, original: Buffer.from(sha256).toString('hex'), redactsAny: request.redactsAny, quotes: canonicalQuotes(request.quotes), image: request.image ?? 'show' });
  return createHash('sha256').update(canonical).digest();
}

interface LinkRow {
  id: string;
  file_id: string;
  page: number;
  rect: number[];
  url: string;
  host: string;
}

/** These files' links active at `asOf` (now when absent): the latest status at or before it, ties to the later one. */
async function activeLinks(db: Query, fileIds: readonly string[], asOf?: Date): Promise<LinkRow[]> {
  const at = asOf === undefined ? '' : ' AND s.at <= $2';
  const { rows } = await db.query<LinkRow>(
    `SELECT l.id, l.file_id, l.page, l.rect, l.url, l.host FROM pdf_link l
      WHERE l.file_id = ANY($1::uuid[])${asOf === undefined ? '' : ' AND l.created_at <= $2'}
        AND (SELECT s.status FROM pdf_link_status s WHERE s.link_id = l.id${at} ORDER BY s.at DESC, s.id DESC LIMIT 1) = 'active'
      ORDER BY l.id`,
    [fileIds, ...(asOf === undefined ? [] : [asOf])],
  );
  return rows;
}

/**
 * The links a copy is asked to carry, and their urls by id: each whose target holds none of this audience's
 * passages, as the loader checks them (CONTRACT item 5), and whose rect is a hundredth of a point wide and high
 * once rounded (fix 1, N4: one attached before 0025's CHECK).
 */
export function askedLinks(rows: ReadonlyArray<Omit<LinkRow, 'file_id'>>, quotes: readonly string[]): { links: EngineLink[]; urls: Record<string, string> } {
  const passing = rows.filter((link) => wideEnough(link.rect as unknown as Rect) && !targetHolds(link.url, quotes));
  return {
    links: passing.map((link) => ({ id: link.id, page: link.page, rect: roundRect(link.rect as unknown as Rect), label: linkLabel(link.host) })),
    urls: Object.fromEntries(passing.map((link) => [link.id, link.url])),
  };
}

/**
 * What this audience is given for the file; null when the file has no stored original or is not for
 * this audience. `asOf`: from the policy and marks as they stood then (the ledger's re-render). `origin` and
 * `engine`: what the copy would be made with (LINK_ORIGIN's and this engine's, unless the ledger asks otherwise).
 * `version` 1: the inputs of a copy made before LINKS L3, for a ledger row of then (fix 2, N5): no origin, no links,
 * keyed by inputHashV1.
 */
export async function inputsFor(db: Query, fileId: string, audience: string, asOf?: Date, origin = linkOrigin(), engine = ENGINE_VERSION, version: 1 | 2 = 2): Promise<Inputs | null> {
  return (await inputsForFiles(db, [fileId], audience, asOf, origin, engine, version)).get(fileId) ?? null;
}

interface MarkText {
  quote: string | null;
  category: string;
}

/** inputsFor, for several files at once, in the statements one file takes (ARCH-SCALE); a file inputsFor answers null for is not in the map. */
export async function inputsForFiles(
  db: Query,
  fileIds: readonly string[],
  audience: string,
  asOf?: Date,
  origin = linkOrigin(),
  engine = ENGINE_VERSION,
  version: 1 | 2 = 2,
): Promise<Map<string, Inputs>> {
  const out = new Map<string, Inputs>();
  const asked = RANK[audience];
  if (asked === undefined) return out;
  const ids = [...new Set(fileIds)];
  const [files, cells, marks] = await Promise.all([
    db.query<{ id: string; audience: string; sha256: Buffer }>(
      `SELECT f.id, f.audience, f.sha256 FROM stored_file f WHERE f.id = ANY($1::uuid[]) AND EXISTS (SELECT 1 FROM pdf_original o WHERE o.file_id = f.id)`,
      [ids],
    ),
    policyCells(db, audience, asOf),
    db.query<MarkText & { file_id: string }>(
      `SELECT f.id AS file_id, m.quote, m.category
         FROM unnest($2::uuid[]) AS f (id) CROSS JOIN LATERAL pdf_file_items(f.id) AS o (item) JOIN redaction_mark m ON m.content_item_id = o.item
        WHERE m.tenant_id = $1 AND ${markActive(asOf, 3)}`,
      [TENANT, ids, ...(asOf === undefined ? [] : [asOf])],
    ),
  ]);
  const policy = new Map(cells.map((cell) => [cellKey(audience, cell.category), cell.action]));
  const action = (category: string) => resolveAction(policy, audience, category);
  // Members are always given a prepared copy (cleaned, with the file's links), even when their policy shows everything; officers alone the original.
  const originals = audience === 'officers' && CATEGORIES.every((category) => action(category) === 'show');
  const copies: Array<{ id: string; sha256: Buffer; marks: MarkText[]; quotes: string[] }> = [];
  const marksOf = Map.groupBy(marks.rows, (mark) => mark.file_id);
  for (const row of files.rows) {
    if ((RANK[row.audience] as number) > asked) continue;
    const own = marksOf.get(row.id) ?? [];
    if (own.some((mark) => action(mark.category) === 'hide' || (mark.quote === null && action(mark.category) !== 'show'))) out.set(row.id, { kind: 'hidden' });
    else if (originals) out.set(row.id, { kind: 'original' });
    else copies.push({ id: row.id, sha256: row.sha256, marks: own, quotes: canonicalQuotes(own.flatMap((mark) => (mark.quote !== null && action(mark.category) === 'redact' ? [mark.quote] : []))) });
  }
  if (copies.length === 0) return out;
  const image = action('image') as ImageAction;
  if (version === 1) {
    for (const { id, sha256, quotes } of copies) {
      const request: CopyRequest = { quotes, redactsAny: true, image, links: [] };
      out.set(id, { kind: 'copy', hash: inputHashV1(sha256, request, engine), request });
    }
    return out;
  }
  const linksOf = Map.groupBy(await activeLinks(db, copies.map((copy) => copy.id), asOf), (link) => link.file_id);
  const members = audience === 'public' ? await membersActions(db, asOf) : null;
  for (const { id, sha256, marks: own, quotes } of copies) {
    const { links, urls } = askedLinks(linksOf.get(id) ?? [], quotes);
    const withheld = members === null ? null : membersWithhold(members, own);
    const request: CopyRequest = { quotes, redactsAny: true, image, origin, links, membersWithhold: quotes.map((quote) => withheld?.has(quote) ?? true) };
    out.set(id, { kind: 'copy', hash: inputHash(sha256, request, engine, urls), request });
  }
  return out;
}

/** What the members' policy does with a category, as of `asOf`. */
async function membersActions(db: Query, asOf: Date | undefined): Promise<(category: string) => string> {
  const cells = await policyCells(db, 'members', asOf);
  const policy = new Map(cells.map((cell) => [cellKey('members', cell.category), cell.action]));
  return (category) => resolveAction(policy, 'members', category);
}

/**
 * The public's quotes (trimmed) that members withhold too (BOXLABEL), by the members' policy: every one when a mark
 * hides the file's item from members, else each with an active mark in a category members do not show.
 */
function membersWithhold(action: (category: string) => string, marks: readonly MarkText[]): Set<string> {
  const hidden = marks.some((mark) => action(mark.category) === 'hide' || (mark.quote === null && action(mark.category) !== 'show'));
  return new Set(marks.flatMap((mark) => (mark.quote !== null && (hidden || action(mark.category) !== 'show') ? [mark.quote.trim()] : [])));
}

/** Stores a PDF file's original. The database checks who may, and that the bytes are the file's. */
export async function storeOriginal(
  db: Query,
  input: { fileId: string; bytes: Uint8Array; sub: string; groups: readonly string[]; trace?: string },
): Promise<void> {
  if (input.bytes.length > MAX_ORIGINAL_BYTES) throw new Error('the PDF is larger than 10 MiB');
  await db.query(`SELECT pdf_original_put($1, $2, $3, $4, $5)`, [input.fileId, Buffer.from(input.bytes), input.sub, [...input.groups], input.trace ?? null]);
}

/** Which bytes this audience is served for a file: the original by its own hash, or a prepared copy by its row. */
type Served = { kind: 'original'; size: number; sha256: Buffer } | { kind: 'copy'; size: number; copy: CopyRow };

/** The one decision readPdf and headPdf share. One over `maxBytes` is answered as not found. */
async function served(tx: Query, fileId: string, audience: string, maxBytes: number): Promise<Served | Exclude<ReadResult, { kind: 'pdf' }>> {
  const inputs = await inputsFor(tx, fileId, audience);
  if (inputs === null) return { kind: 'not_found' };
  if (inputs.kind === 'hidden') return inputs;
  if (inputs.kind === 'original') {
    const { size, sha256 } = (
      await tx.query<{ size: number; sha256: Buffer }>(`SELECT octet_length(pdf_original_read($1, $2)) AS size, (SELECT sha256 FROM stored_file WHERE id = $1) AS sha256`, [fileId, audience])
    ).rows[0] as { size: number; sha256: Buffer };
    return size > maxBytes ? { kind: 'not_found' } : { kind: 'original', size, sha256 };
  }
  const copy = await tx.query<{ id: string; status: string; size: number | null; reason: string | null }>(
    `SELECT id, status, octet_length(bytes) AS size, reason FROM pdf_copy WHERE file_id = $1 AND input_hash = $2`,
    [fileId, inputs.hash],
  );
  const row = copy.rows[0];
  if (row === undefined) return { kind: 'not_ready' };
  if (row.status !== 'ready') return { kind: 'refused', reason: row.reason as string };
  const size = row.size as number;
  return size > maxBytes ? { kind: 'not_found' } : { kind: 'copy', size, copy: { id: row.id, fileId, inputHash: inputs.hash } };
}

/** This audience's PDF for the file, read in one snapshot. One over `maxBytes` is not read, and answered as not found. */
export function readPdf(db: Db, fileId: string, audience: string, maxBytes = Infinity): Promise<ReadResult> {
  const read = async (tx: TxClient): Promise<ReadResult> => {
    const which = await served(tx, fileId, audience, maxBytes);
    if (which.kind === 'original') {
      return { kind: 'pdf', pdf: await readBytes(tx, which.size, `SELECT substring(pdf_original_read($3, $4) FROM $1 FOR $2) AS piece`, [fileId, audience]), original: true, recorded: which.sha256 };
    }
    if (which.kind !== 'copy') return which;
    return { kind: 'pdf', pdf: await readBytes(tx, which.size, `SELECT substring(bytes FROM $1 FOR $2) AS piece FROM pdf_copy WHERE id = $3`, [which.copy.id]), original: false, copy: which.copy.id };
  };
  return inTurn(() => inSnapshot(db, read));
}

/** What readPdf would answer now, by size and sha256, with none of the file read. */
export type HeadResult = { kind: 'pdf'; size: number; sha256: Buffer } | Exclude<ReadResult, { kind: 'pdf' }>;

export async function headPdf(db: Db, fileId: string, audience: string, maxBytes = Infinity, logger?: StructuredLogger): Promise<HeadResult> {
  const which = await inSnapshot(db, (tx) => served(tx, fileId, audience, maxBytes));
  if (which.kind === 'original') return { kind: 'pdf', size: which.size, sha256: which.sha256 };
  if (which.kind !== 'copy') return which;
  // Outside the snapshot: a copy's bytes never change, and one that has to wait for its hash holds no connection.
  const sha256 = await copyHash(db, which.copy, logger);
  // The copy went while its hash was looked for: the file changed, and the next ask says what it is now.
  return sha256 === undefined ? { kind: 'not_ready' } : { kind: 'pdf', size: which.size, sha256 };
}
