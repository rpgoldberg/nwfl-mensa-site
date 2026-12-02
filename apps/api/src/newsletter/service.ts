// ============================================================================
// NewsletterService (R12, P20): the newsletter agent's read API. Only the
// agent client reaches this service (auth/caller.ts admits nothing else here),
// with its read scope enforced when the token is verified. Its audience is
// members: it builds the issue members receive.
//
//   ListEditions        every edition, optionally by status
//   ListEditionItems    approved items with the newsletter target in the
//                       edition: the pinned versions once it is frozen, the
//                       live versions before. Drafts and ready items never.
//   GetEditionCalendar  the series and the occurrences in its calendar grids
//   GetEditionRoster    the roster as of the first day of its first grid
//   ExportEdition       the generator's content JSON for MEMBERS or PUBLIC,
//                       the one RPC that takes an audience; audited as
//                       export_read with the audience.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { callerOf } from '../auth/caller.js';
import { EDITION_SELECT, type EditionRow, editionMessages } from '../content/editions.js';
import { EDITION_STATUSES, KINDS, namesOf } from '../content/enums.js';
import { rosterAsOf } from '../content/service.js';
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { type Entry, calendarSource, occurrenceMessage, seriesMessage } from '../events/service.js';
import { bySlug, calendarLens, entryFor, inCalendarOrder, seriesFor, visible } from '../events/redact.js';
import { type Lens, subjectKey } from '../redaction/render.js';
import { EditionItemSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import { NewsletterService } from '../gen/nwfl/mensa/v1/newsletter_pb.js';
import type { StructuredLogger } from '../platform/logger.js';
import { CONTRACT_VERSION } from './content-json.js';
import { type PinnedRow, contentJsonText, editionItems, exportAudienceOf, exportContent, gridRange, hiddenFrom, inPrintOrder, lensOf, readable, rosterDay } from './export.js';

export interface NewsletterDeps {
  db: Db;
  logger: StructuredLogger;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUS_NAMES = namesOf(EDITION_STATUSES);

export function newsletterRoutes(deps: NewsletterDeps): (router: ConnectRouter) => void {
  const { db } = deps;
  const calendar = calendarSource(db, deps.logger);

  const loadEdition = async (id: string): Promise<EditionRow> => {
    if (!UUID.test(id)) throw new ConnectError('edition_id is not an id', Code.InvalidArgument);
    const { rows } = await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id]);
    const row = rows[0];
    if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
    return row;
  };

  const itemLens = (audience: string, rows: readonly PinnedRow[]): Promise<Lens> => lensOf(db, audience, rows);

  const entriesOf = async (edition: EditionRow): Promise<Entry[]> => {
    const { from, to } = await gridRange(db, edition);
    return calendar.calendar(from, to);
  };

  return (router) => {
    router.service(NewsletterService, {
      listEditions: async (request) => {
        const statuses = request.statuses.map((status) => STATUS_NAMES.get(status)).filter((status) => status !== undefined);
        const { rows } = await db.query<EditionRow>(
          `${EDITION_SELECT} WHERE cardinality($1::text[]) = 0 OR e.status = ANY($1) ORDER BY e.period_start DESC, e.id DESC`,
          [statuses],
        );
        return { editions: await editionMessages(db, rows) };
      },

      listEditionItems: async (request, ctx) => {
        const edition = await loadEdition(request.editionId);
        const pinned = await editionItems(db, edition);
        const lens = await itemLens(callerOf(ctx.values).audience, pinned);
        const rows = inPrintOrder(pinned.filter((row) => readable(row, 'members') && !hiddenFrom(lens, row)), lens);
        return {
          items: rows.map((row) => {
            const subjects = [subjectKey('content_item', row.item_id)];
            return create(EditionItemSchema, {
              editionId: edition.id,
              itemId: row.item_id,
              versionId: row.version_id,
              kind: KINDS[row.kind],
              officeId: row.office_id,
              title: lens.text(row.title, subjects),
              versionNumber: row.n,
              // The hash covers what was withheld, so it goes only where nothing was.
              ...(lens.affected(subjects) || (row.on_behalf_of !== null && lens.action('member_name') !== 'show') ? {} : { contentHash: row.content_hash }),
            });
          }),
        };
      },

      getEditionCalendar: async (request, ctx) => {
        const edition = await loadEdition(request.editionId);
        const [entries, series] = await Promise.all([entriesOf(edition), calendar.loadSeries(false)]);
        const lens = await calendarLens(db, callerOf(ctx.values).audience, entries, series);
        return {
          series: bySlug(visible(series, (row) => seriesFor(row, lens))).map(seriesMessage),
          occurrences: inCalendarOrder(visible(entries, (entry) => entryFor(entry, lens))).map((entry) => occurrenceMessage(entry, 'members')),
        };
      },

      getEditionRoster: async (request) => {
        const edition = await loadEdition(request.editionId);
        return { offices: await rosterAsOf(db, await rosterDay(db, edition)) };
      },

      exportEdition: async (request, ctx: HandlerContext) => {
        const audience = exportAudienceOf(request.audience);
        if (audience === undefined) throw new ConnectError('audience must be MEMBERS or PUBLIC', Code.InvalidArgument);
        const edition = await loadEdition(request.editionId);
        const { content } = await exportContent(db, calendar, edition, audience);
        // Recorded before the content is returned: an export that cannot be audited is not given.
        await inTransaction(db, (client) =>
          recordAudit(client, callerOf(ctx.values), { action: 'export_read', subjectKind: 'edition', subjectId: edition.id, payload: { audience } }),
        );
        return { contentJson: contentJsonText(content), contractVersion: CONTRACT_VERSION };
      },
    });
  };
}

