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
//   events     every entry in the grids, no per-day cap; in the public copy a
//              members event is its date and area only. A member's home is
//              "A member's home" and its area, with the host office's role
//              alias; a business is its name, address and city;
//   images     each picture drawn under the audience's image policy
//              (issue-images.ts), and only from a stored picture the
//              audience may read; a hidden one leaves the tree.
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
import { MEMBERS_EVENT_TITLE, type ExportAudience, areaLabel, eventTitle, monthsBetween, startTime } from '../newsletter/content-json.js';
import { type CalendarReader, type IssueView, issueView } from '../newsletter/export.js';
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
  standing: Array<{ tree: Tree }>;
  offices: Array<{ title: string; holders: string[] }>;
  pieces: RenderPiece[];
  treasurer: null;
  events: RenderEvent[];
  puzzle: null;
  ballot: null;
}

/** An event as `audience` reads it in print. */
export function renderEvent(entry: Entry, aliasOf: ReadonlyMap<string, string>, audience: ExportAudience): RenderEvent {
  const area = areaLabel(entry);
  if (audience === 'public' && entry.visibility === 'members') {
    return { date: entry.localDate, time: '', title: MEMBERS_EVENT_TITLE, venue: '', location: area, phone: '', url: '' };
  }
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
    date: entry.localDate,
    time: startTime(entry) ?? '',
    title: eventTitle(entry),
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
 * the tree; otherwise each stays, and the renderer draws those it is given and names the rest in an
 * image-refused warning.
 */
export function issueRenderInput(view: IssueView, imageAction: ImageAction = 'show'): IssueRenderInput {
  const { audience, edition } = view;
  if (edition.volume === null || edition.issue_number === null) throw new ConnectError('set the volume and issue number before the issue is built', Code.FailedPrecondition);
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
      return { slot: SLOT_OF[item.kind] ?? 'general', title: item.title, outline: item.kind === 'minutes', tree: { blocks } };
    }),
    treasurer: null,
    events: view.entries.map((entry) => renderEvent(entry, view.aliasOf, audience)),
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

/** The pictures the input draws, each read and printed under `action`; those that cannot be leave the input. */
async function printedImages(db: Queryable, view: IssueView, action: ImageAction, read: ImageReader): Promise<Map<string, Buffer>> {
  const printed = new Map<string, Buffer>();
  if (action === 'hide') return printed;
  const ids = [...new Set(view.items.flatMap((item) => imageIds(item.tree)))];
  if (ids.length === 0) return printed;
  const { rows } = await db.query<{ id: string; object_key: string; mime_type: string }>(
    `SELECT id, object_key, mime_type FROM stored_file WHERE id = ANY($1::uuid[]) AND audience = ANY($2::text[]) AND mime_type IN ('image/png', 'image/jpeg')`,
    [ids, READABLE_FILES[view.audience]],
  );
  for (const row of rows) {
    const bytes = await read(row.id, row.object_key);
    const png = bytes === undefined ? null : printImage(bytes, row.mime_type, action);
    if (png !== null) printed.set(row.id, png);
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
  const view = await issueView(deps.db, deps.calendar, edition, audience);
  const imageAction = view.lens.action('image') as ImageAction;
  const printed = await printedImages(deps.db, view, imageAction, deps.readImage);
  const input = issueRenderInput(view, imageAction);
  const at = edition.frozen_at ?? (deps.now ?? (() => new Date()))();
  return { input, images: [...printed].map(([id, bytes]) => ({ id, bytes })), imageAction, creationSeconds: Math.floor(at.getTime() / 1000) };
}
