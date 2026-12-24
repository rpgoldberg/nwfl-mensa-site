// ============================================================================
// NEWS-RENDER R2: the Editor's layout of an issue (D3) and the pieces printed
// in every issue (0038). The Editor (nwfl-office-editor) and the Admin only.
//
//   GetEditionLayout    an edition's pieces with their places: while it is
//                       open, the pieces picked for it (published, or ready
//                       or approved) and edition_layout; once frozen, its pins
//                       as the freeze copied them, read only (no token). Also
//                       the standing pieces, and the published pages not yet
//                       standing.
//   SaveEditionLayout   replaces an OPEN edition's layout whole, under the
//                       edition's row lock (the freeze's lock), when the token
//                       is the layout's current one. A piece not picked for it
//                       is refused; so is a save by someone the lens withholds
//                       a picked piece from (they would drop places they
//                       cannot see). Audited as layout_save on the edition.
//   SaveStandingPieces  replaces the standing pieces whole (pages only, on the
//                       cover or the back), under a table lock, when the token
//                       is the current one. Audited per piece added, moved or
//                       removed, on the piece.
//
// The freeze (editions.ts) copies a piece's place into its pin: its edition
// place, else its standing place. A token is a hash of the rows, so a page
// opened before someone else's save sends a stale one and saves nothing.
// ============================================================================
import { createHash } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireUser } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import {
  type ContentItem,
  type ContentService,
  type GetEditionLayoutResponse,
  GetEditionLayoutResponseSchema,
  LayoutPieceSchema,
  type LayoutPiece,
  LayoutPlaceSchema,
  type LayoutPlace,
  LayoutSection,
  PieceSize,
  PrintPlaceSchema,
} from '../gen/nwfl/mensa/v1/content_pb.js';
import { calendarSource } from '../events/service.js';
import type { StructuredLogger } from '../platform/logger.js';
import { type PrintedBox, proofOrder } from '../render/proof.js';
import { EDITION_SELECT, EDITOR_OFFICE, type EditionRow, editionMessages } from './editions.js';
import { KIND_NAMES } from './enums.js';
import { LISTED_KIND, LISTED_KINDS } from './readable.js';
import { officerItem } from './workflow.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN = new Set(['planning', 'collecting', 'drafting']);

/** The sections, in print order, as stored. COVER to FILLER are an edition's; COVER and BACK the standing pieces'. */
export const SECTION_WORDS: ReadonlyArray<readonly [string, LayoutSection]> = [
  ['cover', LayoutSection.COVER],
  ['front', LayoutSection.FRONT],
  ['column', LayoutSection.COLUMN],
  ['article', LayoutSection.ARTICLE],
  ['flyer', LayoutSection.FLYER],
  ['notes', LayoutSection.NOTES],
  ['end', LayoutSection.END],
  ['filler', LayoutSection.FILLER],
  ['back', LayoutSection.BACK],
];
export const SECTION_OF = new Map(SECTION_WORDS);
export const SECTION_NAME = new Map(SECTION_WORDS.map(([word, value]) => [value, word]));
const PRINT_ORDER = SECTION_WORDS.map(([word]) => word);
export const EDITION_SECTIONS = new Set(PRINT_ORDER.filter((word) => word !== 'back'));
const STANDING_SECTIONS = new Set(['cover', 'back']);
const SIZE_WORDS: ReadonlyArray<readonly [string, PieceSize]> = [
  ['small', PieceSize.SMALL],
  ['normal', PieceSize.NORMAL],
  ['large', PieceSize.LARGE],
];
export const SIZE_OF = new Map(SIZE_WORDS);
export const SIZE_NAME = new Map(SIZE_WORDS.map(([word, value]) => [value, word]));

/** At most this many places in one save: an issue holds a few dozen pieces. */
const MAX_PLACES = 500;

/** The pieces picked for an open edition: its published newsletter pieces, and those ready or approved for it. */
const PICKED = `SELECT i.id FROM content_item i
     LEFT JOIN content_version l ON l.id = i.live_version_id
     LEFT JOIN content_version w ON w.id = i.working_version_id
   WHERE ${LISTED_KIND}
     AND ((i.state = 'published' AND l.target_newsletter AND l.edition_id = $1)
       OR (w.status IN ('ready', 'cleared') AND w.edition_id = $1))`;

/** A place as stored. */
interface PlaceRow {
  item_id: string;
  section: string | null;
  position: number | null;
  size: string | null;
}
/** A place to store: every column set. */
type Stored = { [K in keyof PlaceRow]: NonNullable<PlaceRow[K]> };

export const STALE_LAYOUT = 'The layout was changed by someone else since you opened it. Nothing was saved: open it again.';
export const STALE_STANDING = 'The pieces printed in every issue were changed by someone else since you opened them. Nothing was saved: open them again.';
export const FROZEN_LAYOUT = 'This issue is frozen for print: its layout cannot be changed now.';
export const NOT_PICKED = 'A piece in the layout is not picked for this issue. Open the layout again.';
export const WITHHELD_LAYOUT = 'Part of this issue is withheld from you; an officer who can see all of it must set its layout.';

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const precondition = (message: string): ConnectError => new ConnectError(message, Code.FailedPrecondition);

/** The Editor or the Admin (as editions.ts requireEditor). */
function requireEditor(caller: Caller): void {
  const roles = requireUser(caller);
  if (!roles.admin && !roles.offices.includes(EDITOR_OFFICE)) throw new ConnectError('not permitted', Code.PermissionDenied);
}

/** The token of a set of places: a hash of its rows in item order. */
export function placesToken(rows: readonly PlaceRow[]): string {
  const canonical = [...rows].sort((a, b) => (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0)).map((r) => [r.item_id, r.section, r.position, r.size]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('base64url');
}

/** Print order: the section's place in the issue, then the position; a piece with no place after every placed one. */
function byPrintOrder(a: PlaceRow, b: PlaceRow): number {
  const rank = (row: PlaceRow): number => (row.section === null ? PRINT_ORDER.length : PRINT_ORDER.indexOf(row.section));
  // FIX-R2-1 S-3: a tie at one place (never made by the API, which refuses it) reads in item id order.
  return rank(a) - rank(b) || (a.position ?? 0) - (b.position ?? 0) || (a.item_id < b.item_id ? -1 : a.item_id > b.item_id ? 1 : 0);
}

/**
 * The places of a save, checked as a whole: each piece once, an id, a section of `sections`, a position 1-999, a
 * size (NORMAL when none is given), and one piece per place. `outside` is the message for a section not in them.
 */
export function checkPlaces(places: readonly LayoutPlace[], sections: ReadonlySet<string>, outside: string): Stored[] {
  if (places.length > MAX_PLACES) throw invalid(`At most ${MAX_PLACES} pieces can be placed.`);
  const items = new Set<string>();
  const spots = new Set<string>();
  return places.map((p) => {
    if (!UUID.test(p.itemId)) throw invalid('A piece in the layout is not an id.');
    const section = SECTION_NAME.get(p.section);
    if (section === undefined || p.section === LayoutSection.UNSPECIFIED) throw invalid('Choose a section for every piece.');
    if (!sections.has(section)) throw invalid(outside);
    if (!Number.isInteger(p.position) || p.position < 1 || p.position > 999) throw invalid('A position is a number from 1 to 999.');
    const size = p.size === PieceSize.UNSPECIFIED ? 'normal' : SIZE_NAME.get(p.size);
    if (size === undefined) throw invalid('Choose a size for every piece.');
    if (items.has(p.itemId)) throw invalid('A piece is placed twice.');
    items.add(p.itemId);
    const spot = `${section}:${p.position}`;
    if (spots.has(spot)) throw invalid('Two pieces are in the same place.');
    spots.add(spot);
    return { item_id: p.itemId, section, position: p.position, size };
  });
}

const placeMessage = (row: PlaceRow): LayoutPlace | undefined =>
  row.section === null || row.position === null
    ? undefined
    : create(LayoutPlaceSchema, { itemId: row.item_id, section: SECTION_OF.get(row.section) as LayoutSection, position: row.position, size: SIZE_OF.get(row.size ?? 'normal') as PieceSize });

/**
 * Each row's piece as the caller may see it, in the rows' order, with where it prints (C1-7) when `turns` say;
 * `hidden` counts the pieces the lens withholds.
 */
export async function piecesOf(client: TxClient, caller: Caller, rows: readonly PlaceRow[], turns?: ReadonlyMap<string, PrintedBox>): Promise<{ pieces: LayoutPiece[]; hidden: number }> {
  const pieces: LayoutPiece[] = [];
  let hidden = 0;
  for (const row of rows) {
    const item = await officerItem(client, row.item_id, caller);
    // A kind no issue prints (readable.ts), whatever row names it.
    if (item !== undefined && !(LISTED_KINDS as readonly string[]).includes(KIND_NAMES.get(item.kind) as string)) continue;
    if (item === undefined) {
      hidden += 1;
      continue;
    }
    const place = placeMessage(row);
    const turn = turns?.get(row.item_id);
    const printPlace = turn === undefined ? undefined : create(PrintPlaceSchema, { section: SECTION_OF.get(turn.section) as LayoutSection, turn: turn.turn });
    pieces.push(create(LayoutPieceSchema, { item, ...(place !== undefined ? { place } : {}), ...(printPlace !== undefined ? { printPlace } : {}), ...(turn?.byChoice === true ? { byChoice: true } : {}) }));
  }
  return { pieces, hidden };
}

const titleOf = (item: ContentItem | undefined): string => item?.working?.title ?? item?.live?.title ?? item?.slug ?? '';

async function standingRows(client: TxClient): Promise<PlaceRow[]> {
  return (await client.query<PlaceRow>(`SELECT item_id, section, position, size FROM standing_piece`)).rows.sort(byPrintOrder);
}

/** The places of an open edition's picked pieces (none for an unplaced one), and its layout rows. */
export async function openPlaces(client: TxClient, editionId: string): Promise<{ picked: PlaceRow[]; layout: PlaceRow[] }> {
  const layout = (await client.query<PlaceRow>(`SELECT item_id, section, position, size FROM edition_layout WHERE edition_id = $1`, [editionId])).rows;
  const ids = (await client.query<{ id: string }>(PICKED, [editionId])).rows.map((r) => r.id);
  const placed = new Map(layout.map((row) => [row.item_id, row]));
  const picked = ids.map((id) => placed.get(id) ?? { item_id: id, section: null, position: null, size: null });
  return { picked, layout };
}

/** The copy whose proof a caller is shown: the members copy, or the public one for the Admin outside the members group. */
export const copyOf = (caller: Caller): 'members' | 'public' => (caller.audience === 'public' ? 'public' : 'members');

/**
 * The layout response for an edition, read inside `client`'s transaction. C1-7: each piece says where it prints in the
 * proof of the copy the caller reads (the members copy, or the public one for the Admin outside the members group).
 */
async function layoutOf(client: TxClient, caller: Caller, edition: EditionRow, logger: StructuredLogger): Promise<GetEditionLayoutResponse> {
  const printed = await proofOrder(client, calendarSource(client, logger), edition, copyOf(caller));
  const turns = new Map(printed.flatMap((box) => (box.item === undefined ? [] : [[box.item, box] as const])));
  const open = OPEN.has(edition.status);
  let rows: PlaceRow[];
  let layoutToken = '';
  if (open) {
    const { picked, layout } = await openPlaces(client, edition.id);
    rows = picked;
    layoutToken = placesToken(layout);
  } else {
    // FIX-R2-1 N-6: a taken-down pin is left out, as the issue leaves it out.
    rows = (await client.query<PlaceRow>(`SELECT item_id, section, position, size FROM edition_item WHERE edition_id = $1 AND taken_down_at IS NULL`, [edition.id])).rows;
  }
  const { pieces } = await piecesOf(client, caller, rows.sort(byPrintOrder), turns);
  // The unplaced, by title then id, after the placed ones.
  const placed = pieces.filter((p) => p.place !== undefined);
  const unplaced = pieces.filter((p) => p.place === undefined).sort((a, b) => titleOf(a.item).localeCompare(titleOf(b.item)) || ((a.item?.id ?? '') < (b.item?.id ?? '') ? -1 : 1));
  const standing = await standingRows(client);
  const { pieces: standingPieces } = await piecesOf(client, caller, standing, turns);
  const pageItems: ContentItem[] = [];
  const pages = await client.query<{ id: string }>(
    `SELECT i.id FROM content_item i JOIN content_version v ON v.id = i.live_version_id
      WHERE i.kind = 'page' AND i.state = 'published' AND v.visibility <> 'officers' AND NOT EXISTS (SELECT 1 FROM standing_piece s WHERE s.item_id = i.id)
      ORDER BY i.updated_at DESC, i.id LIMIT 200`,
  );
  for (const { id } of pages.rows) {
    const item = await officerItem(client, id, caller);
    if (item !== undefined) pageItems.push(item);
  }
  const [message] = await editionMessages(client, [edition]);
  return create(GetEditionLayoutResponseSchema, {
    edition: message,
    pieces: [...placed, ...unplaced],
    standing: standingPieces,
    pageItems,
    layoutToken,
    standingToken: placesToken(standing),
  });
}

export async function loadEdition(client: TxClient, id: string, lock: boolean): Promise<EditionRow> {
  if (!UUID.test(id)) throw invalid('edition_id is not an id');
  const { rows } = await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1${lock ? ' FOR UPDATE OF e' : ''}`, [id]);
  const row = rows[0];
  if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
  return row;
}

export function layoutHandlers(deps: { db: Db; logger: StructuredLogger }): Partial<ServiceImpl<typeof ContentService>> {
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };

  return {
    getEditionLayout: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      return tx(async (client) => layoutOf(client, caller, await loadEdition(client, request.editionId, false), deps.logger));
    },

    saveEditionLayout: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const places = checkPlaces(request.places, EDITION_SECTIONS, 'The back holds only the pieces printed in every issue.');
      return tx(async (client) => {
        // The edition's row lock, as the freeze takes it: a save and a freeze never interleave.
        const edition = await loadEdition(client, request.editionId, true);
        if (!OPEN.has(edition.status)) throw precondition(FROZEN_LAYOUT);
        // FIX-R2-1 S-3: no cover place a standing piece holds; the share lock waits out a standing save (EXCLUSIVE).
        await client.query(`LOCK TABLE standing_piece IN SHARE MODE`);
        const held = new Set((await client.query<{ position: number }>(`SELECT position FROM standing_piece WHERE section = 'cover'`)).rows.map((r) => r.position));
        const clash = places.find((p) => p.section === 'cover' && held.has(p.position));
        if (clash !== undefined) throw precondition(`Page 1 place ${clash.position} holds a piece printed in every issue. Choose another place on page 1.`);
        const { picked, layout } = await openPlaces(client, edition.id);
        if (request.layoutToken !== placesToken(layout)) throw new ConnectError(STALE_LAYOUT, Code.Aborted);
        const ids = new Set(picked.map((row) => row.item_id));
        if (places.some((p) => !ids.has(p.item_id))) throw precondition(NOT_PICKED);
        // A save replaces the layout whole: never by someone who cannot see every picked piece.
        if ((await piecesOf(client, caller, picked)).hidden > 0) throw precondition(WITHHELD_LAYOUT);
        await client.query(`DELETE FROM edition_layout WHERE edition_id = $1`, [edition.id]);
        for (const p of places) {
          await client.query(`INSERT INTO edition_layout (edition_id, item_id, section, position, size) VALUES ($1, $2, $3, $4, $5)`, [edition.id, p.item_id, p.section, p.position, p.size]);
        }
        await recordAudit(client, caller, { action: 'layout_save', subjectKind: 'edition', subjectId: edition.id, payload: { placed: places.length } });
        return { layout: await layoutOf(client, caller, edition, deps.logger) };
      });
    },

    saveStandingPieces: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const places = checkPlaces(request.places, STANDING_SECTIONS, 'A piece printed in every issue goes on the cover or the back.');
      return tx(async (client) => {
        // Writers queue here; readers (and the freeze's read) do not wait.
        await client.query(`LOCK TABLE standing_piece IN EXCLUSIVE MODE`);
        const current = await standingRows(client);
        if (request.standingToken !== placesToken(current)) throw new ConnectError(STALE_STANDING, Code.Aborted);
        const named = new Map(
          (
            await client.query<{ id: string; kind: string; state: string; visibility: string | null }>(
              `SELECT i.id, i.kind, i.state, coalesce(l.visibility, w.visibility) AS visibility FROM content_item i
                 LEFT JOIN content_version l ON l.id = i.live_version_id LEFT JOIN content_version w ON w.id = i.working_version_id WHERE i.id = ANY($1)`,
              [places.map((p) => p.item_id)],
            )
          ).rows.map((r) => [r.id, r]),
        );
        if (places.some((p) => named.get(p.item_id)?.kind !== 'page')) throw precondition('Only a page can be printed in every issue.');
        // FIX-R2-1 B-1: never a taken-down page, never an officers-only one (0003: officers never in the newsletter).
        if (places.some((p) => named.get(p.item_id)?.state === 'withdrawn')) throw precondition('A page that was taken down cannot be printed in every issue.');
        if (places.some((p) => named.get(p.item_id)?.visibility === 'officers')) throw precondition('An officers-only page is never printed in the newsletter.');
        // N-5: the caller's view of each page NAMED, not only of the rows already standing.
        if ((await piecesOf(client, caller, places)).hidden > 0) throw precondition('A page withheld from you cannot be added; an officer who can see all of it must add it.');
        // S-3: no cover place an open issue's layout uses (its saves wait on this table lock).
        const used = new Set(
          (
            await client.query<{ position: number }>(
              `SELECT l.position FROM edition_layout l JOIN edition e ON e.id = l.edition_id WHERE l.section = 'cover' AND e.status IN ('planning', 'collecting', 'drafting')`,
            )
          ).rows.map((r) => r.position),
        );
        const clash = places.find((p) => p.section === 'cover' && used.has(p.position));
        if (clash !== undefined) throw precondition(`Page 1 place ${clash.position} is used in the layout of an issue not frozen yet. Choose another place on page 1.`);
        if ((await piecesOf(client, caller, current)).hidden > 0) throw precondition('Part of the pieces printed in every issue is withheld from you; an officer who can see all of them must change them.');
        await client.query(`DELETE FROM standing_piece`);
        for (const p of places) {
          await client.query(`INSERT INTO standing_piece (item_id, section, position, size) VALUES ($1, $2, $3, $4)`, [p.item_id, p.section, p.position, p.size]);
        }
        // One audit row per piece added, moved or removed, on the piece; the place in fixed words only.
        const before = new Map(current.map((row) => [row.item_id, row]));
        const after = new Map(places.map((row) => [row.item_id, row]));
        for (const p of places) {
          const was = before.get(p.item_id);
          if (was !== undefined && was.section === p.section && was.position === p.position && was.size === p.size) continue;
          await recordAudit(client, caller, {
            action: was === undefined ? 'standing_add' : 'standing_move',
            subjectKind: 'content_item',
            subjectId: p.item_id,
            itemId: p.item_id,
            payload: { section: p.section, position: p.position, size: p.size },
          });
        }
        for (const row of current) {
          if (!after.has(row.item_id)) await recordAudit(client, caller, { action: 'standing_remove', subjectKind: 'content_item', subjectId: row.item_id, itemId: row.item_id });
        }
        const standing = await standingRows(client);
        return { standing: (await piecesOf(client, caller, standing)).pieces, standingToken: placesToken(standing) };
      });
    },
  };
}
