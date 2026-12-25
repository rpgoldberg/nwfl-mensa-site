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
import { type CalendarReader, type IssueView, KIND_ORDER, PINNABLE, PLACE_NAMED, type PinnedRow, type ReadAs, issueView } from '../newsletter/export.js';
import type { ImageAction } from '../pdf/images.js';
import { type EventPin, eventPin } from './frozen-events.js';
import { isOldSiteUrl } from '../links/old-site.js';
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

/**
 * COMPOSE C2: a choice the Editor keeps for later issues (0045 layout_preference): the section, the order there and the
 * size of the pieces the Editor has not placed. Its order is a rank on one scale with the usual kinds (usualRank).
 */
export interface Choice {
  section: Section;
  rank: number;
  size: Size;
}
/** A choice and whose pieces it is for: a kind, or a kind from one office. */
export interface SavedChoice extends Choice {
  kind: string;
  office_id: string | null;
}
/** A saved choice as 0045 layout_preference keeps it. */
export interface ChoiceRow extends SavedChoice {
  id: string;
}
/** The ranks between one usual kind and the next: room for the choices put after it. */
export const RANK_STEP = 1000;
/** A kind's usual place on the scale of ranks: its turn in the kinds' print order. */
export const usualRank = (kind: string): number => (KIND_ORDER.indexOf(kind) + 1) * RANK_STEP;

/**
 * C2-2: the choice a piece of `kind` from `officeId` follows: the one for its office before the one for its kind.
 * Without an office ("Minutes to come", which nobody has written yet): the one for the kind, else the only office one.
 */
export function choiceFor<T extends SavedChoice>(choices: readonly T[], kind: string, officeId: string | undefined): T | undefined {
  const ofKind = choices.filter((choice) => choice.kind === kind);
  const all = ofKind.find((choice) => choice.office_id === null);
  if (officeId === undefined) return all ?? (ofKind.length === 1 ? ofKind[0] : undefined);
  return ofKind.find((choice) => choice.office_id === officeId) ?? all;
}

/**
 * C2-3: each piece's turn among all of the view, the `index` placeFor takes: the view's order, with the pieces that
 * follow a choice moved to its rank; a tie in the view's order. With no choice it is the view's order itself (C2-4).
 */
export function unplacedOrder(pieces: ReadonlyArray<{ kind: string; choice?: Choice | undefined }>): number[] {
  const turns = pieces.map((_, i) => i);
  if (pieces.every((piece) => piece.choice === undefined)) return turns;
  const rank = pieces.map((piece) => piece.choice?.rank ?? usualRank(piece.kind));
  const sorted = [...turns].sort((a, b) => (rank[a] as number) - (rank[b] as number) || a - b);
  sorted.forEach((piece, turn) => (turns[piece] = turn));
  return turns;
}

export interface RenderPiece {
  section: Section;
  position: number;
  size: Size;
  title: string;
  outline: boolean;
  tree: Tree;
  /** R5a (A14 PIC-PER-PIECE): the pictures this piece owns, the only ones the renderer draws in it. */
  pictures: string[];
}
/** A page printed in every issue (or placed on the cover or the back): a box with no title. */
export interface RenderStanding {
  section: 'cover' | 'back';
  position: number;
  size: Size;
  tree: Tree;
  /** As a piece's: the pictures this page owns. */
  pictures: string[];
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
  /** volume and issueNumber are null only in a proof before they are set (A12); the freeze needs both. */
  edition: { masthead: string; title: string; volume: number | null; issueNumber: number | null; calendarMonths: Array<{ year: number; month: number }>; mastheadImage: null };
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
    // An address on the group's earlier site is no link (prepare.ts): the venue's own stands there, if it has one.
    url: entry.url === '' || (venueUrl !== '' && isOldSiteUrl(entry.url)) ? venueUrl : entry.url,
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

/** COMPOSE C1-5: what an open issue's proof prints where its minutes would go while it has none. Never in a final. */
export const MINUTES_TO_COME = 'Minutes to come.';

/** What the view does not carry: each piece's place by item id, the choice each follows, and the edition's figures. */
export interface InputExtras {
  places?: ReadonlyMap<string, Place>;
  /** C2: the choice a piece of the view follows while it has no place. */
  choiceOf?: (row: PinnedRow) => Choice | undefined;
  /** C1-5: an open issue's proof with no minutes says so where they would go (by this choice, when there is one), as its last piece. */
  minutesToCome?: { choice: Choice | undefined };
  figures?: Figures;
  /** R5a: a proof, which needs no volume or issue number. */
  proof?: boolean;
}

/**
 * S-2 (A17, A18): the one refusal of an issue whose calendar would print more months than it can, with what to
 * change; the freeze check, the freeze and the proof (R5a) all say this.
 */
export const CALENDAR_TOO_LONG = `The issue's dates cover more than ${MAX_CALENDAR_MONTHS} months; shorten them.`;

/** A printed box's pin: the item and the version it prints. */
export interface Pin {
  item: string;
  version: string;
}
/** Each printed box's pin and each event's, in the input's own order (R5a, A18, A21): what a later read of a snapshot needs to obey the redaction as it is then. */
export interface Pins {
  standing: Pin[];
  pieces: Pin[];
  events: EventPin[];
}

/**
 * The issue-render input from the audience's view. Under an image policy of "hide" every picture leaves
 * the tree; otherwise each stays, and the renderer draws those it is given and its box owns (`pictures`,
 * filled by issueInputFor) and names the rest in an image-refused warning. A `proof` (R5a, A12) is built
 * without the volume and issue number when they are not set yet (its notes say so); anything else needs them.
 */
export const issueRenderInput = (view: IssueView, imageAction: ImageAction = 'show', extras: InputExtras = {}): IssueRenderInput => inputAndRows(view, imageAction, extras).input;

/**
 * COMPOSE C1-7: where a piece of `kind`, the `index`th of the print order (unplacedOrder), prints: a page placed on the
 * cover, or any piece placed on the back, as a box with no title; any other placed piece at its place; an unplaced one
 * in the section and size of the choice it follows (C2), else in its kind's section, after every place the Editor can
 * set, in that order. The one rule the proof, the freeze and the layout page's "prints" share.
 */
export function placeFor(
  kind: string,
  index: number,
  own: Place | undefined,
  choice?: Choice,
): ({ box: true; section: 'cover' | 'back' } | { box: false; section: Section }) & { position: number; size: Size } {
  const place = own ?? (choice === undefined ? undefined : { section: choice.section, position: UNPLACED_FROM + index, size: choice.size });
  if (place === undefined) return { box: false, section: SECTION_OF_KIND[kind] ?? 'article', position: UNPLACED_FROM + index, size: 'normal' };
  if (place.section === 'back' || (place.section === 'cover' && kind === 'page')) return { box: true, section: place.section, position: place.position, size: place.size };
  return { box: false, section: place.section, position: place.position, size: place.size };
}

/** A box's turn in its section: its section and its place there from 1, counting every box the section prints. */
export interface Turn {
  section: Section | 'back';
  turn: number;
}

/**
 * C1-7: each standing box's and each piece's turn in its section, as the template prints a section (render/issue.typ
 * `entries`): its pages, pieces and (members copy) tables, by position; a tie in that order, then the input's.
 */
export function printTurns(input: Pick<IssueRenderInput, 'audience' | 'standing' | 'pieces' | 'treasurer' | 'membership'>): { standing: Turn[]; pieces: Turn[] } {
  const tables = input.audience === 'members' ? [input.treasurer, input.membership].filter((table) => table !== null) : [];
  const entries = [
    ...input.standing.map((box, i) => ({ kind: 'standing' as const, i, section: box.section, position: box.position })),
    ...input.pieces.map((box, i) => ({ kind: 'piece' as const, i, section: box.section, position: box.position })),
    ...tables.map((table, i) => ({ kind: 'table' as const, i, section: table.section, position: table.position })),
  ];
  const standing: Turn[] = [];
  const pieces: Turn[] = [];
  const bySection = new Map<string, typeof entries>();
  for (const entry of entries) bySection.set(entry.section, [...(bySection.get(entry.section) ?? []), entry]);
  for (const [section, list] of bySection) {
    // A stable sort: entries holds the template's order of a tie.
    [...list]
      .sort((a, b) => a.position - b.position)
      .forEach((entry, at) => {
        const turn = { section: section as Turn['section'], turn: at + 1 };
        if (entry.kind === 'standing') standing[entry.i] = turn;
        else if (entry.kind === 'piece') pieces[entry.i] = turn;
      });
  }
  return { standing, pieces };
}

/** issueRenderInput, with the view's row each box was made from, in the input's order. */
function inputAndRows(view: IssueView, imageAction: ImageAction, extras: InputExtras): { input: IssueRenderInput; rows: { standing: PinnedRow[]; pieces: PinnedRow[] }; followed: Set<string> } {
  const { audience, edition } = view;
  if (extras.proof !== true && (edition.volume === null || edition.issue_number === null)) {
    throw new ConnectError('set the volume and issue number before the issue is built', Code.FailedPrecondition);
  }
  const calendarMonths = monthsBetween(view.grid.from, view.grid.to);
  if (calendarMonths.length > MAX_CALENDAR_MONTHS) throw new ConnectError(CALENDAR_TOO_LONG, Code.FailedPrecondition);
  const boxes: Array<{ box: RenderStanding; row: PinnedRow }> = [];
  const pieces: RenderPiece[] = [];
  const pieceRows: PinnedRow[] = [];
  const printed = printedBlocks(view, imageAction);
  // view.items and view.rows are the same pieces, in the same order (export.ts issueView). A piece with a place of its
  // own follows no choice (C2-3).
  const placed = view.items.map((item, index) => {
    const row = view.rows[index] as PinnedRow;
    const own = extras.places?.get(row?.item_id ?? '');
    return { kind: item.kind, own, choice: own === undefined && row !== undefined ? extras.choiceOf?.(row) : undefined };
  });
  const toCome = extras.minutesToCome;
  const order = unplacedOrder(toCome === undefined ? placed : [...placed, { kind: 'minutes', choice: toCome.choice }]);
  view.items.forEach((item, index) => {
    const blocks = printed[index] as Block[];
    const row = view.rows[index] as PinnedRow;
    const at = placeFor(item.kind, order[index] as number, placed[index]?.own, placed[index]?.choice);
    if (at.box) {
      boxes.push({ box: { section: at.section, position: at.position, size: at.size, tree: { blocks }, pictures: [] }, row });
      return;
    }
    pieces.push({ section: at.section, position: at.position, size: at.size, title: item.title, outline: item.kind === 'minutes', tree: { blocks }, pictures: [] });
    pieceRows.push(row);
  });
  if (toCome !== undefined) {
    const at = placeFor('minutes', order[placed.length] as number, undefined, toCome.choice);
    pieces.push({
      section: at.section as Section,
      position: at.position,
      size: at.size,
      title: 'Minutes',
      outline: false,
      tree: { blocks: [{ type: 'paragraph', children: [{ type: 'text', text: MINUTES_TO_COME, bold: false, italic: false }] }] },
      pictures: [],
    });
  }
  // The boxes in print order (the template sorts again): the cover's, then the back's, each by position.
  boxes.sort(({ box: a }, { box: b }) => (a.section === b.section ? 0 : a.section === 'cover' ? -1 : 1) || a.position - b.position);
  // D5: the figures print in the members copy only.
  const figures = audience === 'members' ? extras.figures : undefined;
  const t = figures?.treasurer ?? null;
  const m = figures?.membership ?? null;
  const input: IssueRenderInput = {
    schema: 'issue-render/1',
    audience,
    edition: { masthead: MASTHEAD, title: edition.title, volume: edition.volume, issueNumber: edition.issue_number, calendarMonths, mastheadImage: null },
    standing: boxes.map(({ box }) => box),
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
  const followed = new Set(view.rows.filter((_, i) => placed[i]?.choice !== undefined).map((row) => row.item_id));
  return { input, rows: { standing: boxes.map(({ row }) => row), pieces: pieceRows }, followed };
}

/** A stored picture's bytes, by file id (the object store; R5's worker gives the real one). */
export type ImageReader = (fileId: string, objectKey: string) => Promise<Uint8Array | undefined>;

/**
 * R5a: the site keeps no picture bytes yet (the upload unit, item 24, adds the store and its reader), so a proof or a
 * snapshot reads none: each picture a piece names is refused by the renderer with an image-refused warning.
 */
export const NO_PICTURE_STORE: ImageReader = () => Promise.resolve(undefined);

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
 * The pictures each box of the input (a piece or a standing page) owns, set in its `pictures` (A14 PIC-PER-PIECE): a
 * file of the box's own version (B-1, as content/service.ts filesFor serves them; a standing page's own pinned version,
 * A13), of a type it can print, that the audience may read, named by the box's own tree. A picture a box names but does
 * not own is left for the renderer to refuse with an image-refused warning, even when another box in the copy owns it.
 * Returns the files, by id.
 */
async function ownPictures(
  db: Queryable,
  audience: ExportAudience,
  boxes: ReadonlyArray<{ box: RenderPiece | RenderStanding; row: PinnedRow }>,
): Promise<Map<string, { object_key: string; mime_type: string }>> {
  const files = new Map<string, { object_key: string; mime_type: string }>();
  // Under the hide policy no tree names a picture (printedBlocks).
  const pairs = boxes.flatMap(({ box, row }) => imageIds(box.tree).map((id) => [id, row.version_id] as const));
  if (pairs.length === 0) return files;
  const { rows } = await db.query<{ id: string; version_id: string; object_key: string; mime_type: string }>(
    `SELECT DISTINCT f.id, f.version_id, f.object_key, f.mime_type FROM stored_file f JOIN unnest($1::uuid[], $2::uuid[]) AS named (file_id, version_id)
       ON f.id = named.file_id AND f.version_id = named.version_id
     WHERE f.audience = ANY($3::text[]) AND f.mime_type IN ('image/png', 'image/jpeg')`,
    [pairs.map(([id]) => id), pairs.map(([, version]) => version), READABLE_FILES[audience]],
  );
  const owned = new Set(rows.map((row) => `${row.id}/${row.version_id}`));
  for (const { box, row } of boxes) box.pictures = imageIds(box.tree).filter((id) => owned.has(`${id}/${row.version_id}`));
  for (const row of rows) files.set(row.id, { object_key: row.object_key, mime_type: row.mime_type });
  return files;
}

/** Each picture read and printed under `action` (a fresh PNG); one that cannot be read or printed is not given. */
export async function printPictures(files: ReadonlyMap<string, { object_key: string; mime_type: string }>, action: ImageAction, read: ImageReader): Promise<RenderImage[]> {
  const printed: RenderImage[] = [];
  for (const [id, file] of files) {
    const bytes = await read(id, file.object_key);
    const png = bytes === undefined ? null : printImage(bytes, file.mime_type, action);
    if (png !== null) printed.push({ id, bytes: png });
  }
  return printed;
}

const FROZEN = new Set(['proof', 'published']);

/**
 * Each piece's place (R3a LAYOUT-RENDER): a frozen edition's pins as the freeze copied them (a pin made before 0038
 * has none); an open edition's layout, else the piece's standing place, as the freeze would copy them (editions.ts PLACE).
 */
export async function placesOf(db: Queryable, edition: EditionRow, as: ReadAs = 'now'): Promise<Map<string, Place>> {
  const { rows } = await db.query<{ item_id: string; section: Place['section']; position: number; size: Size | null }>(
    FROZEN.has(edition.status)
      ? `SELECT item_id, section, position, size FROM edition_item WHERE edition_id = $1 AND section IS NOT NULL AND position IS NOT NULL`
      : as === 'frozen'
        ? `SELECT item_id, section, position, size FROM (SELECT i.id AS item_id, ${PLACE_NAMED} ${PINNABLE}) p WHERE section IS NOT NULL AND position IS NOT NULL`
        : `SELECT item_id, section, position, size FROM edition_layout WHERE edition_id = $1
         UNION ALL
         SELECT s.item_id, s.section, s.position, s.size FROM standing_piece s
          WHERE NOT EXISTS (SELECT 1 FROM edition_layout l WHERE l.edition_id = $1 AND l.item_id = s.item_id)`,
    [edition.id],
  );
  return new Map(rows.map((row) => [row.item_id, { section: row.section, position: row.position, size: row.size ?? 'normal' }]));
}

/** C2: the Editor's saved choices (0045), which an open edition's unplaced pieces follow. */
export const savedChoices = async (db: Queryable): Promise<ChoiceRow[]> => (await db.query<ChoiceRow>(`SELECT id, kind, office_id, section, rank, size FROM layout_preference ORDER BY id`)).rows;

/**
 * C2-7: the choice each piece the freeze is about to pin follows, by item id, for the pin to keep (editions.ts); a piece
 * with a place of its own keeps that instead.
 */
export async function choicesToPin(db: Queryable, editionId: string): Promise<{ items: string[]; sections: Section[]; ranks: number[]; sizes: Size[] }> {
  const choices = await savedChoices(db);
  const { rows } = choices.length === 0 ? { rows: [] } : await db.query<{ id: string; kind: string; office_id: string }>(`SELECT i.id, i.kind, i.office_id ${PINNABLE}`, [editionId]);
  const follows = rows.flatMap((row) => {
    const choice = choiceFor(choices, row.kind, row.office_id);
    return choice === undefined ? [] : [{ id: row.id, choice }];
  });
  return { items: follows.map((f) => f.id), sections: follows.map((f) => f.choice.section), ranks: follows.map((f) => f.choice.rank), sizes: follows.map((f) => f.choice.size) };
}

/**
 * C2-3, C2-7: the choice each piece follows while it has no place: a frozen edition's as the freeze copied it into the
 * pin (none on a pin made before 0045), and never a saved one; an open edition's from `choices`, else the saved ones.
 */
async function choicesOf(db: Queryable, edition: EditionRow, choices: readonly SavedChoice[] | undefined): Promise<{ of: (row: PinnedRow) => Choice | undefined; minutes: Choice | undefined }> {
  if (FROZEN.has(edition.status)) {
    const { rows } = await db.query<Choice & { item_id: string }>(
      `SELECT item_id, choice_section AS section, choice_rank AS rank, choice_size AS size FROM edition_item WHERE edition_id = $1 AND choice_section IS NOT NULL`,
      [edition.id],
    );
    const pinned = new Map(rows.map((row) => [row.item_id, row]));
    return { of: (row) => pinned.get(row.item_id), minutes: undefined };
  }
  const saved = choices ?? (await savedChoices(db));
  return { of: (row) => choiceFor(saved, row.kind, row.office_id), minutes: choiceFor(saved, 'minutes', undefined) };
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
 * The issue-render input for `edition` as `audience` reads it, with no role check: the one build the freeze check, the
 * freeze (S11; its snapshot is this same input), the proof and buildIssueRender share. Each box's own pictures are named
 * in it, and its pin beside it. The members' figures are read for the members copy only. `followed`: the pieces that
 * print by a choice (C2). `choices`: an open edition as it would print with these in place of the saved ones (a preview).
 */
export async function issueInputFor(
  db: Queryable,
  calendar: CalendarReader,
  edition: EditionRow,
  audience: ExportAudience,
  as: ReadAs = 'now',
  floor?: Date,
  choices?: readonly SavedChoice[],
): Promise<{ view: IssueView; input: IssueRenderInput; pins: Pins; files: Map<string, { object_key: string; mime_type: string }>; imageAction: ImageAction; followed: Set<string>; minutesToCome: boolean }> {
  const view = await issueView(db, overlappingCalendar(calendar), edition, audience, as, floor);
  const imageAction = view.lens.action('image') as ImageAction;
  const places = await placesOf(db, edition, as);
  const figures = audience === 'members' ? await figuresOf(db, edition.id) : undefined;
  const follows = await choicesOf(db, edition, choices);
  // C1-5: no minutes in an OPEN issue's proof (none picked, or none this copy may read): the words where they would go.
  // Only here: the freeze's input, the sign-off copies and the finals are never read as 'proof'.
  const minutesToCome = as === 'proof' && !FROZEN.has(edition.status) && !view.rows.some((row) => row.kind === 'minutes');
  const { input, rows, followed } = inputAndRows(view, imageAction, {
    places,
    choiceOf: follows.of,
    proof: as === 'proof',
    ...(figures === undefined ? {} : { figures }),
    ...(minutesToCome ? { minutesToCome: { choice: follows.minutes } } : {}),
  });
  const files = await ownPictures(db, audience, [
    ...input.standing.map((box, i) => ({ box, row: rows.standing[i] as PinnedRow })),
    // "Minutes to come", the last piece, has no row and no picture.
    ...rows.pieces.map((row, i) => ({ box: input.pieces[i] as RenderPiece, row })),
  ]);
  return { view, input, pins: { standing: rows.standing.map(pinOf), pieces: rows.pieces.map(pinOf), events: view.entries.map((entry) => eventPin(entry, audience, view.eventLens)) }, files, imageAction, followed, minutesToCome };
}

/** A view row's pin. */
export const pinOf = (row: PinnedRow): Pin => ({ item: row.item_id, version: row.version_id });

/** S11: the sha256 of an issue-render input, as the renderer is given it (its JSON). */
export const inputSha256 = (input: IssueRenderInput): Buffer => createHash('sha256').update(JSON.stringify(input)).digest();

/**
 * S11: the input hash of each audience's copy, as the edition stands in `db`'s view of it (an open one as 'frozen': as
 * its freeze would pin it, A17); none before the volume and issue are set.
 */
export async function issueInputHashes(db: Queryable, calendar: CalendarReader, edition: EditionRow, as: ReadAs = 'now'): Promise<{ members: Buffer; public: Buffer } | undefined> {
  if (edition.volume === null || edition.issue_number === null) return undefined;
  return {
    members: inputSha256((await issueInputFor(db, calendar, edition, 'members', as)).input),
    public: inputSha256((await issueInputFor(db, calendar, edition, 'public', as)).input),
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
  const { input, imageAction, files } = await issueInputFor(deps.db, deps.calendar, edition, audience);
  const images = await printPictures(files, imageAction, deps.readImage);
  const at = edition.frozen_at ?? (deps.now ?? (() => new Date()))();
  return { input, images, imageAction, creationSeconds: Math.floor(at.getTime() / 1000) };
}
