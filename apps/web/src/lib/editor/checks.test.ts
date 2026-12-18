// COMPOSE C1: the issue page's "Still needed" list, the report against the minutes, the two follow-on warnings, and
// the tick's post. Every name and amount is made up.
import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditionSummary, type EditorApi, EditorRefused, type IssueChecks, NotAllowed, SignInAgain, VersionChanged } from '../api/editor';
import { AMOUNTS_LEAD, NOT_SEEN, WHERE_HEADER, amountRows, balanceLine, membershipLine, minutesWaitLine, newerMinutesLine, runTick, stillNeeded, tickedLine } from './checks';

const E = 'e0000000-0000-4000-8000-00000000000a';
const edition = (title: string): EditionSummary => ({ id: E, slug: '2030-01', title, volume: 1, issueNumber: 2, status: 'drafting', kind: 'regular' }) as EditionSummary;
const base: IssueChecks = { edition: edition('Made-up issue'), minutes: 'in', treasurer: 'compared', membership: 'in', figuresWithheld: false, newerMinutesWaiting: false };
const HEX = 'a'.repeat(64);
const fields = (values: Record<string, string>) => (name: string) => values[name];

describe('stillNeeded (C1-1)', () => {
  it('says in one line when nothing is missing', () => {
    expect(stillNeeded(base)).toEqual({ done: 'Nothing is missing: the minutes, the Treasurer\'s report (compared with the minutes) and the membership figures are all in.', lines: [] });
  });

  it('lists each part with where it stands, the missing ones first in the issue order', () => {
    expect(stillNeeded({ ...base, minutes: 'missing', treasurer: 'missing', membership: 'missing' }).lines).toEqual([
      'Minutes: missing. None are picked for this issue yet.',
      "Treasurer's report: missing. The Treasurer has not entered it yet.",
      'Membership figures: missing. The Membership Officer has not entered them yet.',
    ]);
    expect(stillNeeded({ ...base, minutes: 'waiting', treasurer: 'in' }).lines).toEqual([
      'Minutes: waiting for approval. They print only once they are approved and published.',
      "Treasurer's report: in, not yet compared with the minutes.",
      'Membership figures: in.',
    ]);
    expect(stillNeeded({ ...base, treasurer: 'in', inMinutes: { passages: { beginning: [], deposits: [], checks: [], ending: [] }, minutesSha256: HEX, reportSha256: HEX, ticked: false, tickLapsed: true } }).lines).toEqual([
      'Minutes: in.',
      "Treasurer's report: in. It was compared with the minutes, but the minutes or the report changed since: compare them again.",
      'Membership figures: in.',
    ]);
    expect(stillNeeded({ ...base, membership: 'missing' }).lines[1]).toBe("Treasurer's report: in, and compared with the minutes.");
  });

  it('says when a newer version of the minutes waits, and is then not done', () => {
    expect(stillNeeded({ ...base, newerMinutesWaiting: true })).toEqual({
      lines: [
        'Minutes: in. A newer version of the minutes is waiting for approval. The amounts were compared with the version that will print.',
        "Treasurer's report: in, and compared with the minutes.",
        'Membership figures: in.',
      ],
    });
    expect(newerMinutesLine({ ...base, newerMinutesWaiting: true })).toBe('A newer version of the minutes is waiting for approval. The amounts were compared with the version that will print.');
    expect(newerMinutesLine(base)).toBeUndefined();
    expect(newerMinutesLine({ ...base, minutes: 'waiting', newerMinutesWaiting: true })).toBeUndefined();
  });
});

describe('amountRows (C1-2)', () => {
  it('shows each amount with where the minutes show it, never "found"; none without a comparison', () => {
    expect(amountRows(base)).toEqual([]);
    const shown = { before: 'We began with $', amount: '1,234.50', after: ' in all.', clippedBefore: false, clippedAfter: true };
    const checks: IssueChecks = {
      ...base,
      report: { periodLabel: 'P', beginningCents: 123450, depositsCents: 20000, checksCents: 3450, endingCents: -3000 },
      inMinutes: { passages: { beginning: [shown], deposits: [], checks: [shown, shown], ending: [] }, minutesSha256: HEX, reportSha256: HEX, ticked: false, tickLapsed: false },
    };
    expect(amountRows(checks)).toEqual([
      { label: 'Beginning balance', amount: '$1,234.50', passages: [shown] },
      { label: 'Deposits', amount: '$200.00', passages: [] },
      { label: 'Checks and deductions', amount: '$34.50', passages: [shown, shown] },
      { label: 'Ending balance', amount: '-$30.00', passages: [] },
    ]);
    expect(AMOUNTS_LEAD).toBe('The site shows where each amount appears; read the sign and the words yourself before you tick.');
    expect(NOT_SEEN).toBe('Not seen in the text of the minutes: check by eye.');
    expect(WHERE_HEADER).toBe('Where the minutes show it');
    expect(`${AMOUNTS_LEAD} ${NOT_SEEN} ${WHERE_HEADER}`).not.toMatch(/found|match/i);
  });
});

describe('balanceLine (C1-3) and membershipLine (C1-4)', () => {
  it('says there is nothing to compare with, that it follows on, or both amounts and the difference', () => {
    expect(balanceLine(base)).toBeUndefined();
    expect(balanceLine({ ...base, balance: { earlierEndingCents: 0, beginningCents: 5000 } })).toEqual({ warn: false, text: 'There is no earlier Treasurer\'s report to compare the beginning balance with.' });
    expect(balanceLine({ ...base, balance: { earlier: edition('Made-up earlier'), earlierEndingCents: 5000, beginningCents: 5000 } })).toEqual({
      warn: false,
      text: 'The beginning balance, $50.00, is the ending balance of Made-up earlier (Volume 1, Issue 2).',
    });
    expect(balanceLine({ ...base, balance: { earlier: edition('Made-up earlier'), earlierEndingCents: 5000, beginningCents: 4953 } })).toEqual({
      warn: true,
      text: 'The beginning balance, $49.53, is not the ending balance of Made-up earlier (Volume 1, Issue 2), which was $50.00. The difference is $0.47 less.',
    });
    expect(balanceLine({ ...base, balance: { earlier: edition('Made-up earlier'), earlierEndingCents: -100, beginningCents: 1000 } })?.text).toMatch(/The difference is \$11\.00 more\.$/);
  });

  it('adds who joined and takes away who left', () => {
    expect(membershipLine(base)).toBeUndefined();
    expect(membershipLine({ ...base, carriedMembership: { earlierTotal: 0, entered: 1, exited: 0, total: 9 } })).toEqual({ warn: false, text: 'There are no earlier membership figures to compare the total with.' });
    expect(membershipLine({ ...base, carriedMembership: { earlier: edition('Made-up earlier'), earlierTotal: 100, entered: 7, exited: 3, total: 104 } })).toEqual({ warn: false, text: 'The total, 104, is the last total (100, Made-up earlier (Volume 1, Issue 2)) plus 7 who joined, less 3 who left.' });
    expect(membershipLine({ ...base, carriedMembership: { earlier: edition('Made-up earlier'), earlierTotal: 1000, entered: 1, exited: 1, total: 1002 } })).toEqual({
      warn: true,
      text: 'The total, 1,002, is not the last total (1,000, Made-up earlier (Volume 1, Issue 2)) plus 1 who joined, less 1 who left, which makes 1,000. The difference is 2 more.',
    });
    expect(membershipLine({ ...base, carriedMembership: { earlier: edition('Made-up earlier'), earlierTotal: 10, entered: 0, exited: 0, total: 9 } })?.text).toMatch(/The difference is 1 fewer\.$/);
  });
});

describe('minutesWaitLine (C1-6, the sign-off page)', () => {
  it('asks to wait for the minutes only while they are not in', () => {
    expect(minutesWaitLine('in')).toBeUndefined();
    expect(minutesWaitLine('missing')).toBe('The minutes are not in this issue yet. Wait for them before you ask for the sign-off: adding them later changes the issue, and a change cancels the sign-off.');
    expect(minutesWaitLine('waiting')).toBe('The minutes are still waiting for approval. Wait until they are published before you ask for the sign-off: publishing them later changes the issue, and a change cancels the sign-off.');
  });
});

describe('runTick (the tick\'s post)', () => {
  const api = (tick: EditorApi['tickReportCompared']) => ({ tickReportCompared: vi.fn(tick) }) as unknown as EditorApi;
  const reader = { bearer: 'b', subject: 's' } as never;
  const good = fields({ minutes: HEX, report: 'b'.repeat(64), confirm: 'yes' });

  it('ticks exactly what the page compared, then goes back to the issue saying so', async () => {
    const a = api(() => Promise.resolve());
    expect(await runTick(a, reader, E, good)).toEqual({ redirect: `/officer-area/issues/${E}?tick=done#still-needed` });
    expect(a.tickReportCompared).toHaveBeenCalledWith(reader, E, { minutesSha256: HEX, reportSha256: 'b'.repeat(64) });
  });

  it('needs the confirm field and two hashes; a changed issue, a refusal and the rest are said plainly', async () => {
    const never = api(() => Promise.reject(new Error('never')));
    expect(await runTick(never, reader, E, fields({ minutes: HEX, report: HEX }))).toEqual({ status: 400, text: 'Use the tick on the issue page.' });
    expect(await runTick(never, reader, E, fields({ minutes: 'x', report: HEX, confirm: 'yes' }))).toEqual({ status: 400, text: 'Use the tick on the issue page.' });
    expect(await runTick(never, undefined, E, good)).toEqual({ signIn: true });
    expect(await runTick(api(() => Promise.reject(new VersionChanged('TickReportCompared'))), reader, E, good)).toEqual({ redirect: `/officer-area/issues/${E}?tick=changed#still-needed` });
    expect(await runTick(api(() => Promise.reject(new EditorRefused('TickReportCompared', 'frozen'))), reader, E, good)).toEqual({ redirect: `/officer-area/issues/${E}?tick=refused#still-needed` });
    expect(await runTick(api(() => Promise.reject(new SignInAgain('TickReportCompared'))), reader, E, good)).toEqual({ signIn: true });
    expect(await runTick(api(() => Promise.reject(new NotAllowed('TickReportCompared', 'no'))), reader, E, good)).toEqual({ status: 403, text: 'Only the Newsletter Editor or the Admin who reads the members\' copy can tick this.' });
    expect(await runTick(api(() => Promise.reject(new ApiNotFound('TickReportCompared'))), reader, E, good)).toEqual({ status: 404, text: 'There is no such issue.' });
    expect(await runTick(api(() => Promise.reject(new ApiUnavailable('TickReportCompared'))), reader, E, good)).toEqual({
      status: 503,
      text: 'The site could not reach its records just now. Nothing was ticked. Try again in a few minutes.',
    });
  });

  it('says what happened after the redirect, and nothing for anything else', () => {
    expect(tickedLine(new URLSearchParams('tick=done'))).toBe('Ticked: the Treasurer\'s report is compared with the minutes as they are now.');
    expect(tickedLine(new URLSearchParams('tick=changed'))).toBe('Nothing was ticked: the minutes or the Treasurer\'s report changed since the page was opened. Look at them again below.');
    expect(tickedLine(new URLSearchParams('tick=refused'))).toBe('Nothing was ticked: the issue is frozen, or the minutes or the report are no longer in it.');
    expect(tickedLine(new URLSearchParams('tick=other'))).toBeUndefined();
    expect(tickedLine(new URLSearchParams(''))).toBeUndefined();
  });
});
