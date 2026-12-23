// ============================================================================
// COMPOSE C1: the issue page's "Still needed" list (GetIssueChecks), in plain
// words for the Newsletter Editor:
//   - the minutes (missing, waiting for approval, in; in with a newer version
//     waiting, whose text is never compared), the Treasurer's report
//     (missing, in, compared with the minutes) and the membership figures
//     (missing, in); one line when nothing is missing (C1-1);
//   - the report's four amounts, each with the passages of the minutes' text
//     it appears in, the amount marked; the site never says "found": the
//     Editor reads the sign and the words and confirms with one tick (C1-2);
//   - two warnings that never block: the beginning balance against the last
//     report's ending balance (C1-3), and the last total plus who joined, less
//     who left, against the new total (C1-4);
//   - the sign-off page's "wait for the minutes" (C1-6).
// The tick is a post of its own (tick.ts): only its form's confirm=yes, with
// the two hashes the page was read with, ticks; then back to the issue page.
// ============================================================================
import { ApiNotFound, type Reader } from '../api/client';
import { type AmountPassage, type EditorApi, EditorRefused, type IssueChecks, type MinutesStateName, NotAllowed, SignInAgain, VersionChanged } from '../api/editor';
import { countText, dollars } from './figures';
import { ISSUE_LINKS, editionLabel } from './issue';
import { NotConfirmed } from '../api/saving';
import { notConfirmedText } from '../not-confirmed';

/** C1-2: said on the issue page and the freeze page when the minutes are in and a newer version of them waits. */
export function newerMinutesLine(checks: IssueChecks): string | undefined {
  return checks.minutes === 'in' && checks.newerMinutesWaiting
    ? 'A newer version of the minutes is waiting for approval. The amounts were compared with the version that will print.'
    : undefined;
}

/** C1-1: one line when nothing is missing; else one line per part. */
export function stillNeeded(checks: IssueChecks): { done?: string; lines: string[] } {
  const newer = newerMinutesLine(checks);
  if (checks.minutes === 'in' && newer === undefined && checks.treasurer === 'compared' && checks.membership === 'in') {
    return { done: "Nothing is missing: the minutes, the Treasurer's report (compared with the minutes) and the membership figures are all in.", lines: [] };
  }
  const minutes = {
    missing: 'Minutes: missing. None are picked for this issue yet.',
    waiting: 'Minutes: waiting for approval. They print only once they are approved and published.',
    in: newer === undefined ? 'Minutes: in.' : `Minutes: in. ${newer}`,
  }[checks.minutes];
  const report =
    checks.treasurer === 'missing'
      ? "Treasurer's report: missing. The Treasurer has not entered it yet."
      : checks.treasurer === 'compared'
        ? "Treasurer's report: in, and compared with the minutes."
        : checks.inMinutes?.tickLapsed === true
          ? "Treasurer's report: in. It was compared with the minutes, but the minutes or the report changed since: compare them again."
          : "Treasurer's report: in, not yet compared with the minutes.";
  const membership = checks.membership === 'missing' ? 'Membership figures: missing. The Membership Officer has not entered them yet.' : 'Membership figures: in.';
  return { lines: [minutes, report, membership] };
}

/** C1-2: the line above the amounts' table: the site shows, the Editor judges. */
export const AMOUNTS_LEAD = 'The site shows where each amount appears; read the sign and the words yourself before you tick.';
/** C1-2: the table's column for the passages. */
export const WHERE_HEADER = 'Where the minutes show it';
/** C1-2: an amount whose digits are nowhere in the minutes' text. */
export const NOT_SEEN = 'Not seen in the text of the minutes: check by eye.';

/** C1-2: the report's amounts, each with the passages of the minutes it appears in; none without a comparison. */
export function amountRows(checks: IssueChecks): { label: string; amount: string; passages: AmountPassage[] }[] {
  const r = checks.report;
  const m = checks.inMinutes;
  if (r === undefined || m === undefined) return [];
  const row = (label: string, cents: number, passages: AmountPassage[]) => ({ label, amount: dollars(cents), passages });
  return [
    row('Beginning balance', r.beginningCents, m.passages.beginning),
    row('Deposits', r.depositsCents, m.passages.deposits),
    row('Checks and deductions', r.checksCents, m.passages.checks),
    row('Ending balance', r.endingCents, m.passages.ending),
  ];
}

const more = (difference: number, word: (n: number) => string, less: string): string => `${word(Math.abs(difference))} ${difference > 0 ? 'more' : less}`;

/** C1-3: the beginning balance against the last earlier report's ending balance. A warning only. */
export function balanceLine(checks: IssueChecks): { warn: boolean; text: string } | undefined {
  const b = checks.balance;
  if (b === undefined) return undefined;
  if (b.earlier === undefined) return { warn: false, text: "There is no earlier Treasurer's report to compare the beginning balance with." };
  const last = editionLabel(b.earlier);
  if (b.beginningCents === b.earlierEndingCents) return { warn: false, text: `The beginning balance, ${dollars(b.beginningCents)}, is the ending balance of ${last}.` };
  return {
    warn: true,
    text: `The beginning balance, ${dollars(b.beginningCents)}, is not the ending balance of ${last}, which was ${dollars(b.earlierEndingCents)}. The difference is ${more(b.beginningCents - b.earlierEndingCents, dollars, 'less')}.`,
  };
}

/** C1-4: the last earlier total, plus who joined, less who left, against the new total. A warning only. */
export function membershipLine(checks: IssueChecks): { warn: boolean; text: string } | undefined {
  const c = checks.carriedMembership;
  if (c === undefined) return undefined;
  if (c.earlier === undefined) return { warn: false, text: 'There are no earlier membership figures to compare the total with.' };
  const expected = c.earlierTotal + c.entered - c.exited;
  const sum = `the last total (${countText(c.earlierTotal)}, ${editionLabel(c.earlier)}) plus ${countText(c.entered)} who joined, less ${countText(c.exited)} who left`;
  if (expected === c.total) return { warn: false, text: `The total, ${countText(c.total)}, is ${sum}.` };
  return { warn: true, text: `The total, ${countText(c.total)}, is not ${sum}, which makes ${countText(expected)}. The difference is ${more(c.total - expected, countText, 'fewer')}.` };
}

/** C1-6: the sign-off page asks the Editor to wait for the minutes while they are not in. */
export function minutesWaitLine(minutes: MinutesStateName): string | undefined {
  if (minutes === 'missing') return 'The minutes are not in this issue yet. Wait for them before you ask for the sign-off: adding them later changes the issue, and a change cancels the sign-off.';
  if (minutes === 'waiting') {
    return 'The minutes are still waiting for approval. Wait until they are published before you ask for the sign-off: publishing them later changes the issue, and a change cancels the sign-off.';
  }
  return undefined;
}

type Field = (name: string) => string | undefined;
const HEX64 = /^[0-9a-f]{64}$/;
const back = (editionId: string, how: 'done' | 'changed' | 'refused' | 'unknown') => ({ redirect: `${ISSUE_LINKS.issue(editionId)}?tick=${how}#still-needed` });

export type TickOutcome = { redirect: string } | { signIn: true } | { status: number; text: string };

/** C1-2: the tick's post: only its own form (confirm=yes) with the two hashes the page compared; then back to the issue. */
export async function runTick(api: EditorApi, reader: Reader | undefined, editionId: string, field: Field): Promise<TickOutcome> {
  const minutesSha256 = field('minutes') ?? '';
  const reportSha256 = field('report') ?? '';
  if (field('confirm') !== 'yes' || !HEX64.test(minutesSha256) || !HEX64.test(reportSha256)) return { status: 400, text: 'Use the tick on the issue page.' };
  if (reader === undefined) return { signIn: true };
  try {
    await api.tickReportCompared(reader, editionId, { minutesSha256, reportSha256 });
    return back(editionId, 'done');
  } catch (error) {
    if (error instanceof VersionChanged) return back(editionId, 'changed');
    if (error instanceof EditorRefused) return back(editionId, 'refused');
    if (error instanceof SignInAgain) return { signIn: true };
    if (error instanceof NotAllowed) return { status: 403, text: "Only the Newsletter Editor or the Admin who reads the members' copy can tick this." };
    if (error instanceof ApiNotFound) return { status: 404, text: 'There is no such issue.' };
    if (error instanceof NotConfirmed) return back(editionId, 'unknown');
    return { status: 503, text: 'The site could not reach its records just now. Nothing was ticked. Try again in a few minutes.' };
  }
}

/** After the tick's redirect (?tick=): what happened, in a sentence. */
export function tickedLine(params: URLSearchParams): string | undefined {
  switch (params.get('tick')) {
    case 'done':
      return "Ticked: the Treasurer's report is compared with the minutes as they are now.";
    case 'unknown':
      return `${notConfirmedText('ticked')} The page below shows it as it is now.`;
    case 'changed':
      return "Nothing was ticked: the minutes or the Treasurer's report changed since the page was opened. Look at them again below.";
    case 'refused':
      return 'Nothing was ticked: the issue is frozen, or the minutes or the report are no longer in it.';
    default:
      return undefined;
  }
}
