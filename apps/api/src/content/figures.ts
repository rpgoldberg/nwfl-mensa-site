// ============================================================================
// NEWS-RENDER R3a: the issue's figures (0039) and the freeze check (S11).
//
//   GetTreasurerReport / SaveTreasurerReport   the Treasurer (nwfl-office-
//       treasurer) or the Admin, who reads the members' copy (A17). Amounts in cents: deposits and checks 0 or
//       more, every amount under 10^12 cents in size, and beginning +
//       deposits - checks = ending, checked here with the officer's own
//       message before the database's CHECK (item 15).
//   GetMembershipStats / SaveMembershipStats   the Membership Officer
//       (nwfl-office-membership) or the Admin, who reads the members' copy. Counts only, 0 or more (16).
//   A save sets the edition's row whole, only while the edition is OPEN, read
//   under its row lock (SELECT ... FOR UPDATE, the freeze's lock: B2(3)), so a
//   save racing the freeze waits for it and is then refused. One audit row per
//   save, on its own subject, holding no amount and no count (item 21).
//   The period follows the save rule for printed text (save-text.ts, item 26).
//
//   GetFreezeCheck   the Editor or the Admin, who reads the members' copy:
//       the figures as that copy prints them, and the sha256 of each
//       audience's issue-render input as the freeze would pin it (A17: the
//       edition's pieces and the standing pages at their live version), all
//       from one snapshot. FreezeEdition (editions.ts) pins, then hashes what
//       it pinned, and rolls back when that is not what the Editor checked.
// The figures print in the members' copy only (D5); the public copy never
// carries them (render/issue-input.ts).
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { MEMBERSHIP_OFFICE, requireEditor, requireMembersReader, requireOffice } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { calendarSource } from '../events/service.js';
import {
  type ContentService,
  type MembershipStats,
  MembershipStatsSchema,
  type TreasurerReport,
  TreasurerReportSchema,
} from '../gen/nwfl/mensa/v1/content_pb.js';
import type { StructuredLogger } from '../platform/logger.js';
import { type Figures, figuresOf, issueInputHashes } from '../render/issue-input.js';
import { EDITION_SELECT, type EditionRow, editionMessages } from './editions.js';
import { asLf, refuseHidden } from './save-text.js';

/** The Treasurer's seat: nwfl-office-treasurer. */
export const TREASURER_OFFICE = 'treasurer';
/** Every amount is under this many cents in size (N4): ten billion dollars. */
export const MAX_CENTS = 1_000_000_000_000n;
/** A count's ceiling: the column is an integer; no chapter has a million members. */
const MAX_COUNT = 1_000_000;
const MAX_PERIOD = 120;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN = new Set(['planning', 'collecting', 'drafting']);

export const FROZEN_FIGURES = 'This issue is frozen for print: its figures cannot be changed now.';

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);

/** "$7,354.09", "-$30.00": cents as the form shows dollars. */
export function dollars(cents: bigint): string {
  const negative = cents < 0n;
  const whole = (negative ? -cents : cents).toString().padStart(3, '0');
  const units = whole.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}$${units}.${whole.slice(-2)}`;
}
const LIMIT = dollars(MAX_CENTS);

/** The period as stored: line breaks as LF, no hidden character (item 26), trimmed, 1 to 120 characters. */
function periodOf(value: string): string {
  const lf = asLf(value);
  refuseHidden([['period', lf]]);
  const period = lf.trim();
  if (period === '') throw invalid('The period is required: for example, "October and November 2026".');
  if ([...period].length > MAX_PERIOD) throw invalid(`The period is at most ${MAX_PERIOD} characters.`);
  return period;
}

/** A report checked as a whole, item 15: the officer's message, before the database's CHECK. */
export function checkReport(report: TreasurerReport | undefined): { period: string; beginning: bigint; deposits: bigint; checks: bigint; ending: bigint } {
  if (report === undefined) throw invalid("Enter the Treasurer's report.");
  const period = periodOf(report.periodLabel);
  const { beginningCents: beginning, depositsCents: deposits, checksCents: checks, endingCents: ending } = report;
  const sized = (cents: bigint): boolean => cents > -MAX_CENTS && cents < MAX_CENTS;
  if (!sized(beginning)) throw invalid(`The beginning balance must be less than ${LIMIT} in size.`);
  if (deposits < 0n) throw invalid('Deposits cannot be less than zero.');
  if (!sized(deposits)) throw invalid(`Deposits must be less than ${LIMIT}.`);
  if (checks < 0n) throw invalid('Checks and deductions cannot be less than zero.');
  if (!sized(checks)) throw invalid(`Checks and deductions must be less than ${LIMIT}.`);
  if (!sized(ending)) throw invalid(`The ending balance must be less than ${LIMIT} in size.`);
  const sum = beginning + deposits - checks;
  if (sum !== ending) {
    throw invalid(`The ending balance does not add up: the beginning balance plus deposits minus checks is ${dollars(sum)}, not ${dollars(ending)}. Check each amount.`);
  }
  return { period, beginning, deposits, checks, ending };
}

/** Membership figures checked as a whole, item 16: counts 0 or more. */
export function checkStats(stats: MembershipStats | undefined): { period: string; entered: number; exited: number; total: number } {
  if (stats === undefined) throw invalid('Enter the membership figures.');
  const period = periodOf(stats.periodLabel);
  const count = (value: number, name: string): number => {
    if (!Number.isInteger(value) || value < 0) throw invalid(`${name} cannot be less than zero.`);
    if (value >= MAX_COUNT) throw invalid(`${name} must be less than ${MAX_COUNT.toLocaleString('en-US')}.`);
    return value;
  };
  return { period, entered: count(stats.entered, 'Members who joined'), exited: count(stats.exited, 'Members who left'), total: count(stats.total, 'The total') };
}

const reportMessage = (t: NonNullable<Figures['treasurer']>): TreasurerReport =>
  create(TreasurerReportSchema, {
    periodLabel: t.periodLabel,
    beginningCents: BigInt(t.beginningCents),
    depositsCents: BigInt(t.depositsCents),
    checksCents: BigInt(t.checksCents),
    endingCents: BigInt(t.endingCents),
  });
const statsMessage = (m: NonNullable<Figures['membership']>): MembershipStats => create(MembershipStatsSchema, { periodLabel: m.periodLabel, entered: m.entered, exited: m.exited, total: m.total });

/**
 * A17: a form's office holder or the Admin, who reads the members' copy (the figures print in it only); whoever reads
 * only the public copy is refused the forms as the freeze check and the freeze refuse them.
 */
function figureReader(caller: Caller, office: string): void {
  requireOffice(caller, office);
  requireMembersReader(caller);
}

async function loadEdition(client: Pick<Db, 'query'>, id: string, lock: boolean): Promise<EditionRow> {
  if (!UUID.test(id)) throw invalid('edition_id is not an id');
  const { rows } = await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1${lock ? ' FOR UPDATE OF e' : ''}`, [id]);
  const row = rows[0];
  if (row === undefined) throw new ConnectError('edition not found', Code.NotFound);
  return row;
}

/** The edition, locked as the freeze locks it, and still open; else FROZEN_FIGURES (B2(3)). */
async function openForWrite(client: TxClient, id: string): Promise<EditionRow> {
  const edition = await loadEdition(client, id, true);
  if (!OPEN.has(edition.status)) throw new ConnectError(FROZEN_FIGURES, Code.FailedPrecondition);
  return edition;
}

export function figureHandlers(deps: { db: Db; logger: StructuredLogger }): Partial<ServiceImpl<typeof ContentService>> {
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(deps.db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };
  const editionMessage = async (client: Pick<Db, 'query'>, edition: EditionRow) => (await editionMessages(client, [edition]))[0];

  return {
    getTreasurerReport: async (request, ctx) => {
      figureReader(callerIn(ctx), TREASURER_OFFICE);
      const edition = await loadEdition(deps.db, request.editionId, false);
      const { treasurer } = await figuresOf(deps.db, edition.id);
      return { edition: await editionMessage(deps.db, edition), ...(treasurer === null ? {} : { report: reportMessage(treasurer) }) };
    },

    saveTreasurerReport: async (request, ctx) => {
      const caller = callerIn(ctx);
      figureReader(caller, TREASURER_OFFICE);
      const r = checkReport(request.report);
      return tx(async (client) => {
        const edition = await openForWrite(client, request.editionId);
        await client.query(
          `INSERT INTO treasurer_report (edition_id, period_label, beginning_cents, deposits_cents, checks_cents, ending_cents, entered_by_sub, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, now())
           ON CONFLICT (edition_id) DO UPDATE SET period_label = EXCLUDED.period_label, beginning_cents = EXCLUDED.beginning_cents,
             deposits_cents = EXCLUDED.deposits_cents, checks_cents = EXCLUDED.checks_cents, ending_cents = EXCLUDED.ending_cents,
             entered_by_sub = EXCLUDED.entered_by_sub, updated_at = now()`,
          [edition.id, r.period, r.beginning.toString(), r.deposits.toString(), r.checks.toString(), r.ending.toString(), caller.subject],
        );
        // Item 21: the subject and who, never an amount.
        await recordAudit(client, caller, { action: 'treasurer_report_save', subjectKind: 'treasurer_report', subjectId: edition.id });
        const { treasurer } = await figuresOf(client, edition.id);
        return { edition: await editionMessage(client, edition), report: reportMessage(treasurer as NonNullable<Figures['treasurer']>) };
      });
    },

    getMembershipStats: async (request, ctx) => {
      figureReader(callerIn(ctx), MEMBERSHIP_OFFICE);
      const edition = await loadEdition(deps.db, request.editionId, false);
      const { membership } = await figuresOf(deps.db, edition.id);
      return { edition: await editionMessage(deps.db, edition), ...(membership === null ? {} : { stats: statsMessage(membership) }) };
    },

    saveMembershipStats: async (request, ctx) => {
      const caller = callerIn(ctx);
      figureReader(caller, MEMBERSHIP_OFFICE);
      const m = checkStats(request.stats);
      return tx(async (client) => {
        const edition = await openForWrite(client, request.editionId);
        await client.query(
          `INSERT INTO membership_stats (edition_id, period_label, entered, exited, total, entered_by_sub, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())
           ON CONFLICT (edition_id) DO UPDATE SET period_label = EXCLUDED.period_label, entered = EXCLUDED.entered, exited = EXCLUDED.exited,
             total = EXCLUDED.total, entered_by_sub = EXCLUDED.entered_by_sub, updated_at = now()`,
          [edition.id, m.period, m.entered, m.exited, m.total, caller.subject],
        );
        // Item 21: the subject and who, never a count.
        await recordAudit(client, caller, { action: 'membership_stats_save', subjectKind: 'membership_stats', subjectId: edition.id });
        const { membership } = await figuresOf(client, edition.id);
        return { edition: await editionMessage(client, edition), stats: statsMessage(membership as NonNullable<Figures['membership']>) };
      });
    },

    getFreezeCheck: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      requireMembersReader(caller);
      // One transaction: the figures and both hashes are read from the same snapshot.
      return tx(async (client) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const edition = await loadEdition(client, request.editionId, false);
        const { treasurer, membership } = await figuresOf(client, edition.id);
        // A17: hashed as the freeze would pin it (standing pages at their live version), from this one snapshot.
        const hashes = await issueInputHashes(client, calendarSource(client, deps.logger), edition, 'frozen');
        return {
          edition: await editionMessage(client, edition),
          ...(treasurer === null ? {} : { treasurer: reportMessage(treasurer) }),
          ...(membership === null ? {} : { membership: statsMessage(membership) }),
          membersInputSha256: hashes?.members.toString('hex') ?? '',
          publicInputSha256: hashes?.public.toString('hex') ?? '',
        };
      });
    },
  };
}
