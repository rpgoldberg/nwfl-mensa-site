// ============================================================================
// NEWS-RENDER R1: the `issue-render/1` input for one edition and one
// audience, built from PR2a's export view (newsletter/export.ts issueView):
// every piece, event and title as that audience's lens gives it, never the
// stored text. The renderer (prepare.ts) then validates it to the field.
//
//   pieces     in print order, each in its place (R3a LAYOUT-RENDER): the
//              frozen pin's section, position and size, or, while the edition
//              is open, its layout's (edition_layout, else standing_piece); a
//              piece with no place goes after the placed ones of its kind's
//              section (SECTION_OF_KIND). A page on the cover or the back is a
//              standing box (standing, no title). A minutes piece is an
//              outline (I., A., 1., a.); a members piece in the public copy is
//              its summary and the members placeholder, never its body;
//   figures    the Treasurer's report and the membership figures (0039), in
//              the members copy only (D5), each at the end of its section
//              (TABLE_PLACE); the public copy carries neither;
//   offices    the roster on the first day of the first grid month;
//   events     every entry in the grids, no per-day cap, and one still
//              running when the grids begin (on their first day); a
//              multi-day event prints its end. In the public copy a members
//              event is its date and area only. A member's home is "A
//              member's home" and its area, with the host office's role
//              alias; a business is its name, address, city and phone (0038);
//   images     each picture drawn under the audience's image policy
//              (issue-images.ts), and only from a file of the piece's own
//              version that the audience may read (FIX-R1-1 B-1); a hidden
//              one leaves the tree.
//
// Who may build one: the Editor or the Admin (item 20), never for an
// audience wider than their own. Not audited here: the RPC or job that
// renders (R5a) records one row per render.
// ============================================================================
import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Caller } from '../auth/caller.js';
import { requireEditor } from '../auth/roles.js';
import type { EditionRow } from '../content/editions.js';
import type { Block, Tree } from '../content/tree.js';
import type { Db } from '../db/pool.js';
import type { Entry } from '../events/service.js';
import { addDays, localDateOf } from '../events/zone.js';
import { MEMBERS_EVENT_TITLE, type ExportAudience, areaLabel, eventTitle, monthsBetween, startTime } from '../newsletter/content-json.js';
import { type CalendarReader, type IssueView, PINNABLE, PLACE_NAMED, type PinnedRow, issueView } from '../newsletter/export.js';
import type { ImageAction } from '../pdf/images.js';
import { printImage } from './issue-images.js';
import type { RenderImage } from './prepare.js';

type Queryable = Pick<Db, 'query'>;

/** The masthead until an edition carries its own (A10: the slice that adds the field adds its cap). */
export const MASTHEAD = 'Pensa Mensa';
/** The renderer's limit on the calendar's months (prepare.ts). */
export const MAX_CALENDAR_MONTHS = 3;

/** An edition's sections, in print order (0038 edition_layout_section). */
export type Section = 'cover' | 'front' | 'column' | 'article' | 'flyer' | 'notes' | 'end' | 'filler';
export type Size = 'small' | 'normal' | 'large';
/** A place in the issue: as 0038 stores it, with 'back' for a standing piece. */
export interface Place {
  section: Section | 'back';
  position: number;
  size: Size;
}
/** Where a piece with no place prints (a pin made before 0038, or a piece the Editor has not placed). */
export const SECTION_OF_KIND: Readonly<Record<string, Section>> = {
  president_report: 'front',
  announcement: 'front',
  treasurer_summary: 'front',
  minutes: 'front',
  article: 'article',
  document: 'end',
  page: 'end',
};
/** An unplaced piece's position: after every place the Editor can set (1-999), in the view's order. */
export const UNPLACED_FROM = 1000;
/** The tables' places: at the end of the front section, after every piece in it. */
export const TABLE_PLACE = {
  treasurer: { section: 'front', position: 2000 },
  membership: { section: 'front', position: 2001 },
} as const satisfies Record<string, { section: Section; position: number }>;

export interface RenderPiece {
  section: Section;
  position: number;
  size: Size;
  title: string;
  outline: boolean;
  tree: Tree;
}
/** A page printed in every issue (or placed on the cover or the back): a box with no title. */
export interface RenderStanding {
  section: 'cover' | 'back';
  position: number;
  size: Size;
  tree: Tree;
}
export interface RenderTreasurer {
  section: Section;
  position: number;
  period: string;
  beginningCents: number;
  depositsCents: number;
  checksCents: number;
  endingCents: number;
}
export interface RenderMembership {
  section: Section;
  position: number;
  period: string;
  entered: number;
  exited: number;
  total: number;
}
export interface RenderEvent {
  date: string;
  time: string;
  title: string;
  venue: string;
  location: string;
  phone: string;
  url: string;
}
export interface IssueRenderInput {
  schema: 'issue-render/1';
  audience: ExportAudience;
  edition: { masthead: string; title: string; volume: number; issueNumber: number; calendarMonths: Array<{ year: number; month: number }>; mastheadImage: null };
  standing: RenderStanding[];
  offices: Array<{ title: string; holders: string[] }>;
  pieces: RenderPiece[];
  treasurer: RenderTreasurer | null;
  membership: RenderMembership | null;
  events: RenderEvent[];
  puzzle: null;
  ballot: null;
}

/** How far back the issue looks for an event still running when its grid begins (S-3): a quarter. */
export const LOOKBACK_DAYS = 92;

/** The local day an entry ends on: its start day when it has no end; an end at local midnight ends the day before. */
function lastDay(entry: Entry): string {
  if (entry.endsAt === null) return entry.localDate;
  const day = localDateOf(new Date(entry.endsAt.getTime() - 1));
  return day > entry.localDate ? day : entry.localDate;
}

/** "Sun Feb 22" for an ISO date. */
const dayLabel = (iso: string): string => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }).replace(',', '');

/**
 * The calendar for an issue (S-3): what the reader gives from LOOKBACK_DAYS before the range, kept when it starts
 * in the range or is still running on its first day. The web's calendar reader itself is unchanged.
 */
export function overlappingCalendar(calendar: CalendarReader, lookbackDays = LOOKBACK_DAYS): CalendarReader {
  return {
    calendar: async (from, to) => (await calendar.calendar(addDays(from, -lookbackDays), to)).filter((entry) => entry.localDate >= from || lastDay(entry) >= from),
  };
}

/**
 * An event as `audience` reads it in print. One running over several days prints on its first day with
 * "(through Sun Feb 22)"; one already running when the grid begins (`gridFrom`) prints on the grid's first day,
 * with no time and "(Sat Jan 31 through Mon Feb 2)" (S-3).
 */
export function renderEvent(entry: Entry, aliasOf: ReadonlyMap<string, string>, audience: ExportAudience, gridFrom?: string): RenderEvent {
  const area = areaLabel(entry);
  const carried = gridFrom !== undefined && entry.localDate < gridFrom;
  const date = carried ? gridFrom : entry.localDate;
  if (audience === 'public' && entry.visibility === 'members') {
    return { date, time: '', title: MEMBERS_EVENT_TITLE, venue: '', location: area, phone: '', url: '' };
  }
  const end = lastDay(entry);
  const span = carried ? ` (${dayLabel(entry.localDate)} through ${dayLabel(end)})` : end > entry.localDate ? ` (through ${dayLabel(end)})` : '';
  const { venue } = entry;
  let name = '';
  let location = '';
  let venueUrl = '';
  if (venue?.kind === 'member_home') {
    const alias = aliasOf.get(venue.host_office_id ?? '') ?? '';
    name = "A member's home";
    location = `${area}${alias === '' ? '' : ` (contact ${alias})`}`;
  } else if (venue !== undefined) {
    name = venue.name;
    location = [venue.business_address, venue.city].filter((part) => part !== null && part !== '').join(', ');
    venueUrl = venue.url ?? '';
  }
  return {
    date,
    time: carried ? '' : (startTime(entry) ?? ''),
    title: `${eventTitle(entry)}${span}`,
    venue: name,
    location,
    // A business venue's phone (0038, D3); a member's phone never prints.
    phone: venue?.kind === 'business' ? (venue.phone ?? '') : '',
    url: entry.url !== '' ? entry.url : venueUrl,
  };
}

/** Each image node, at any depth, kept or dropped by `keep`. */
function filterImages(blocks: readonly Block[], keep: (fileId: string) => boolean): Block[] {
  return blocks.flatMap((node): Block[] => {
    switch (node.type) {
      case 'image':
        return keep(node.fileId) ? [node] : [];
      case 'list':
        return [{ ...node, items: node.items.map((item) => filterImages(item, keep)) }];
      case 'quote':
      case 'members':
        return [{ ...node, children: filterImages(node.children, keep) }];
      default:
        return [node];
    }
  });
}

/** The file ids of the pictures a tree draws. */
export function imageIds(tree: Tree): string[] {
  const out: string[] = [];
  filterImages(tree.blocks, (id) => {
    out.push(id);
    return true;
  });
  return [...new Set(out)];
}

/**
 * Each piece's tree as the copy prints it, in the view's order. The public copy of a members piece is its summary and
 * the placeholder: its body never travels. Under "hide" no picture stays.
 */
function printedBlocks(view: IssueView, imageAction: ImageAction): Block[][] {
  return view.items.map((item) => {
    if (view.audience === 'public' && item.visibility === 'members') {
      return [...(item.summary === null || item.summary === '' ? [] : [{ type: 'paragraph' as const, children: [{ type: 'text' as const, text: item.summary, bold: false, italic: false }] }]), { type: 'members', children: [] }];
    }
    return imageAction === 'hide' ? filterImages(item.tree.blocks, () => false) : item.tree.blocks;
  });
}

/** The figures of an edition (0039), as stored; null where none are entered. */
export interface Figures {
  treasurer: { periodLabel: string; beginningCents: number; depositsCents: number; checksCents: number; endingCents: number } | null;
  membership: { periodLabel: string; entered: number; exited: number; total: number } | null;
}

/** What the view does not carry: each piece's place by item id, and the edition's figures. */
export interface InputExtras {
  places?: ReadonlyMap<string, Place>;
  figures?: Figures;
}

/**
 * The issue-render input from the audience's view. Under an image policy of "hide" every picture leaves
 * the tree; otherwise each stays, and the renderer draws those it is given and names the rest in an
 * image-refused warning.
 */
/** S-2 (A17): what the Editor is told when an issue's calendar would print more months than it can. */
export const CALENDAR_TOO_LONG = `The issue's dates cover more than ${MAX_CALENDAR_MONTHS} months, and its calendar prints at most ${MAX_CALENDAR_MONTHS}. Shorten the issue's dates or its calendar months, then check it again.`;

export function issueRenderInput(view: IssueView, imageAction: ImageAction = 'show', extras: InputExtras = {}): IssueRenderInput {
  const { audience, edition } = view;
  if (edition.volume === null || edition.issue_number === null) throw new ConnectError('set the volume and issue number before the issue is built', Code.FailedPrecondition);
  const calendarMonths = monthsBetween(view.grid.from, view.grid.to);
  if (calendarMonths.length > MAX_CALENDAR_MONTHS) throw new ConnectError(CALENDAR_TOO_LONG, Code.FailedPrecondition);
  const standing: RenderStanding[] = [];
  const pieces: RenderPiece[] = [];
  const printed = printedBlocks(view, imageAction);
  view.items.forEach((item, index) => {
    const blocks = printed[index] as Block[];
    // view.items and view.rows are the same pieces, in the same order (export.ts issueView).
    const place = extras.places?.get(view.rows[index]?.item_id ?? '');
    if (place !== undefined && (place.section === 'back' || (place.section === 'cover' && item.kind === 'page'))) {
      standing.push({ section: place.section, position: place.position, size: place.size, tree: { blocks } });
      return;
    }
    const at = place === undefined ? { section: SECTION_OF_KIND[item.kind] ?? 'article', position: UNPLACED_FROM + index, size: 'normal' as const } : (place as Place & { section: Section });
    pieces.push({ section: at.section, position: at.position, size: at.size, title: item.title, outline: item.kind === 'minutes', tree: { blocks } });
  });
  // The boxes in print order (the template sorts again): the cover's, then the back's, each by position.
  standing.sort((a, b) => (a.section === b.section ? 0 : a.section === 'cover' ? -1 : 1) || a.position - b.position);
  // D5: the figures print in the members copy only.
  const figures = audience === 'members' ? extras.figures : undefined;
  const t = figures?.treasurer ?? null;
  const m = figures?.membership ?? null;
  return {
    schema: 'issue-render/1',
    audience,
    edition: { masthead: MASTHEAD, title: edition.title, volume: edition.volume, issueNumber: edition.issue_number, calendarMonths, mastheadImage: null },
    standing,
    offices: view.offices.map((office) => ({
      title: office.title,
      // A vacant term has no holder (office_term_holder_unless_vacant).
      holders: office.terms.filter((term) => term.holderDisplayName !== '').map((term) => term.holderDisplayName),
    })),
    pieces,
    treasurer:
      t === null
        ? null
        : { ...TABLE_PLACE.treasurer, period: t.periodLabel, beginningCents: t.beginningCents, depositsCents: t.depositsCents, checksCents: t.checksCents, endingCents: t.endingCents },
    membership: m === null ? null : { ...TABLE_PLACE.membership, period: m.periodLabel, entered: m.entered, exited: m.exited, total: m.total },
    events: view.entries.map((entry) => renderEvent(entry, view.aliasOf, audience, view.grid.from)),
    puzzle: null,
    ballot: null,
  };
}

/** A stored picture's bytes, by file id (the object store; R5's worker gives the real one). */
export type ImageReader = (fileId: string, objectKey: string) => Promise<Uint8Array | undefined>;

/** The audiences whose stored files each copy may draw. */
const READABLE_FILES: Readonly<Record<ExportAudience, readonly string[]>> = { public: ['public'], members: ['public', 'members'] };

export interface BuiltIssue {
  input: IssueRenderInput;
  images: RenderImage[];
  /** The image policy the pictures were drawn under. */
  imageAction: ImageAction;
  /** The PDF's creation time: the freeze, so a re-render is the same file; before it, `now`. */
  creationSeconds: number;
}

export interface BuildDeps {
  db: Queryable;
  calendar: CalendarReader;
  readImage: ImageReader;
  now?: () => Date;
}

/**
 * The pictures the input draws, each read and printed under `action`. A piece draws only a file of its own
 * version (B-1, as content/service.ts filesFor serves them), of a type it can print, that the audience may
 * read, and only from a tree the copy prints; any other picture is left for the renderer to refuse with
 * an image-refused warning.
 */
async function printedImages(db: Queryable, view: IssueView, action: ImageAction, read: ImageReader): Promise<Map<string, Buffer>> {
  const printed = new Map<string, Buffer>();
  if (action === 'hide') return printed;
  // Each tree the copy prints (a piece's or a standing box's), in view.rows' order (export.ts issueView builds view.items from it).
  const pairs = printedBlocks(view, action).flatMap((blocks, index) => imageIds({ blocks }).map((id) => [id, (view.rows[index] as PinnedRow).version_id] as const));
  if (pairs.length === 0) return printed;
  const { rows } = await db.query<{ id: string; object_key: string; mime_type: string }>(
    `SELECT DISTINCT f.id, f.object_key, f.mime_type FROM stored_file f JOIN unnest($1::uuid[], $2::uuid[]) AS named (file_id, version_id)
       ON f.id = named.file_id AND f.version_id = named.version_id
     WHERE f.audience = ANY($3::text[]) AND f.mime_type IN ('image/png', 'image/jpeg')`,
    [pairs.map(([id]) => id), pairs.map(([, version]) => version), READABLE_FILES[view.audience]],
  );
  for (const row of rows) {
    const bytes = await read(row.id, row.object_key);
    const png = bytes === undefined ? null : printImage(bytes, row.mime_type, action);
    if (png !== null) printed.set(row.id, png);
  }
  return printed;
}

const FROZEN = new Set(['proof', 'published']);

/**
 * Each piece's place (R3a LAYOUT-RENDER): a frozen edition's pins as the freeze copied them (a pin made before 0038
 * has none); an open edition's layout, else the piece's standing place, as the freeze would copy them (editions.ts PLACE).
 */
export async function placesOf(db: Queryable, edition: EditionRow, asFrozen = false): Promise<Map<string, Place>> {
  const { rows } = await db.query<{ item_id: string; section: Place['section']; position: number; size: Size | null }>(
    FROZEN.has(edition.status)
      ? `SELECT item_id, section, position, size FROM edition_item WHERE edition_id = $1 AND section IS NOT NULL AND position IS NOT NULL`
      : asFrozen
        ? `SELECT item_id, section, position, size FROM (SELECT i.id AS item_id, ${PLACE_NAMED} ${PINNABLE}) p WHERE section IS NOT NULL AND position IS NOT NULL`
        : `SELECT item_id, section, position, size FROM edition_layout WHERE edition_id = $1
         UNION ALL
         SELECT s.item_id, s.section, s.position, s.size FROM standing_piece s
          WHERE NOT EXISTS (SELECT 1 FROM edition_layout l WHERE l.edition_id = $1 AND l.item_id = s.item_id)`,
    [edition.id],
  );
  return new Map(rows.map((row) => [row.item_id, { section: row.section, position: row.position, size: row.size ?? 'normal' }]));
}

/** The edition's figures (0039) as stored; each null while none is entered. Amounts are under 10^12 cents: safe as numbers. */
export async function figuresOf(db: Queryable, editionId: string): Promise<Figures> {
  const t = (
    await db.query<{ period_label: string; beginning_cents: string; deposits_cents: string; checks_cents: string; ending_cents: string }>(
      `SELECT period_label, beginning_cents, deposits_cents, checks_cents, ending_cents FROM treasurer_report WHERE edition_id = $1`,
      [editionId],
    )
  ).rows[0];
  const m = (await db.query<{ period_label: string; entered: number; exited: number; total: number }>(`SELECT period_label, entered, exited, total FROM membership_stats WHERE edition_id = $1`, [editionId]))
    .rows[0];
  return {
    treasurer:
      t === undefined
        ? null
        : { periodLabel: t.period_label, beginningCents: Number(t.beginning_cents), depositsCents: Number(t.deposits_cents), checksCents: Number(t.checks_cents), endingCents: Number(t.ending_cents) },
    membership: m === undefined ? null : { periodLabel: m.period_label, entered: m.entered, exited: m.exited, total: m.total },
  };
}

/**
 * The issue-render input for `edition` as `audience` reads it, with no role check: buildIssueRender's and the freeze's
 * (S11) one build. The members' figures are read for the members copy only.
 */
export async function issueInputFor(
  db: Queryable,
  calendar: CalendarReader,
  edition: EditionRow,
  audience: ExportAudience,
  asFrozen = false,
): Promise<{ view: IssueView; input: IssueRenderInput; imageAction: ImageAction }> {
  const view = await issueView(db, overlappingCalendar(calendar), edition, audience, asFrozen);
  const imageAction = view.lens.action('image') as ImageAction;
  const places = await placesOf(db, edition, asFrozen);
  const figures = audience === 'members' ? await figuresOf(db, edition.id) : undefined;
  return { view, input: issueRenderInput(view, imageAction, { places, ...(figures === undefined ? {} : { figures }) }), imageAction };
}

/** S11: the sha256 of an issue-render input, as the renderer is given it (its JSON). */
export const inputSha256 = (input: IssueRenderInput): Buffer => createHash('sha256').update(JSON.stringify(input)).digest();

/**
 * S11: the input hash of each audience's copy, as the edition stands in `db`'s view of it (an open one `asFrozen`: as
 * its freeze would pin it, A17); none before the volume and issue are set.
 */
export async function issueInputHashes(db: Queryable, calendar: CalendarReader, edition: EditionRow, asFrozen = false): Promise<{ members: Buffer; public: Buffer } | undefined> {
  if (edition.volume === null || edition.issue_number === null) return undefined;
  return {
    members: inputSha256((await issueInputFor(db, calendar, edition, 'members', asFrozen)).input),
    public: inputSha256((await issueInputFor(db, calendar, edition, 'public', asFrozen)).input),
  };
}

/**
 * The issue-render input for `edition` as `audience` reads it, with its pictures. The Editor or the
 * Admin only (item 20); members only for a caller who is one.
 */
export async function buildIssueRender(deps: BuildDeps, caller: Caller, edition: EditionRow, audience: ExportAudience): Promise<BuiltIssue> {
  requireEditor(caller);
  // Never an audience wider than the caller's own (as GetEditionIssue): the Admin without the members group builds the public copy only.
  if (audience === 'members' && caller.audience === 'public') throw new ConnectError('not permitted', Code.PermissionDenied);
  const { view, input, imageAction } = await issueInputFor(deps.db, deps.calendar, edition, audience);
  const printed = await printedImages(deps.db, view, imageAction, deps.readImage);
  const at = edition.frozen_at ?? (deps.now ?? (() => new Date()))();
  return { input, images: [...printed].map(([id, bytes]) => ({ id, bytes })), imageAction, creationSeconds: Math.floor(at.getTime() / 1000) };
}
