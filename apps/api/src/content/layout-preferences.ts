// ============================================================================
// COMPOSE C2: the layout choices the Editor keeps for later issues ("From now
// on"; 0045 layout_preference). The Editor (nwfl-office-editor) and the Admin
// only, checked here whatever a page sends.
//
//   ListLayoutPreferences    the choices in print order, and a token of them.
//   PreviewLayoutPreference  what a choice would do: this open issue and the
//                            next open one, before and after, each built by the
//                            proof's own build (render/proof.ts proofOrder) with
//                            the saved choices and with the rows the save would
//                            write. In the caller's copy, with the titles that
//                            copy gives; a piece that copy does not print is
//                            counted, never named. Writes nothing.
//   SaveLayoutPreference     makes the same preview again, under the choices'
//                            table lock and both issues' row locks, and saves
//                            only when its token is the one sent: what is saved
//                            is what was shown, and a call with no preview saves
//                            nothing. Refused to someone a piece of either issue
//                            is withheld from, as the layout's own save is.
//   RemoveLayoutPreference   deletes one row, and changes no other, when the
//                            token is the list's current one.
//
// A save and a freeze: the freeze holds its issue's row and reads the choices
// once, into its pins (issue-input.ts choicesToPin). A save that waited for it
// finds the issue frozen, or its preview changed, and saves nothing; a freeze
// after a save finds its checked hash stale. Each save and removal is audited in
// fixed words: the kind, the section, the size, and the office's id.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { create, toBinary } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireEditor } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { calendarSource } from '../events/service.js';
import {
  type ChoiceSpot,
  ChoiceSpotSchema,
  ChoiceWhere,
  type ContentService,
  type IssueOrder,
  IssueOrderSchema,
  type LayoutPreference,
  type LayoutPreferenceChange,
  LayoutPreferenceSchema,
  LayoutSection,
  PieceSize,
  type PreviewLayoutPreferenceResponse,
  PreviewLayoutPreferenceResponseSchema,
  type PrintedPiece,
  PrintedPieceSchema,
} from '../gen/nwfl/mensa/v1/content_pb.js';
import type { StructuredLogger } from '../platform/logger.js';
import { type ChoiceRow, type Section, type Size, choiceFor, savedChoices } from '../render/issue-input.js';
import { type PrintedBox, proofOrder } from '../render/proof.js';
import { EDITION_SELECT, type EditionRow, editionMessages } from './editions.js';
import { KINDS, KIND_NAMES } from './enums.js';
import { EDITION_SECTIONS, SECTION_NAME, SECTION_OF, SECTION_WORDS, SIZE_NAME, SIZE_OF, copyOf, loadEdition, openPlaces, piecesOf } from './layout.js';
import { type Change, type Where, spotsOf, whereOf, withChoice } from './preferences.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN = ['planning', 'collecting', 'drafting'];

export const STALE_PREVIEW = 'Something changed since you looked at this choice. Nothing was saved: look at what it does now, then save it.';
export const STALE_CHOICES = 'Your saved choices changed since you opened the list. Nothing was removed: open it again.';
export const FROZEN_CHOICE = 'This issue is frozen for print. Nothing was saved: make the choice from an issue that is still open.';
export const WITHHELD_CHOICE = 'Part of an issue this choice would change is withheld from you; an officer who can see all of it must save it.';

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const precondition = (message: string): ConnectError => new ConnectError(message, Code.FailedPrecondition);

/** The token of the saved choices: a hash of the rows. */
const choicesToken = (rows: readonly ChoiceRow[]): string =>
  createHash('sha256')
    .update(JSON.stringify([...rows].sort((a, b) => (a.id < b.id ? -1 : 1)).map((r) => [r.id, r.kind, r.office_id, r.section, r.rank, r.size])))
    .digest('base64url');

const PRINT_ORDER = SECTION_WORDS.map(([word]) => word);
const inOrder = (rows: readonly ChoiceRow[]): ChoiceRow[] =>
  [...rows].sort((a, b) => PRINT_ORDER.indexOf(a.section) - PRINT_ORDER.indexOf(b.section) || a.rank - b.rank || (a.id < b.id ? -1 : 1));

type Titles = ReadonlyMap<string, string>;
const officeTitles = async (client: TxClient): Promise<Titles> => new Map((await client.query<{ id: string; title: string }>(`SELECT id, title FROM office`)).rows.map((row) => [row.id, row.title]));

function spotMessage(where: Where, rows: readonly ChoiceRow[], offices: Titles): ChoiceSpot {
  switch (where.at) {
    case 'usual':
      return create(ChoiceSpotSchema, { where: ChoiceWhere.USUAL });
    case 'first':
      return create(ChoiceSpotSchema, { where: ChoiceWhere.FIRST });
    case 'kind':
      return create(ChoiceSpotSchema, { where: ChoiceWhere.AFTER_KIND, kind: KINDS[where.kind] as number });
    case 'choice': {
      const row = rows.find((r) => r.id === where.id) as ChoiceRow;
      return create(ChoiceSpotSchema, { where: ChoiceWhere.AFTER_CHOICE, choiceId: row.id, kind: KINDS[row.kind] as number, officeTitle: offices.get(row.office_id ?? '') ?? '' });
    }
  }
}

/** A spot as asked; undefined while none is. */
function whereAsked(spot: ChoiceSpot | undefined): Where | undefined {
  switch (spot?.where) {
    case undefined:
    case ChoiceWhere.UNSPECIFIED:
      return undefined;
    case ChoiceWhere.USUAL:
      return { at: 'usual' };
    case ChoiceWhere.FIRST:
      return { at: 'first' };
    case ChoiceWhere.AFTER_KIND:
      return { at: 'kind', kind: KIND_NAMES.get(spot.kind) ?? '' };
    case ChoiceWhere.AFTER_CHOICE:
      return { at: 'choice', id: spot.choiceId };
    default:
      throw invalid('Choose a place in the section from the list.');
  }
}

const choiceMessage = (row: ChoiceRow, rows: readonly ChoiceRow[], offices: Titles, id = row.id): LayoutPreference =>
  create(LayoutPreferenceSchema, {
    id,
    kind: KINDS[row.kind] as number,
    officeId: row.office_id ?? '',
    officeTitle: offices.get(row.office_id ?? '') ?? '',
    section: SECTION_OF.get(row.section) as LayoutSection,
    size: SIZE_OF.get(row.size) as PieceSize,
    spot: spotMessage(whereOf(rows, row), rows, offices),
  });

/** A change as asked, checked: a known kind, office, section and size, and where it goes when none is said. */
function checkChange(asked: LayoutPreferenceChange | undefined, rows: readonly ChoiceRow[], offices: Titles): Change {
  if (asked === undefined) throw invalid('Choose what to keep.');
  const kind = KIND_NAMES.get(asked.kind);
  if (kind === undefined) throw invalid('Choose a kind of piece.');
  if (asked.officeId !== '' && !offices.has(asked.officeId)) throw invalid('That office is not on the roster.');
  const section = SECTION_NAME.get(asked.section);
  if (section === undefined || !EDITION_SECTIONS.has(section)) throw invalid('Choose a section from the list.');
  const size = SIZE_NAME.get(asked.size);
  if (size === undefined) throw invalid('Choose a size from the list.');
  const key = { kind, office_id: asked.officeId === '' ? null : asked.officeId };
  const now = rows.find((row) => row.kind === kind && row.office_id === key.office_id && row.section === section);
  const spots = spotsOf(rows, key, section as Section);
  const usual = spots.find((spot) => spot.at === 'usual');
  const last = spots[spots.length - 1] as Where;
  const where = whereAsked(asked.spot) ?? (now === undefined ? (usual ?? last) : whereOf(rows, now));
  return { ...key, section: section as Section, size: size as Size, where };
}

/** The next open edition after this one, by its period. */
async function nextOpen(client: TxClient, edition: EditionRow): Promise<EditionRow | undefined> {
  return (
    await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.status = ANY($1) AND (e.period_start, e.id) > ($2::date, $3::uuid) ORDER BY e.period_start, e.id LIMIT 1`, [OPEN, edition.period_start, edition.id])
  ).rows[0];
}

/** One issue before and after the change, in the caller's copy. */
async function orderOf(client: TxClient, caller: Caller, edition: EditionRow, was: readonly ChoiceRow[], rows: readonly ChoiceRow[], saved: ChoiceRow, logger: StructuredLogger): Promise<IssueOrder> {
  const { picked } = await openPlaces(client, edition.id);
  const order = (choices: readonly ChoiceRow[]): Promise<PrintedBox[]> => proofOrder(client, calendarSource(client, logger), edition, copyOf(caller), choices);
  const before = await order(was);
  const after = await order(rows);
  const items = new Map(
    (
      await client.query<{ id: string; kind: string; office_id: string; office: string }>(
        `SELECT i.id, i.kind, i.office_id, o.title AS office FROM content_item i JOIN office o ON o.id = i.office_id WHERE i.id = ANY($1::uuid[])`,
        [after.flatMap((box) => box.item ?? [])],
      )
    ).rows.map((row) => [row.id, row]),
  );
  const inPrint = (boxes: readonly PrintedBox[]): PrintedPiece[] =>
    [...boxes]
      .sort((a, b) => PRINT_ORDER.indexOf(a.section) - PRINT_ORDER.indexOf(b.section) || a.turn - b.turn)
      .map((box) => {
        const item = items.get(box.item ?? '');
        return create(PrintedPieceSchema, {
          itemId: box.item ?? '',
          title: box.title,
          kind: KINDS[item?.kind ?? 'minutes'] as number,
          officeTitle: item?.office ?? '',
          place: { section: SECTION_OF.get(box.section) as LayoutSection, turn: box.turn },
          size: SIZE_OF.get(box.size) as PieceSize,
        });
      });
  const shown = new Set(after.map((box) => box.item));
  const [message] = await editionMessages(client, [edition]);
  return create(IssueOrderSchema, {
    edition: message,
    before: inPrint(before),
    after: inPrint(after),
    keepOwnPlace: after.filter((box) => {
      const item = items.get(box.item ?? '');
      return item !== undefined && !box.byChoice && choiceFor(rows, item.kind, item.office_id) === saved;
    }).length,
    notShown: picked.filter((row) => !shown.has(row.item_id)).length,
  });
}

interface Preview {
  message: PreviewLayoutPreferenceResponse;
  was: ChoiceRow[];
  rows: ChoiceRow[];
  saved: ChoiceRow;
}

/** The preview of a change, read inside `client`'s transaction: the one build the preview shows and the save checks. */
async function previewOf(client: TxClient, caller: Caller, edition: EditionRow, asked: LayoutPreferenceChange | undefined, logger: StructuredLogger): Promise<Preview> {
  if (!OPEN.includes(edition.status)) throw precondition(FROZEN_CHOICE);
  const was = await savedChoices(client);
  const offices = await officeTitles(client);
  const change = checkChange(asked, was, offices);
  const id = randomUUID();
  const done = withChoice(was, change, id);
  if (!done.ok) throw precondition(done.why);
  const { rows } = done;
  const saved = rows.find((row) => row.kind === change.kind && row.office_id === change.office_id) as ChoiceRow;
  const next = await nextOpen(client, edition);
  const message = create(PreviewLayoutPreferenceResponseSchema, {
    // A new choice has no id until it is saved.
    preference: choiceMessage(saved, rows, offices, saved.id === id ? '' : saved.id),
    spots: spotsOf(was, change, change.section).map((where) => spotMessage(where, was, offices)),
    thisIssue: await orderOf(client, caller, edition, was, rows, saved, logger),
    ...(next === undefined ? {} : { nextIssue: await orderOf(client, caller, next, was, rows, saved, logger) }),
  });
  // Of everything the caller is shown, and the rows it was made from.
  message.previewToken = createHash('sha256').update(toBinary(PreviewLayoutPreferenceResponseSchema, message)).update(choicesToken(was)).digest('base64url');
  return { message, was, rows, saved };
}

export function preferenceHandlers(deps: { db: Db; logger: StructuredLogger }): Partial<ServiceImpl<typeof ContentService>> {
  const editor = (ctx: HandlerContext): Caller => {
    const caller = callerOf(ctx.values);
    requireEditor(caller);
    return caller;
  };
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };
  /** The audit's fixed words for a choice. */
  const words = (row: ChoiceRow): Record<string, string> => ({ kind: row.kind, section: row.section, size: row.size, ...(row.office_id === null ? {} : { office: row.office_id }) });

  return {
    listLayoutPreferences: async (_request, ctx) => {
      editor(ctx);
      return tx(async (client) => {
        const rows = await savedChoices(client);
        const offices = await officeTitles(client);
        return { preferences: inOrder(rows).map((row) => choiceMessage(row, rows, offices)), preferencesToken: choicesToken(rows) };
      });
    },

    previewLayoutPreference: async (request, ctx) => {
      const caller = editor(ctx);
      return tx(async (client) => (await previewOf(client, caller, await loadEdition(client, request.editionId, false), request.change, deps.logger)).message);
    },

    saveLayoutPreference: async (request, ctx) => {
      const caller = editor(ctx);
      return tx(async (client) => {
        // One save or removal at a time; readers, the freeze among them, do not wait. Then the two issues shown, as the
        // freeze and the layout's save lock theirs: neither is frozen or laid out between this look and this save.
        await client.query(`LOCK TABLE layout_preference IN EXCLUSIVE MODE`);
        const first = await loadEdition(client, request.editionId, true);
        const next = await nextOpen(client, first);
        if (next !== undefined) await loadEdition(client, next.id, true);
        const { message, was, rows, saved } = await previewOf(client, caller, first, request.change, deps.logger);
        // The next issue can change again while this waits for its row: only the one locked above was held still.
        if (request.previewToken !== message.previewToken || message.nextIssue?.edition?.id !== next?.id) throw new ConnectError(STALE_PREVIEW, Code.Aborted);
        // As a save of the layout: never by someone a piece it would move is withheld from. Their preview leaves it out.
        for (const issue of next === undefined ? [first] : [first, next]) {
          if ((await piecesOf(client, caller, (await openPlaces(client, issue.id)).picked)).hidden > 0) throw precondition(WITHHELD_CHOICE);
        }
        const before = new Map(was.map((row) => [row.id, row]));
        for (const row of rows) {
          const old = before.get(row.id);
          if (old === undefined) {
            await client.query(`INSERT INTO layout_preference (id, kind, office_id, section, rank, size) VALUES ($1, $2, $3, $4, $5, $6)`, [row.id, row.kind, row.office_id, row.section, row.rank, row.size]);
          } else if (old.section !== row.section || old.rank !== row.rank || old.size !== row.size) {
            await client.query(`UPDATE layout_preference SET section = $2, rank = $3, size = $4 WHERE id = $1`, [row.id, row.section, row.rank, row.size]);
          }
        }
        await recordAudit(client, caller, { action: 'layout_preference_save', subjectKind: 'layout_preference', subjectId: saved.id, payload: words(saved) });
        return { preference: choiceMessage(saved, rows, await officeTitles(client)) };
      });
    },

    removeLayoutPreference: async (request, ctx) => {
      const caller = editor(ctx);
      if (!UUID.test(request.preferenceId)) throw invalid('preference_id is not an id');
      return tx(async (client) => {
        await client.query(`LOCK TABLE layout_preference IN EXCLUSIVE MODE`);
        const rows = await savedChoices(client);
        if (request.preferencesToken !== choicesToken(rows)) throw new ConnectError(STALE_CHOICES, Code.Aborted);
        const gone = rows.find((row) => row.id === request.preferenceId);
        if (gone === undefined) throw new ConnectError('saved choice not found', Code.NotFound);
        await client.query(`DELETE FROM layout_preference WHERE id = $1`, [gone.id]);
        await recordAudit(client, caller, { action: 'layout_preference_remove', subjectKind: 'layout_preference', subjectId: gone.id, payload: words(gone) });
        return {};
      });
    },
  };
}
