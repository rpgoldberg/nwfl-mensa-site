// ============================================================================
// Loads the lens (render.ts) for one audience: the group's policy cells for
// that audience and the active marks on the items a read is about to return.
//
// Each passage mark is anchored here: the loader reads the stored text of
// each content version the read may show (title, summary, on-behalf-of name,
// markup, the whole body tree and file names) and of each event subject, and
// records where the mark's text is found. Only that yes or no leaves this
// file; the stored text itself is never handed to a message builder. A mark
// found nowhere in what is shown makes the lens drop it (fail closed).
//
// A file mark (0020) is anchored in the item's stored PDFs when it is added
// (redaction_mark_anchor): it is anchored in the versions that own those
// files, and in no other (fail closed as well).
// ============================================================================
import { normalizeTree } from '../content/tree.js';
import type { Db } from '../db/pool.js';
import { CATEGORIES, type Category, TENANT, actionsFor, cellKey } from './policy.js';
import { type Lens, type MarkRow, lensFor, quoteMatches, subjectKey, treeText } from './render.js';

export interface Subjects {
  items?: readonly string[];
  /** The content versions the read may show, to anchor the items' marks in. */
  versions?: readonly string[];
  series?: readonly string[];
  occurrences?: readonly string[];
}

interface Row {
  id: string;
  content_item_id: string | null;
  series_id: string | null;
  occurrence_id: string | null;
  field: string | null;
  quote: string | null;
  category: string;
}

function keyOf(row: Row): string {
  if (row.content_item_id !== null) return subjectKey('content_item', row.content_item_id);
  if (row.series_id !== null) return subjectKey('event_series', row.series_id);
  return subjectKey('event_occurrence', row.occurrence_id as string);
}

type Query = Pick<Db, 'query'>;

/** Each version's item and every text it carries. */
async function versionTexts(db: Query, versions: readonly string[], uniform: boolean): Promise<Array<{ id: string; item: string; texts: string[] }>> {
  if (versions.length === 0 && !uniform) return [];
  const [rows, files] = await Promise.all([
    db.query<{ id: string; item_id: string; title: string; summary: string | null; on_behalf_of: string | null; body_src: string; body_ast: unknown }>(
      `SELECT id, item_id, title, summary, on_behalf_of, body_src, body_ast FROM content_version WHERE id = ANY($1::uuid[])`,
      [versions],
    ),
    db.query<{ version_id: string; filename: string }>(`SELECT version_id, filename FROM stored_file WHERE version_id = ANY($1::uuid[])`, [versions]),
  ]);
  return rows.rows.map((row) => ({
    id: row.id,
    item: row.item_id,
    texts: [
      row.title,
      row.summary ?? '',
      row.on_behalf_of ?? '',
      row.body_src,
      treeText(normalizeTree(row.body_ast)),
      ...files.rows.filter((file) => file.version_id === row.id).map((file) => file.filename),
    ],
  }));
}

/** Each event subject's texts: a series' own, an occurrence's own and its series'. */
async function eventTexts(db: Query, series: readonly string[], occurrences: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const [seriesRows, occurrenceRows] = await Promise.all([
    series.length === 0
      ? Promise.resolve({ rows: [] })
      : db.query<{ id: string; title: string; description: string | null; cadence_label: string | null }>(
          `SELECT id, title, description, cadence_label FROM event_series WHERE id = ANY($1::uuid[])`,
          [series],
        ),
    occurrences.length === 0
      ? Promise.resolve({ rows: [] })
      : db.query<{ id: string; texts: Array<string | null> }>(
          `SELECT o.id, ARRAY[o.title, o.detail, o.status_note, o.url, s.title, s.description, s.cadence_label] AS texts
           FROM event_occurrence o LEFT JOIN event_series s ON s.id = o.series_id WHERE o.id = ANY($1::uuid[])`,
          [occurrences],
        ),
  ]);
  seriesRows.rows.forEach((row) => out.set(subjectKey('event_series', row.id), [row.title, row.description ?? '', row.cadence_label ?? '']));
  occurrenceRows.rows.forEach((row) => out.set(subjectKey('event_occurrence', row.id), row.texts.map((text) => text ?? '')));
  return out;
}

/**
 * The SQL test that a redaction_mark row was active: now, or at the time in parameter `$n` (from
 * the kept history: a mark is made once and removed once, 0014).
 */
export const markActive = (asOf: Date | undefined, n: number): string =>
  asOf === undefined ? `status = 'active'` : `created_at <= $${n} AND (removed_at IS NULL OR removed_at > $${n})`;

/**
 * NEWS-RENDER R5b-2 (A26 S8): a mark active now OR at `$n` (the sign-off's decided_at): the lens that never shows more
 * than at the sign-off. A mark is made once and removed once (0014), so "at T" is exact from the kept history (0016).
 */
const markActiveFloor = (n: number): string => `(status = 'active' OR (created_at <= $${n} AND (removed_at IS NULL OR removed_at > $${n})))`;

/** Of two actions for one category, the stricter; an unknown or missing one reads as hide, the strictest (fail closed). */
export function stricter(category: string, a: string | undefined, b: string | undefined): string {
  const order: readonly string[] = (CATEGORIES as readonly string[]).includes(category) ? actionsFor(category as Category) : [];
  const rank = (value: string | undefined): number => {
    const at = value === undefined ? -1 : order.indexOf(value);
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  if (rank(a) === Number.MAX_SAFE_INTEGER || rank(b) === Number.MAX_SAFE_INTEGER) return 'hide';
  return rank(a) >= rank(b) ? (a as string) : (b as string);
}

/**
 * One audience's policy cells: now, or as they stood at `asOf`, from the kept change history (0012,
 * 0013): the last change applied by then, else the first applied after it (its from_action), else
 * the cell as it is. A cell with neither is missing, which reads as hide.
 */
export async function policyCells(db: Query, audience: string, asOf?: Date): Promise<Array<{ category: string; action: string }>> {
  if (asOf === undefined) {
    return (await db.query<{ category: string; action: string }>(`SELECT category, action FROM redaction_policy WHERE tenant_id = $1 AND audience = $2`, [TENANT, audience])).rows;
  }
  const { rows } = await db.query<{ category: string; action: string | null }>(
    `SELECT c.category, coalesce(
       (SELECT h.to_action FROM redaction_change h WHERE h.tenant_id = $1 AND h.audience = $2 AND h.category = c.category
          AND h.status = 'applied' AND h.decided_at <= $3 ORDER BY h.decided_at DESC, h.proposed_at DESC LIMIT 1),
       (SELECT h.from_action FROM redaction_change h WHERE h.tenant_id = $1 AND h.audience = $2 AND h.category = c.category
          AND h.status = 'applied' AND h.decided_at > $3 ORDER BY h.decided_at, h.proposed_at LIMIT 1),
       p.action) AS action
     FROM unnest($4::text[]) AS c (category)
     LEFT JOIN redaction_policy p ON p.tenant_id = $1 AND p.audience = $2 AND p.category = c.category`,
    [TENANT, audience, asOf, [...CATEGORIES]],
  );
  return rows.flatMap((row) => (row.action === null ? [] : [{ category: row.category, action: row.action }]));
}

/** One audience's cells, each the stricter of its value now and at `floor` (A26 S8). */
async function floorCells(db: Query, audience: string, floor: Date): Promise<Array<{ category: string; action: string }>> {
  const now = await policyCells(db, audience);
  const then = await policyCells(db, audience, floor);
  const at = (rows: ReadonlyArray<{ category: string; action: string }>, category: string): string | undefined => rows.find((row) => row.category === category)?.action;
  return CATEGORIES.map((category) => ({ category, action: stricter(category, at(now, category), at(then, category)) }));
}

/**
 * `uniform`: run the same queries whether or not there is anything to find, so a read that answers
 * "not found" for an item it withholds takes the same steps as one for an item that does not exist.
 * `floor` (NEWS-RENDER R5b-2, A26 S8): never show more than at that time: today's marks plus every mark active
 * then, and each policy cell the stricter of its value then and now.
 */
export async function loadLens(db: Query, audience: string, subjects: Subjects, options: { uniform?: boolean; asOf?: Date; floor?: Date } = {}): Promise<Lens> {
  const uniform = options.uniform === true;
  const items = [...(subjects.items ?? [])];
  const series = [...(subjects.series ?? [])];
  const occurrences = [...(subjects.occurrences ?? [])];
  const at = options.floor ?? options.asOf;
  const active = options.floor === undefined ? markActive(options.asOf, 5) : markActiveFloor(5);
  const [cells, marks] = await Promise.all([
    options.floor === undefined ? policyCells(db, audience, options.asOf) : floorCells(db, audience, options.floor),
    items.length + series.length + occurrences.length === 0 && !uniform
      ? Promise.resolve({ rows: [] as Row[] })
      : db.query<Row>(
          `SELECT id, content_item_id, series_id, occurrence_id, field, quote, category FROM redaction_mark
           WHERE tenant_id = $1 AND ${active}
             AND (content_item_id = ANY($2::uuid[]) OR series_id = ANY($3::uuid[]) OR occurrence_id = ANY($4::uuid[]))`,
          [TENANT, items, series, occurrences, ...(at === undefined ? [] : [at])],
        ),
  ]);
  const policy = new Map(cells.map((row) => [cellKey(audience, row.category), row.action]));
  const passages = marks.rows.filter((row) => row.quote !== null && row.field !== 'file');
  const files = marks.rows.filter((row) => row.field === 'file').map((row) => row.id);
  const [versions, events, anchors] = await Promise.all([
    uniform || passages.some((row) => row.content_item_id !== null) ? versionTexts(db, [...(subjects.versions ?? [])], uniform) : Promise.resolve([]),
    passages.some((row) => row.content_item_id === null)
      ? eventTexts(
          db,
          [...new Set(passages.flatMap((row) => (row.series_id !== null ? [row.series_id] : [])))],
          [...new Set(passages.flatMap((row) => (row.occurrence_id !== null ? [row.occurrence_id] : [])))],
        )
      : Promise.resolve(new Map<string, string[]>()),
    uniform || files.length > 0
      ? db.query<{ mark_id: string; version_id: string }>(
          `SELECT a.mark_id, f.version_id FROM redaction_mark_anchor a JOIN stored_file f ON f.id = a.file_id
           WHERE a.tenant_id = $1 AND a.mark_id = ANY($2::uuid[]) AND f.version_id IS NOT NULL`,
          [TENANT, files],
        )
      : Promise.resolve({ rows: [] as Array<{ mark_id: string; version_id: string }> }),
  ]);
  const anchorsOf = Map.groupBy(anchors.rows, (anchor) => anchor.mark_id);
  const rows: MarkRow[] = marks.rows.map((row) => {
    const subject = keyOf(row);
    const mark: MarkRow = { id: row.id, subject, quote: row.quote, category: row.category };
    if (row.field === 'file') {
      return { ...mark, file: true, anchoredIn: new Set((anchorsOf.get(row.id) ?? []).map((anchor) => anchor.version_id)) };
    }
    if (row.quote === null) return mark;
    const quote = row.quote;
    const anchoredIn =
      row.content_item_id !== null
        ? versions.filter((version) => version.item === row.content_item_id && quoteMatches(quote, version.texts)).map((version) => version.id)
        : quoteMatches(quote, events.get(subject) ?? [])
          ? [subject]
          : [];
    return { ...mark, anchoredIn: new Set(anchoredIn) };
  });
  return lensFor(audience, policy, rows);
}
