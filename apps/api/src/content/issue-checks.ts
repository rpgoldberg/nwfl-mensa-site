// ============================================================================
// COMPOSE C1: what an issue still needs, for the Editor's issue page.
//
//   GetIssueChecks      the Editor or the Admin (who may open the issue page):
//       the minutes (missing; waiting for approval or publishing; in: the
//       freeze prints them), the Treasurer's report (missing; in; compared:
//       the Editor's tick holds for the minutes and the report as they are
//       now), the membership figures (missing; in). To a caller who reads the
//       members' copy, also the amounts: where each of the report's four
//       appears in the text of the minutes the freeze prints, as the members'
//       copy prints them (amounts.ts: up to 3 passages each, the amount
//       marked; the site never judges a sign or a word, the Editor reads them;
//       a newer version waiting for approval is never read, only named); the report's beginning balance against the last
//       earlier report's ending balance (C1-3); and the last earlier total
//       plus who joined, less who left, against this total (C1-4). Warnings,
//       never refusals. One snapshot (REPEATABLE READ).
//   TickReportCompared  the Editor or the Admin who reads the members' copy,
//       on an OPEN edition under its row lock (the freeze's lock): stores the
//       sha256 of the minutes and of the report exactly as compared (0044),
//       refused (ABORTED) when either is not what the issue holds now. Audited
//       as report_compared on the edition, with no amount.
// What was compared is hashed, never stored: the minutes' pieces (item and
// version) and their printed text; the report's period and four amounts. A
// tick counts only while both hashes are the issue's now, so any later change
// of either makes it stop counting with no write. No amount reaches a log
// line, an audit row or an error text, and no passage of the minutes either.
// ============================================================================
import { createHash } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireEditor, requireMembersReader } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import {
  AmountPassageSchema,
  CarriedBalanceSchema,
  CarriedMembershipSchema,
  type ContentService,
  FiguresState,
  MinutesState,
  ReportInMinutesSchema,
  ReportState,
  TreasurerReportSchema,
} from '../gen/nwfl/mensa/v1/content_pb.js';
import type { PinnedRow } from '../newsletter/export.js';
import { type Figures, figuresOf } from '../render/issue-input.js';
import { type Passage, locate, minutesText } from './amounts.js';
import { EDITION_SELECT, type EditionRow, editionMessages } from './editions.js';
import { minutesOf } from './minutes.js';
import type { Tree } from './tree.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const OPEN = new Set(['planning', 'collecting', 'drafting']);

export const STALE_TICK = "The minutes or the Treasurer's report changed since you opened the page. Nothing was ticked: look at them again.";
export const FROZEN_TICK = 'This issue is frozen for print: nothing can be ticked now.';
export const NO_MINUTES_TICK = 'There are no minutes in this issue to compare the report with yet.';
export const NO_REPORT_TICK = "No Treasurer's report is entered for this issue yet.";

type Queryable = Pick<Db, 'query'>;
const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const sha256 = (value: unknown): Buffer => createHash('sha256').update(JSON.stringify(value)).digest();

interface Compared {
  /** The minutes the freeze prints (an open edition as its freeze would pin it, a frozen one by its pins). */
  printed: { rows: PinnedRow[]; trees: Tree[] };
  /** An open edition's minutes still waiting for approval (a newer version of printed ones, or new ones): never compared. */
  waiting: boolean;
  report: Figures['treasurer'];
  membership: Figures['membership'];
  /** Set when both a report and some printed minutes are in: what was compared, and what was found. */
  comparison?: { minutes: Buffer; report: Buffer; passages: Record<'beginning' | 'deposits' | 'checks' | 'ending', Passage[]> };
}

/**
 * What an issue holds now, read in `db`'s snapshot: its minutes, its figures, and the comparison of the two. Only the
 * minutes the freeze prints are compared and hashed, never a version waiting for approval: the tick binds to what
 * prints, so approving the newer version changes the hash and the tick stops counting.
 */
async function compare(db: Queryable, edition: EditionRow): Promise<Compared> {
  const open = OPEN.has(edition.status);
  const printed = await minutesOf(db, edition, open ? 'frozen' : 'now');
  const waiting = open && (await minutesOf(db, edition, 'proof')).rows.some((row) => row.source === 'pending');
  const { treasurer: report, membership } = await figuresOf(db, edition.id);
  if (report === null || printed.rows.length === 0) return { printed, waiting, report, membership };
  const text = minutesText(printed.trees);
  const amounts = { beginning: BigInt(report.beginningCents), deposits: BigInt(report.depositsCents), checks: BigInt(report.checksCents), ending: BigInt(report.endingCents) };
  return {
    printed,
    waiting,
    report,
    membership,
    comparison: {
      minutes: sha256(['minutes/1', printed.rows.map((row) => [row.item_id, row.version_id]), text]),
      report: sha256(['report/1', report.periodLabel, ...Object.values(amounts).map(String)]),
      passages: locate(text, amounts),
    },
  };
}

/** The edition's stored tick, if any. */
async function tickOf(db: Queryable, editionId: string): Promise<{ minutes: Buffer; report: Buffer } | undefined> {
  const { rows } = await db.query<{ minutes_sha256: Buffer; report_sha256: Buffer }>(`SELECT minutes_sha256, report_sha256 FROM issue_report_tick WHERE edition_id = $1`, [editionId]);
  const row = rows[0];
  return row === undefined ? undefined : { minutes: row.minutes_sha256, report: row.report_sha256 };
}

/**
 * The last edition before `edition` with the row `table` holds, and that row. Last by period start; a same-day tie by
 * period end, then by when it was made, and only then by id.
 */
async function earlier<T>(db: Queryable, edition: EditionRow, table: 'treasurer_report' | 'membership_stats', columns: string): Promise<{ edition: EditionRow; row: T } | undefined> {
  const { rows } = await db.query<T & { edition_id: string }>(
    `SELECT f.edition_id, ${columns} FROM ${table} f JOIN edition e ON e.id = f.edition_id JOIN edition me ON me.id = $1
      WHERE (e.period_start, e.period_end, e.created_at, e.id) < (me.period_start, me.period_end, me.created_at, me.id)
      ORDER BY e.period_start DESC, e.period_end DESC, e.created_at DESC, e.id DESC LIMIT 1`,
    [edition.id],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const found = (await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [row.edition_id])).rows[0] as EditionRow;
  return { edition: found, row };
}

async function loadEdition(db: Queryable, id: string, lock: boolean): Promise<EditionRow> {
  if (!UUID.test(id)) throw invalid('edition_id is not an id');
  const row = (await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1${lock ? ' FOR UPDATE OF e' : ''}`, [id])).rows[0];
  if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
  return row;
}

export function issueCheckHandlers(deps: { db: Db }): Partial<ServiceImpl<typeof ContentService>> {
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };

  return {
    getIssueChecks: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const figures = caller.audience !== 'public';
      return tx(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const edition = await loadEdition(client, request.editionId, false);
        const now = await compare(client, edition);
        const tick = await tickOf(client, edition.id);
        const ticked = now.comparison !== undefined && tick !== undefined && tick.minutes.equals(now.comparison.minutes) && tick.report.equals(now.comparison.report);
        const [message] = await editionMessages(client, [edition]);
        const printed = now.printed.rows.length > 0;
        const minutes = printed ? MinutesState.IN : now.waiting ? MinutesState.WAITING : MinutesState.MISSING;
        const base = {
          edition: message,
          minutes,
          newerMinutesWaiting: printed && now.waiting,
          treasurer: now.report === null ? ReportState.MISSING : ticked ? ReportState.COMPARED : ReportState.IN,
          membership: now.membership === null ? FiguresState.MISSING : FiguresState.IN,
          figuresWithheld: !figures,
        };
        if (!figures) return base;
        const r = now.report;
        const m = now.membership;
        const lastReport = r === null ? undefined : await earlier<{ ending_cents: string }>(client, edition, 'treasurer_report', 'f.ending_cents');
        const lastStats = m === null ? undefined : await earlier<{ total: number }>(client, edition, 'membership_stats', 'f.total');
        const [lastReportEdition] = lastReport === undefined ? [] : await editionMessages(client, [lastReport.edition]);
        const [lastStatsEdition] = lastStats === undefined ? [] : await editionMessages(client, [lastStats.edition]);
        const c = now.comparison;
        return {
          ...base,
          ...(r === null
            ? {}
            : {
                report: create(TreasurerReportSchema, {
                  periodLabel: r.periodLabel,
                  beginningCents: BigInt(r.beginningCents),
                  depositsCents: BigInt(r.depositsCents),
                  checksCents: BigInt(r.checksCents),
                  endingCents: BigInt(r.endingCents),
                }),
                balance: create(CarriedBalanceSchema, {
                  beginningCents: BigInt(r.beginningCents),
                  ...(lastReport === undefined
                    ? {}
                    : {
                        earlier: lastReportEdition,
                        earlierEndingCents: BigInt(lastReport.row.ending_cents),
                        differenceCents: BigInt(r.beginningCents) - BigInt(lastReport.row.ending_cents),
                      }),
                }),
              }),
          ...(c === undefined
            ? {}
            : {
                inMinutes: create(ReportInMinutesSchema, {
                  beginning: c.passages.beginning.map((p) => create(AmountPassageSchema, p)),
                  deposits: c.passages.deposits.map((p) => create(AmountPassageSchema, p)),
                  checks: c.passages.checks.map((p) => create(AmountPassageSchema, p)),
                  ending: c.passages.ending.map((p) => create(AmountPassageSchema, p)),
                  minutesSha256: c.minutes.toString('hex'),
                  reportSha256: c.report.toString('hex'),
                  ticked,
                  tickLapsed: tick !== undefined && !ticked,
                }),
              }),
          ...(m === null
            ? {}
            : {
                carriedMembership: create(CarriedMembershipSchema, {
                  entered: m.entered,
                  exited: m.exited,
                  total: m.total,
                  ...(lastStats === undefined
                    ? {}
                    : { earlier: lastStatsEdition, earlierTotal: lastStats.row.total, expectedTotal: lastStats.row.total + m.entered - m.exited }),
                }),
              }),
        };
      });
    },

    tickReportCompared: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      // The tick vouches for amounts only the members' copy prints.
      requireMembersReader(caller);
      if (!HEX64.test(request.minutesSha256) || !HEX64.test(request.reportSha256)) throw invalid('minutes_sha256 and report_sha256 are 64 lowercase hex characters');
      return tx(async (client) => {
        const edition = await loadEdition(client, request.editionId, true);
        if (!OPEN.has(edition.status)) throw new ConnectError(FROZEN_TICK, Code.FailedPrecondition);
        const now = await compare(client, edition);
        if (now.report === null) throw new ConnectError(NO_REPORT_TICK, Code.FailedPrecondition);
        const c = now.comparison;
        if (c === undefined) throw new ConnectError(NO_MINUTES_TICK, Code.FailedPrecondition);
        if (c.minutes.toString('hex') !== request.minutesSha256 || c.report.toString('hex') !== request.reportSha256) throw new ConnectError(STALE_TICK, Code.Aborted);
        await client.query(
          `INSERT INTO issue_report_tick (edition_id, minutes_sha256, report_sha256, ticked_by_sub) VALUES ($1, $2, $3, $4)
           ON CONFLICT (edition_id) DO UPDATE SET minutes_sha256 = EXCLUDED.minutes_sha256, report_sha256 = EXCLUDED.report_sha256,
             ticked_by_sub = EXCLUDED.ticked_by_sub, ticked_at = now()`,
          [edition.id, c.minutes, c.report, caller.subject],
        );
        // The subject and who, never an amount.
        await recordAudit(client, caller, { action: 'report_compared', subjectKind: 'edition', subjectId: edition.id });
        return {};
      });
    },
  };
}
