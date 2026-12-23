// ============================================================================
// Editions (R5, R25): the read shape, edition setup, and the freeze for print.
// Setup and the freeze belong to the Editor (nwfl-office-editor) and the
// Admin. An edition is named by its period, never by its printed Vol/No.
// Moving an edition to proof pins, in edition_item, the live version of each
// published item that targets the newsletter in this edition; a revision
// approved afterwards does not change the printed issue. Proof and published
// are reached only through the freeze (and, later, the PDF upload), never by
// editing. The freeze needs the volume and issue number (D4).
//
// PR2a: ListOpenEditions, the edition picker's list (whoever reads working
// items); GetEditionIssue, the Editor's or the Admin's view of one edition
// (its pieces in print order, those waiting, the ticked ones in no edition,
// and the issue JSON from newsletter/export.ts, the build ExportEdition uses),
// audited as export_read before it is given.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { EDITOR_OFFICE, requireEditor, requireEditorReader, requireMembersReader } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { calendarSource } from '../events/service.js';
import { isoDate, protoDate } from '../events/zone.js';
import { type ContentItem, type ContentService, EditionItemSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import type { Date as ProtoDate } from '../gen/nwfl/mensa/v1/common_pb.js';
import { type Edition, EditionKind, EditionSchema, EditionStatus } from '../gen/nwfl/mensa/v1/edition_pb.js';
import { CONTRACT_VERSION } from '../newsletter/content-json.js';
import { PINNABLE, PLACE_NAMED, contentJsonText, exportAudienceOf, exportContent } from '../newsletter/export.js';
import type { StructuredLogger } from '../platform/logger.js';
import { subjectKey } from '../redaction/render.js';
import { EDITION_KINDS, EDITION_STATUSES, KINDS, namesOf } from './enums.js';
import { nextEdition } from './next-edition.js';
import { LISTED_KIND } from './readable.js';
import { asLf, refuseHidden } from './save-text.js';
import { officerItem } from './workflow.js';
import { keepFinals } from '../render/finals.js';
import { NO_PICTURE_STORE, choicesToPin } from '../render/issue-input.js';
import { frozenCopies, keepSnapshot } from '../render/proof.js';
import { latestFinals, latestProofs } from '../render/proof-jobs.js';
import { printsMinutes } from './minutes.js';
import { pinSignoff } from './signoff.js';

const KIND_NAMES = namesOf(EDITION_KINDS);
const STATUS_NAMES = namesOf(EDITION_STATUSES);
const OPEN = new Set(['planning', 'collecting', 'drafting']);
/** S11: the freeze's hashes are not the issue's now. */
export const STALE_FREEZE = 'The issue changed since you checked it (a figure, a piece or a standing page). Nothing was frozen: check it again, then freeze it.';
/** COMPOSE C1-6: no minutes print in it, and the Editor did not choose to print it without them. */
export const NO_MINUTES_FREEZE = 'the issue has no minutes in it, and an issue without minutes is frozen only when "Print without minutes" is ticked on the freeze page';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Ticked for the newsletter with no edition: by the version being sent (ready or approved) when there is
 * one, else by the live one. The newest first, at most 200.
 */
export const UNPLACED = `SELECT i.id FROM content_item i
     LEFT JOIN content_version w ON w.id = i.working_version_id
     LEFT JOIN content_version l ON l.id = i.live_version_id
   WHERE ${LISTED_KIND} AND CASE WHEN w.status IN ('ready', 'cleared') THEN w.target_newsletter AND w.edition_id IS NULL
              ELSE i.state = 'published' AND l.target_newsletter AND l.edition_id IS NULL END
   ORDER BY i.updated_at DESC, i.id LIMIT 200`;
/** Picked for the edition and not yet live: the version being sent is ready or approved. */
export const PENDING = `SELECT i.id FROM content_item i JOIN content_version w ON w.id = i.working_version_id
   WHERE ${LISTED_KIND} AND w.status IN ('ready', 'cleared') AND w.edition_id = $1 ORDER BY i.updated_at DESC, i.id`;

export interface EditionRow {
  id: string;
  slug: string;
  volume: number | null;
  issue_number: number | null;
  title: string;
  kind: string;
  period_start: string;
  period_end: string;
  submission_deadline: string | null;
  status: string;
  frozen_at: Date | null;
  public_pdf_file_id: string | null;
  /** NEWS-RENDER R5b-2: the members final Publish released to members (0042). */
  members_pdf_file_id?: string | null;
}

/** The SELECT list for an edition read; the hosted PDF only when that file is public. */
export const EDITION_SELECT = `SELECT e.id, e.slug, e.volume, e.issue_number, e.title, e.kind, e.period_start::text AS period_start,
     e.period_end::text AS period_end, e.submission_deadline::text AS submission_deadline, e.status, e.frozen_at,
     CASE WHEN f.audience = 'public' THEN f.id END AS public_pdf_file_id,
     CASE WHEN m.audience = 'members' THEN m.id END AS members_pdf_file_id
   FROM edition e LEFT JOIN stored_file f ON f.id = e.public_pdf_file_id LEFT JOIN stored_file m ON m.id = e.members_pdf_file_id`;

type Queryable = Pick<Db, 'query'>;

/** Editions with their calendar ranges. */
export async function editionMessages(db: Queryable, rows: EditionRow[]): Promise<Edition[]> {
  const ranges =
    rows.length === 0
      ? []
      : (
          await db.query<{ edition_id: string; starts_on: string; ends_on: string }>(
            `SELECT edition_id, starts_on::text AS starts_on, ends_on::text AS ends_on FROM edition_calendar_range WHERE edition_id = ANY($1) ORDER BY starts_on`,
            [rows.map((row) => row.id)],
          )
        ).rows;
  return rows.map((row) =>
    create(EditionSchema, {
      id: row.id,
      slug: row.slug,
      volume: row.volume ?? 0,
      issueNumber: row.issue_number ?? 0,
      title: row.title,
      kind: EDITION_KINDS[row.kind],
      periodStart: protoDate(row.period_start),
      periodEnd: protoDate(row.period_end),
      calendarRanges: ranges.filter((range) => range.edition_id === row.id).map((range) => ({ start: protoDate(range.starts_on), end: protoDate(range.ends_on) })),
      ...(row.submission_deadline !== null ? { submissionDeadline: protoDate(row.submission_deadline) } : {}),
      status: EDITION_STATUSES[row.status],
      ...(row.frozen_at !== null ? { frozenAt: timestampFromDate(row.frozen_at) } : {}),
      publicPdfFileId: row.public_pdf_file_id ?? '',
      membersPdfFileId: row.members_pdf_file_id ?? '',
    }),
  );
}

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);

// The Editor or the Admin: requireEditor lives in auth/roles.ts (NEWS-RENDER R3a), so render/issue-input.ts reads it
// without importing this file, which imports the render input for the freeze (S11).
export { EDITOR_OFFICE, requireEditor };

function date(value: ProtoDate | undefined, field: string, need: boolean): string | null {
  if (value === undefined) {
    if (need) throw invalid(`${field} is required`);
    return null;
  }
  try {
    return isoDate(value);
  } catch {
    throw invalid(`${field} is not a calendar date`);
  }
}

async function load(client: TxClient, id: string): Promise<EditionRow> {
  if (!UUID.test(id)) throw invalid('edition_id is not an id');
  const { rows } = await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1 FOR UPDATE OF e`, [id]);
  const row = rows[0];
  if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
  return row;
}

export function editionHandlers(deps: { db: Db; logger: StructuredLogger }): Partial<ServiceImpl<typeof ContentService>> {
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const calendar = calendarSource(deps.db, deps.logger);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };

  return {
    saveEdition: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const edition = request.edition;
      if (edition === undefined) throw invalid('edition is required');
      // FIX-PR2A-1: the pieces' save rule on the masthead: line breaks as LF, no hidden control or direction character.
      const title = asLf(edition.title);
      refuseHidden([['issueTitle', title]]);
      const kind = KIND_NAMES.get(edition.kind);
      if (kind === undefined || edition.kind === EditionKind.UNSPECIFIED) throw invalid('kind is required');
      const status = edition.status === EditionStatus.UNSPECIFIED ? undefined : STATUS_NAMES.get(edition.status);
      if (status !== undefined && !OPEN.has(status)) throw invalid('proof and published are reached by the freeze, not by editing');
      const ranges = edition.calendarRanges.map((range) => [date(range.start, 'calendar range start', true), date(range.end, 'calendar range end', true)]);
      const values = [
        edition.slug,
        edition.volume === 0 ? null : edition.volume,
        edition.issueNumber === 0 ? null : edition.issueNumber,
        title.trim(),
        kind,
        date(edition.periodStart, 'period_start', true),
        date(edition.periodEnd, 'period_end', true),
        date(edition.submissionDeadline, 'submission_deadline', false),
        status ?? 'planning',
      ];
      return tx(async (client) => {
        let id: string;
        if (edition.id === '') {
          id = (
            await client.query<{ id: string }>(
              `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, submission_deadline, status)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
              values,
            )
          ).rows[0]?.id as string;
        } else {
          const existing = await load(client, edition.id);
          if (!OPEN.has(existing.status)) throw new ConnectError('a frozen edition cannot be edited', Code.FailedPrecondition);
          id = existing.id;
          await client.query(
            `UPDATE edition SET slug = $1, volume = $2, issue_number = $3, title = $4, kind = $5, period_start = $6, period_end = $7,
               submission_deadline = $8, status = $9, updated_at = now() WHERE id = $10`,
            [...values, id],
          );
          await client.query(`DELETE FROM edition_calendar_range WHERE edition_id = $1`, [id]);
        }
        for (const [start, end] of ranges) {
          await client.query(`INSERT INTO edition_calendar_range (edition_id, starts_on, ends_on) VALUES ($1, $2, $3)`, [id, start, end]);
        }
        await recordAudit(client, caller, { action: edition.id === '' ? 'create' : 'save', subjectKind: 'edition', subjectId: id });
        const [message] = await editionMessages(client, [await load(client, id)]);
        return { edition: message };
      });
    },

    getNextEdition: async (_request, ctx) => {
      requireEditor(callerIn(ctx));
      const last = (await deps.db.query<EditionRow>(`${EDITION_SELECT} WHERE e.kind = 'regular' ORDER BY e.period_start DESC, e.id DESC LIMIT 1`)).rows[0];
      if (last === undefined) return {};
      const { rows: ranges } = await deps.db.query<{ start: string; end: string }>(
        `SELECT starts_on::text AS start, ends_on::text AS end FROM edition_calendar_range WHERE edition_id = $1 ORDER BY starts_on`,
        [last.id],
      );
      const next = nextEdition({ ...last, ranges });
      const [message] = await editionMessages(deps.db, [last]);
      return {
        last: message,
        suggested: {
          slug: next.slug,
          title: next.title,
          kind: EditionKind.REGULAR,
          volume: next.volume ?? 0,
          issueNumber: next.issue_number ?? 0,
          periodStart: protoDate(next.period_start),
          periodEnd: protoDate(next.period_end),
          calendarRanges: next.ranges.map((range) => ({ start: protoDate(range.start), end: protoDate(range.end) })),
          ...(next.submission_deadline === null ? {} : { submissionDeadline: protoDate(next.submission_deadline) }),
        },
      };
    },

    freezeEdition: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      // R3a (S11, D2): the Editor checks the members' figures before the freeze; so does whoever freezes.
      requireMembersReader(caller);
      return tx(async (client) => {
        // R5b-2 (A26 S4): the ledger lock first, then the edition row, the order the sign-off and Publish take.
        await client.query(`SELECT publication_ledger_lock()`);
        const edition = await load(client, request.editionId);
        if (!OPEN.has(edition.status)) throw new ConnectError('the edition is already frozen', Code.FailedPrecondition);
        // D4: the printed issue carries both; nothing is pinned without them.
        if (edition.volume === null || edition.issue_number === null) {
          throw new ConnectError('set the volume and issue number before the edition is frozen', Code.FailedPrecondition);
        }
        // Pin while the edition is still open, then freeze it: a frozen edition's pins are frozen (0011). Each pin
        // keeps its place (R2): the layout is copied into it, so what prints no longer follows the layout.
        // COMPOSE C2-7: a piece with no place keeps the saved choice it follows now, so no later choice reaches the pin.
        const kept = await choicesToPin(client, edition.id);
        const pinned = await client.query(
          `INSERT INTO edition_item (edition_id, item_id, version_id, section, position, size, choice_section, choice_rank, choice_size)
           SELECT $1, p.item_id, p.version_id, p.section, p.position, p.size, c.section, c.rank, c.size
             FROM (SELECT i.id AS item_id, i.live_version_id AS version_id, ${PLACE_NAMED} ${PINNABLE}) p
             LEFT JOIN unnest($2::uuid[], $3::text[], $4::smallint[], $5::text[]) AS c (item_id, section, rank, size) ON c.item_id = p.item_id AND p.section IS NULL`,
          [edition.id, kept.items, kept.sections, kept.ranks, kept.sizes],
        );
        // A38: the app role no longer writes frozen_at; the pin below sets it to this transaction's now(), the time the
        // copies are built as here (item 13: a re-render is identical).
        const { rows: clock } = await client.query<{ now: Date }>(`UPDATE edition SET status = 'proof', updated_at = now() WHERE id = $1 RETURNING now() AS now`, [edition.id]);
        const frozenAt = (clock[0] as { now: Date }).now;
        // S11 (A17): each copy's input is built from what was just pinned, in this transaction and under the edition's
        // row lock (the figure forms wait on it, B2(3)), and must hash to what GetFreezeCheck gave the Editor; else
        // something changed since they checked it, and the transaction is rolled back: nothing is pinned or frozen.
        // Each is built once: the text hashed here is the text the snapshot keeps (R5a, B2(1)), for the frozen edition's
        // proof and R5b's finals to render, not the live tables.
        const copies = await frozenCopies(client, calendarSource(client, deps.logger), { ...(await load(client, edition.id)), frozen_at: frozenAt });
        const same = (sent: string, now: Buffer): boolean => sent === now.toString('hex');
        if (!same(request.membersInputSha256, copies.members.sha256) || !same(request.publicInputSha256, copies.public.sha256)) throw new ConnectError(STALE_FREEZE, Code.Aborted);
        // COMPOSE C1-6: an issue that prints no minutes (none pinned, or none its members' copy may read: only waiting
        // ones are never pinned) is frozen only by the Editor's deliberate choice, checked here, whatever the page sends.
        // Read from what was just pinned, in this transaction, so it is what the finals print. The race with a minutes
        // change is closed by publication_ledger_lock() taken above: Publish and Withdraw take it too, so a change waits
        // for this freeze to end, and a change made before the lock makes the input hashes stale (ABORTED). The tests
        // of it (minutes-freeze.test.ts) run the two in sequence, not at once.
        const withMinutes = await printsMinutes(client, { ...edition, status: 'proof' });
        if (!withMinutes && !request.printWithoutMinutes) throw new ConnectError(NO_MINUTES_FREEZE, Code.FailedPrecondition);
        // R5b-2 (A26 S1; fix round 1, S-1): the edition's NEWEST sign-off request must be signed for exactly the pair
        // computed here; edition_freeze_signoff checks it in SQL and pins that request with the frozen pair, once. The A26
        // S8 floor and Publish read only the pin. The app role writes neither column itself.
        await pinSignoff(client, edition.id, copies.members.sha256, copies.public.sha256);
        await keepSnapshot(client, edition.id, copies);
        // R5b-1: both finals queued for the worker, each from the snapshot as today's redaction reads it (render/finals.ts).
        const finals = await keepFinals({ db: client, calendar: calendarSource(client, deps.logger), readImage: NO_PICTURE_STORE }, await load(client, edition.id));
        if (finals.tooLarge.length > 0) throw new ConnectError('the issue is too large to print: nothing was frozen', Code.FailedPrecondition);
        const pinnedItems = pinned.rowCount ?? 0;
        await recordAudit(client, caller, { action: 'freeze', subjectKind: 'edition', subjectId: edition.id, fromState: edition.status, toState: 'proof', payload: { pinned_items: pinnedItems, without_minutes: !withMinutes } });
        const [message] = await editionMessages(client, [await load(client, edition.id)]);
        return { edition: message, pinnedItems };
      });
    },

    listOpenEditions: async (_request, ctx) => {
      requireEditorReader(callerIn(ctx));
      const { rows } = await deps.db.query<EditionRow>(`${EDITION_SELECT} WHERE e.status = ANY($1) ORDER BY e.period_start, e.id`, [[...OPEN]]);
      return { editions: await editionMessages(deps.db, rows) };
    },

    getEditionIssue: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const audience = exportAudienceOf(request.audience);
      if (audience === undefined) throw invalid('audience must be MEMBERS or PUBLIC');
      // Never an audience wider than the caller's own: the Admin without the members group reads the public issue only.
      if (audience === 'members' && caller.audience === 'public') throw new ConnectError('not permitted', Code.PermissionDenied);
      if (!UUID.test(request.editionId)) throw invalid('edition_id is not an id');
      const { db } = deps;
      const edition = (await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [request.editionId])).rows[0];
      if (edition === undefined) throw new ConnectError('edition not found', Code.NotFound);
      const { content, rows, lens } = await exportContent(db, calendar, edition, audience);
      const officerItems = (sql: string, values: unknown[]): Promise<ContentItem[]> =>
        tx(async (client) => {
          const items: ContentItem[] = [];
          for (const { id } of (await client.query<{ id: string }>(sql, values)).rows) {
            const item = await officerItem(client, id, caller);
            if (item !== undefined) items.push(item);
          }
          return items;
        });
      const pending = await officerItems(PENDING, [edition.id]);
      const unplaced = await officerItems(UNPLACED, []);
      const count = OPEN.has(edition.status)
        ? await db.query<{ n: number }>(`SELECT count(*)::int AS n ${PINNABLE}`, [edition.id])
        : await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM edition_item WHERE edition_id = $1`, [edition.id]);
      // Recorded before anything is returned, as ExportEdition records it: a read that cannot be audited is not given.
      await inTransaction(db, (client) => recordAudit(client, caller, { action: 'export_read', subjectKind: 'edition', subjectId: edition.id, payload: { audience } }));
      const [message] = await editionMessages(db, [edition]);
      return {
        edition: message,
        items: rows.map((row) =>
          create(EditionItemSchema, {
            editionId: edition.id,
            itemId: row.item_id,
            versionId: row.version_id,
            kind: KINDS[row.kind],
            officeId: row.office_id,
            title: lens.text(row.title, [subjectKey('content_item', row.item_id)]),
            versionNumber: row.n,
          }),
        ),
        pending,
        unplaced,
        pinCount: count.rows[0]?.n ?? 0,
        contentJson: contentJsonText(content),
        contractVersion: CONTRACT_VERSION,
        // NEWS-RENDER R5a: the newest proofs of the copies this caller may read.
        proofs: await latestProofs(db, calendar, edition, caller.audience === 'public' ? ['public'] : ['members', 'public']),
        // R5b-1: the newest final of each of those copies, once frozen.
        finals: await latestFinals(db, calendar, edition, caller.audience === 'public' ? ['public'] : ['members', 'public']),
      };
    },
  };
}
