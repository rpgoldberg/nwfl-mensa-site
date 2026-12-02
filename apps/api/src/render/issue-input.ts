// ============================================================================
// NEWS-RENDER R1: the `issue-render/1` input for one edition and one
// audience, built from PR2a's export view (newsletter/export.ts issueView):
// every piece, event and title as that audience's lens gives it, never the
// stored text. The renderer (prepare.ts) then validates it to the field.
//
//   pieces     in print order; a slot by kind until R2's layout sets one
//              (SLOT_OF); a minutes piece is an outline (I., A., 1., a.);
//              a members piece in the public copy is its summary and the
//              members placeholder, never its body;
//   offices    the roster on the first day of the first grid month;
//   events     every entry in the grids, no per-day cap, and one still
//              running when the grids begin (on their first day); a
//              multi-day event prints its end. In the public copy a members
//              event is its date and area only. A member's home is "A
//              member's home" and its area, with the host office's role
//              alias; a business is its name, address and city;
//   images     each picture drawn under the audience's image policy
//              (issue-images.ts), and only from a file of the piece's own
//              version that the audience may read (FIX-R1-1 B-1); a hidden
//              one leaves the tree.
//
// Who may build one: the Editor or the Admin (item 20), never for an
// audience wider than their own. Not audited here: the RPC or job that
// renders (R5a) records one row per render.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type { Caller } from '../auth/caller.js';
import { requireEditor } from '../content/editions.js';
import type { EditionRow } from '../content/editions.js';
import type { Block, Tree } from '../content/tree.js';
import type { Db } from '../db/pool.js';
import type { Entry } from '../events/service.js';
import { addDays, localDateOf } from '../events/zone.js';
import { MEMBERS_EVENT_TITLE, type ExportAudience, areaLabel, eventTitle, monthsBetween, startTime } from '../newsletter/content-json.js';
import { type CalendarReader, type IssueView, type PinnedRow, issueView } from '../newsletter/export.js';
import type { ImageAction } from '../pdf/images.js';
import { printImage } from './issue-images.js';
import type { RenderImage } from './prepare.js';

type Queryable = Pick<Db, 'query'>;

/** The masthead until an edition carries its own (A10: the slice that adds the field adds its cap). */
export const MASTHEAD = 'Pensa Mensa';
/** The renderer's limit on the calendar's months (prepare.ts). */
export const MAX_CALENDAR_MONTHS = 3;

export type Slot = 'front' | 'column' | 'general' | 'end';
/** Where a piece prints until R2's layout places it. */
export const SLOT_OF: Readonly<Record<string, Slot>> = {
  president_report: 'front',
  announcement: 'front',
  treasurer_summary: 'front',
  minutes: 'front',
  article: 'general',
  document: 'end',
  page: 'end',
};

export interface RenderPiece {
  slot: Slot;
  title: string;
  outline: boolean;
  tree: Tree;
  /** R5a (A14 PIC-PER-PIECE): the pictures this piece owns, the only ones the renderer draws in it. */
  pictures: string[];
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
  standing: Array<{ tree: Tree }>;
  offices: Array<{ title: string; holders: string[] }>;
  pieces: RenderPiece[];
  treasurer: null;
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
    // venue.phone comes with R2 (0038); a member's phone never prints (D3).
    phone: '',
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
 * The issue-render input from the audience's view. Under an image policy of "hide" every picture leaves
 * the tree; otherwise each stays, and the renderer draws those it is given and its piece owns (`pictures`,
 * filled by buildIssueRender) and names the rest in an image-refused warning. A `proof` (R5a, A12) is built
 * without the volume and issue number when they are not set yet (its notes say so); anything else needs them.
 */
export function issueRenderInput(view: IssueView, imageAction: ImageAction = 'show', options: { proof?: boolean } = {}): IssueRenderInput {
  const { audience, edition } = view;
  if (options.proof !== true && (edition.volume === null || edition.issue_number === null)) {
    throw new ConnectError('set the volume and issue number before the issue is built', Code.FailedPrecondition);
  }
  const calendarMonths = monthsBetween(view.grid.from, view.grid.to);
  if (calendarMonths.length > MAX_CALENDAR_MONTHS) throw new ConnectError(`the calendar covers more than ${MAX_CALENDAR_MONTHS} months`, Code.FailedPrecondition);
  return {
    schema: 'issue-render/1',
    audience,
    edition: { masthead: MASTHEAD, title: edition.title, volume: edition.volume, issueNumber: edition.issue_number, calendarMonths, mastheadImage: null },
    standing: [],
    offices: view.offices.map((office) => ({
      title: office.title,
      // A vacant term has no holder (office_term_holder_unless_vacant).
      holders: office.terms.filter((term) => term.holderDisplayName !== '').map((term) => term.holderDisplayName),
    })),
    pieces: view.items.map((item) => {
      // The public copy of a members piece: its summary and the placeholder; its body never travels.
      const withheld = audience === 'public' && item.visibility === 'members';
      const blocks: Block[] = withheld
        ? [...(item.summary === null || item.summary === '' ? [] : [{ type: 'paragraph' as const, children: [{ type: 'text' as const, text: item.summary, bold: false, italic: false }] }]), { type: 'members', children: [] }]
        : imageAction === 'hide'
          ? filterImages(item.tree.blocks, () => false)
          : item.tree.blocks;
      return { slot: SLOT_OF[item.kind] ?? 'general', title: item.title, outline: item.kind === 'minutes', tree: { blocks }, pictures: [] };
    }),
    treasurer: null,
    events: view.entries.map((entry) => renderEvent(entry, view.aliasOf, audience, view.grid.from)),
    puzzle: null,
    ballot: null,
  };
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
 * The pictures each piece of the input owns, set in its `pictures` (A14 PIC-PER-PIECE): a file of the piece's own
 * version (B-1, as content/service.ts filesFor serves them), of a type it can print, that the audience may read,
 * named by the piece's own tree. A picture a piece names but does not own is left for the renderer to refuse with an
 * image-refused warning, even when another piece in the copy owns it. Returns the files, by id.
 */
async function ownPictures(db: Queryable, view: IssueView, input: IssueRenderInput, action: ImageAction): Promise<Map<string, { object_key: string; mime_type: string }>> {
  const files = new Map<string, { object_key: string; mime_type: string }>();
  if (action === 'hide') return files;
  // input.pieces and view.rows are the same pieces, in the same order (issueRenderInput maps view.items, built from view.rows).
  const pairs = input.pieces.flatMap((piece, index) => imageIds(piece.tree).map((id) => [id, (view.rows[index] as PinnedRow).version_id] as const));
  if (pairs.length === 0) return files;
  const { rows } = await db.query<{ id: string; version_id: string; object_key: string; mime_type: string }>(
    `SELECT DISTINCT f.id, f.version_id, f.object_key, f.mime_type FROM stored_file f JOIN unnest($1::uuid[], $2::uuid[]) AS named (file_id, version_id)
       ON f.id = named.file_id AND f.version_id = named.version_id
     WHERE f.audience = ANY($3::text[]) AND f.mime_type IN ('image/png', 'image/jpeg')`,
    [pairs.map(([id]) => id), pairs.map(([, version]) => version), READABLE_FILES[view.audience]],
  );
  const owned = new Set(rows.map((row) => `${row.id}/${row.version_id}`));
  input.pieces.forEach((piece, index) => {
    const version = (view.rows[index] as PinnedRow).version_id;
    piece.pictures = imageIds(piece.tree).filter((id) => owned.has(`${id}/${version}`));
  });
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

/**
 * The issue-render input for `edition` as `audience` reads it, with its pictures. The Editor or the
 * Admin only (item 20); members only for a caller who is one.
 */
export async function buildIssueRender(deps: BuildDeps, caller: Caller, edition: EditionRow, audience: ExportAudience): Promise<BuiltIssue> {
  requireEditor(caller);
  // Never an audience wider than the caller's own (as GetEditionIssue): the Admin without the members group builds the public copy only.
  if (audience === 'members' && caller.audience === 'public') throw new ConnectError('not permitted', Code.PermissionDenied);
  return (await issueBuild(deps, edition, audience)).built;
}

/**
 * The build itself, for a caller already checked (buildIssueRender, the proof) or for the freeze's snapshot, which
 * keeps both copies whoever freezes. `proof` (R5a): an open edition's proof view (export.ts proofItems), and no
 * volume or issue number needed. Also gives the view it was built from.
 */
export async function issueBuild(deps: BuildDeps, edition: EditionRow, audience: ExportAudience, options: { proof?: boolean } = {}): Promise<{ built: BuiltIssue; view: IssueView }> {
  const view = await issueView(deps.db, overlappingCalendar(deps.calendar), edition, audience, options);
  const imageAction = view.lens.action('image') as ImageAction;
  const input = issueRenderInput(view, imageAction, options);
  const files = await ownPictures(deps.db, view, input, imageAction);
  const images = await printPictures(files, imageAction, deps.readImage);
  const at = edition.frozen_at ?? (deps.now ?? (() => new Date()))();
  return { built: { input, images, imageAction, creationSeconds: Math.floor(at.getTime() / 1000) }, view };
}
