// ============================================================================
// The issue's content JSON, built once for both callers (PR2a): the agent's
// NewsletterService.ExportEdition and the Editor's ContentService
// GetEditionIssue. Every item and event is built from the audience's view
// (its lens), never the stored text: the public issue reads the public tree
// only, filtered again; the members issue the full tree. The callers audit the
// read before they return it.
// ============================================================================
import { rosterAsOf } from '../content/service.js';
import type { Office } from '../gen/nwfl/mensa/v1/roster_pb.js';
import type { EditionRow } from '../content/editions.js';
import { LISTED_KIND } from '../content/readable.js';
import { itemHidden, slugFor } from '../content/redact.js';
import { type Tree, deriveForApproval, filterForPublic, normalizeTree } from '../content/tree.js';
import type { Db } from '../db/pool.js';
import { Audience } from '../gen/nwfl/mensa/v1/common_pb.js';
import { calendarLens, entryFor, inCalendarOrder, visible } from '../events/redact.js';
import type { Entry } from '../events/service.js';
import { loadLens } from '../redaction/lens.js';
import { type Lens, subjectKey } from '../redaction/render.js';
import { type ContentJson, type ExportAudience, type ExportInput, buildContentJson, exportEvent, monthsBetween } from './content-json.js';

type Queryable = Pick<Db, 'query'>;

/** The calendar's entries between two dates (events/service.ts calendarSource). */
export interface CalendarReader {
  calendar(from: string, to: string): Promise<Entry[]>;
}

const FROZEN = new Set(['proof', 'published']);
// Print order: the President first, minutes last; by title within a kind, then slug, so it is the same on every export.
/** The kinds in print order. */
export const KIND_ORDER: readonly string[] = ['president_report', 'announcement', 'article', 'treasurer_summary', 'document', 'page', 'minutes'];
const PRINT_ORDER = 'ORDER BY array_position($2::text[], i.kind::text), v.title, i.slug';

export interface PinnedRow {
  item_id: string;
  version_id: string;
  kind: string;
  office_id: string;
  title: string;
  summary: string | null;
  /** The pinned version's; officers only where a pin predates FIX-R2-1 or was made by hand: readable() drops it. */
  visibility: 'public' | 'members' | 'officers';
  /** The item's visibility now: a pin never outlives a tightening. */
  live_visibility: 'public' | 'members' | 'officers';
  n: number;
  content_hash: Buffer;
  body_ast: unknown;
  public_ast: unknown;
  on_behalf_of: string | null;
  slug: string;
  /**
   * NEWS-RENDER R5a, an open edition's proof only (proofItems): a piece picked for the edition still waiting for
   * approval (its working version), or a page printed in every issue at its live version (A15).
   */
  source?: 'pending' | 'standing';
}

/** The lens for an edition's items, for one audience. */
export const lensOf = (db: Queryable, audience: string, rows: readonly PinnedRow[], floor?: Date): Promise<Lens> =>
  loadLens(db, audience, { items: rows.map((row) => row.item_id), versions: rows.map((row) => row.version_id) }, floor === undefined ? {} : { floor });

export const hiddenFrom = (lens: Lens, row: PinnedRow): boolean => itemHidden({ id: row.item_id, on_behalf_of: row.on_behalf_of }, row.version_id, lens);

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Print order for an audience: by kind, then by the title and slug THIS audience sees (the slug is
 * the id where it is withheld). Ordering by the stored title or slug would place a withheld title by
 * its hidden text (S3).
 */
export function inPrintOrder<T extends PinnedRow>(rows: readonly T[], lens: Lens): T[] {
  const key = (row: PinnedRow): [number, string, string] => [
    KIND_ORDER.indexOf(row.kind),
    lens.text(row.title, [subjectKey('content_item', row.item_id)]),
    slugFor({ id: row.item_id, slug: row.slug }, lens),
  ];
  return [...rows].sort((a, b) => {
    const [ka, ta, ia] = key(a);
    const [kb, tb, ib] = key(b);
    return ka - kb || compare(ta, tb) || compare(ia, ib);
  });
}

/**
 * What the freeze pins (editions.ts): the live version of each published item with the newsletter target in the
 * edition, and of each published piece printed in every issue (NEWS-RENDER R2, standing_piece) whose live version is
 * not officers-only (FIX-R2-1 B-1: 0003 keeps an officers version out of the newsletter). `l` is the piece's place in
 * the edition's layout and `s` its standing place, when it has them. $1 is the edition.
 */
export const PINNABLE = `FROM content_item i JOIN content_version v ON v.id = i.live_version_id
     LEFT JOIN edition_layout l ON l.edition_id = $1 AND l.item_id = i.id
     LEFT JOIN standing_piece s ON s.item_id = i.id
   WHERE i.state = 'published' AND ${LISTED_KIND} AND ((v.target_newsletter AND v.edition_id = $1) OR (s.item_id IS NOT NULL AND v.visibility <> 'officers'))`;
const placeOf = (column: 'section' | 'position' | 'size'): string => `CASE WHEN l.item_id IS NOT NULL THEN l.${column} ELSE s.${column} END`;
/** The place a pin keeps (R2), over PINNABLE: its place in the edition's layout, else its standing place, else none. */
export const PLACE_NAMED = `${placeOf('section')} AS section, ${placeOf('position')} AS position, ${placeOf('size')} AS size`;

/**
 * The edition's items in print order: pinned versions once frozen, live ones
 * before; only approved versions either way. A takedown beats the pin
 * (API-FIX3 ruling): a pin marked taken down when its item was withdrawn
 * stays out even once the item is republished, and each row carries the
 * item's visibility now, so a pin tightened since is left out where it may no
 * longer be read (see readable).
 */
export async function editionItems(db: Queryable, edition: EditionRow, asFrozen = false): Promise<PinnedRow[]> {
  const columns = `i.id AS item_id, v.id AS version_id, i.kind, i.office_id, v.title, v.summary, v.visibility, v.n, v.content_hash, v.body_ast, v.public_ast,
    v.on_behalf_of, i.slug`;
  // A17 (S11): an open edition as its freeze would pin it, read as the frozen edition is read (the same versions, status
  // and visibility rule), so the check's input is the frozen input when nothing changes in between.
  if (asFrozen && !FROZEN.has(edition.status)) {
    return (await db.query<PinnedRow>(`SELECT ${columns}, v.visibility AS live_visibility ${PINNABLE} AND v.status IN ('approved', 'superseded') ${PRINT_ORDER}`, [edition.id, KIND_ORDER])).rows;
  }
  const { rows } = FROZEN.has(edition.status)
    ? await db.query<PinnedRow>(
        `SELECT ${columns}, lv.visibility AS live_visibility
         FROM edition_item ei JOIN content_item i ON i.id = ei.item_id JOIN content_version v ON v.id = ei.version_id
           JOIN content_version lv ON lv.id = i.live_version_id
         WHERE ei.edition_id = $1 AND ei.taken_down_at IS NULL AND i.state = 'published' AND ${LISTED_KIND} AND v.status IN ('approved', 'superseded') ${PRINT_ORDER}`,
        [edition.id, KIND_ORDER],
      )
    : await db.query<PinnedRow>(
        `SELECT ${columns}, v.visibility AS live_visibility FROM content_item i JOIN content_version v ON v.id = i.live_version_id
         WHERE i.state = 'published' AND ${LISTED_KIND} AND v.status = 'approved' AND v.target_newsletter AND v.edition_id = $1 ${PRINT_ORDER}`,
        [edition.id, KIND_ORDER],
      );
  return rows;
}

/**
 * NEWS-RENDER R5a: an OPEN edition's pieces as its proof shows them (S5, A15), only ever for the Editor's proof, never a
 * members or public read: what editionItems gives, plus each piece picked for the edition whose working version waits
 * for approval or publishing and is ticked for the newsletter (FIX-R5a-1 S-6, A18: one that would print once approved;
 * ready or cleared; its public tree derived as approval derives it, when approval has not
 * stored one yet), in place of its live version, plus each page printed in every issue (standing_piece) at its live
 * version unless that is officers-only, as the freeze would pin it. A piece is shown once: waiting, else live, else
 * standing. readable() and the lens still apply (issueView).
 */
export async function proofItems(db: Queryable, edition: EditionRow): Promise<PinnedRow[]> {
  const columns = `i.id AS item_id, v.id AS version_id, i.kind, i.office_id, v.title, v.summary, v.visibility, v.n, v.content_hash, v.body_ast, v.public_ast,
    v.on_behalf_of, i.slug, v.visibility AS live_visibility`;
  const [live, pending, standing] = await Promise.all([
    editionItems(db, edition),
    db.query<PinnedRow>(
      `SELECT ${columns} FROM content_item i JOIN content_version v ON v.id = i.working_version_id
       WHERE v.status IN ('ready', 'cleared') AND v.edition_id = $1 AND v.target_newsletter AND i.state <> 'withdrawn' AND ${LISTED_KIND}`,
      [edition.id],
    ),
    db.query<PinnedRow>(
      `SELECT ${columns} FROM standing_piece s JOIN content_item i ON i.id = s.item_id JOIN content_version v ON v.id = i.live_version_id
       WHERE i.state = 'published' AND ${LISTED_KIND} AND v.visibility <> 'officers' ORDER BY s.section, s.position`,
    ),
  ]);
  const shown = new Map<string, PinnedRow>();
  for (const row of pending.rows) {
    const publicAst = row.public_ast ?? deriveForApproval({ title: row.title, summary: row.summary, visibility: row.visibility, body: row.body_ast }).publicAst;
    shown.set(row.item_id, { ...row, public_ast: publicAst, source: 'pending' });
  }
  for (const row of live) if (!shown.has(row.item_id)) shown.set(row.item_id, row);
  for (const row of standing.rows) if (!shown.has(row.item_id)) shown.set(row.item_id, { ...row, source: 'standing' });
  return [...shown.values()];
}

const STRICTNESS = { public: 0, members: 1, officers: 2 } as const;

/**
 * Whether a pinned item may still be read by this audience: never once it is
 * officers-only, nor when the pinned version itself is, and not by the public once it has been tightened to members.
 */
export function readable(row: PinnedRow, audience: ExportAudience): row is PinnedRow & { visibility: 'public' | 'members' } {
  // FIX-R2-1 B-1: the PINNED version too, whatever the item is now (a page widened after the freeze).
  if (row.live_visibility === 'officers' || row.visibility === 'officers') return false;
  return audience === 'members' || STRICTNESS[row.live_visibility] <= STRICTNESS[row.visibility];
}

/** The dates the edition's calendar grids cover, from its ranges or else its period. */
export async function gridRange(db: Queryable, edition: EditionRow): Promise<{ from: string; to: string }> {
  const { rows } = await db.query<{ from: string | null; to: string | null }>(
    `SELECT min(starts_on)::text AS from, max(ends_on)::text AS to FROM edition_calendar_range WHERE edition_id = $1`,
    [edition.id],
  );
  const range = rows[0];
  return range?.from != null && range.to != null ? { from: range.from, to: range.to } : { from: edition.period_start, to: edition.period_end };
}

/** The day the printed roster is "as of": the first day of the first grid month. */
export const rosterDay = async (db: Queryable, edition: EditionRow): Promise<string> => `${(await gridRange(db, edition)).from.slice(0, 7)}-01`;

export interface ExportedIssue {
  content: ContentJson;
  /** The items in the content, in print order, with the lens they were read through. */
  rows: PinnedRow[];
  lens: Lens;
}

/**
 * One edition as one audience sees it (NEWS-RENDER R1): every item and event read through that
 * audience's lens, never the stored text. The content JSON (exportContent) and the issue-render
 * input (render/issue-input.ts) are both built from this, and from nothing else.
 */
export interface IssueView {
  audience: ExportAudience;
  edition: EditionRow;
  /** The dates the calendar grids cover. */
  grid: { from: string; to: string };
  /** The items in print order, with the lens they were read through. */
  rows: PinnedRow[];
  lens: Lens;
  /** `rows` as the audience reads them: title, summary and body tree through the lens. */
  items: ExportInput['items'];
  offices: Office[];
  /** The calendar's entries in the grids as the audience sees them (calendar lens), in calendar order. */
  entries: Entry[];
  /** The calendar lens they were read through. */
  eventLens: Lens;
  /** Office id to its verified role alias. */
  aliasOf: ReadonlyMap<string, string>;
}

/** The body tree an audience reads: the public the public tree only, filtered again; members the full tree; both through the lens. */
export const itemTree = (row: PinnedRow, audience: ExportAudience, lens: Lens): Tree =>
  lens.tree(audience === 'public' ? filterForPublic(normalizeTree(row.public_ast)) : normalizeTree(row.body_ast), [subjectKey('content_item', row.item_id)]);

/**
 * How an edition is read: as it stands ('now': a frozen one's pins, an open one's live pieces); an open one as its
 * freeze would pin it ('frozen': A17, the freeze check's hash); or an open one as the Editor's proof shows it ('proof':
 * R5a, proofItems; never a members or public read). A frozen edition is its pins whichever is asked.
 */
export type ReadAs = 'now' | 'frozen' | 'proof';

/**
 * The edition as `audience` sees it. Not audited here: each caller records its read first. `floor` (NEWS-RENDER R5b-2,
 * A26 S8): the pieces' lens never shows more than at that time (a frozen issue's sign-off).
 */
export async function issueView(db: Queryable, calendar: CalendarReader, edition: EditionRow, audience: ExportAudience, as: ReadAs = 'now', floor?: Date): Promise<IssueView> {
  const grid = await gridRange(db, edition);
  const pieces = as === 'proof' && !FROZEN.has(edition.status) ? proofItems(db, edition) : editionItems(db, edition, as === 'frozen');
  const [items, offices, entries] = await Promise.all([pieces, rosterAsOf(db, `${grid.from.slice(0, 7)}-01`), calendar.calendar(grid.from, grid.to)]);
  // The export audience's lens: every item and event is built from its view, never the stored text.
  const lens = await lensOf(db, audience, items, floor);
  const events = await calendarLens(db, audience, entries);
  const rows = inPrintOrder(
    items.filter((row) => readable(row, audience)).filter((row) => !hiddenFrom(lens, row)),
    lens,
  );
  return {
    audience,
    edition,
    grid,
    rows,
    lens,
    items: rows.map((row) => {
      const subjects = [subjectKey('content_item', row.item_id)];
      return {
        kind: row.kind,
        title: lens.text(row.title, subjects),
        summary: row.summary === null ? null : lens.text(row.summary, subjects),
        visibility: row.visibility,
        tree: itemTree(row, audience, lens),
      };
    }),
    offices,
    entries: inCalendarOrder(visible(entries, (entry) => entryFor(entry, events)), audience),
    eventLens: events,
    aliasOf: new Map(offices.map((office) => [office.id, office.roleAlias])),
  };
}

/** The edition's content JSON for one audience. Not audited here: each caller records its read first. */
export async function exportContent(db: Queryable, calendar: CalendarReader, edition: EditionRow, audience: ExportAudience): Promise<ExportedIssue> {
  const view = await issueView(db, calendar, edition, audience);
  const input: ExportInput = {
    audience,
    edition: { slug: edition.slug, title: edition.title, volume: edition.volume, issueNumber: edition.issue_number, calendarMonths: monthsBetween(view.grid.from, view.grid.to) },
    items: view.items,
    offices: view.offices.map((office) => ({
      slug: office.slug,
      title: office.title,
      // A vacant term has no holder (office_term_holder_unless_vacant).
      holders: office.terms.filter((term) => term.holderDisplayName !== '').map((term) => term.holderDisplayName),
      roleAlias: office.roleAlias,
    })),
    events: view.entries.map((entry) => exportEvent(entry, view.aliasOf)),
  };
  return { content: buildContentJson(input), rows: view.rows, lens: view.lens };
}

/** The audience an export request names: MEMBERS or PUBLIC, else none. */
export const exportAudienceOf = (audience: Audience): ExportAudience | undefined =>
  audience === Audience.MEMBERS ? 'members' : audience === Audience.PUBLIC ? 'public' : undefined;

/** The content JSON as both RPCs return it. */
export const contentJsonText = (content: ContentJson): string => JSON.stringify(content, null, 2);
