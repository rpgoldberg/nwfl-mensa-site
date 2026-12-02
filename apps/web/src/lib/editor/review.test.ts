import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { EditorRefused, type EditorApi, type EditorItem, type EditorVersion, type HistoryStep, LinksChanged, NotAllowed, type PieceLink, SignInAgain, VersionChanged } from '../api/editor';
import { hashHex } from './form';
import { statusOf } from './status';
import {
  APPROVE_NOTE,
  REVIEW_LINKS,
  SIGN_IN_AGAIN,
  actingChoice,
  answerWords,
  machineWords,
  doneText,
  errorList,
  enteredForOffice,
  frozenEditionOf,
  homeCounts,
  homeLines,
  isPublisher,
  linkRows,
  linksPanel,
  linksSummary,
  loadFailure,
  parseActing,
  parseAnswers,
  queueDoneText,
  answerLabels,
  reviewQueue,
  reviewOffers,
  rowKey,
  runPublish,
  runReview,
  runTakeDown,
  takenDown,
} from './review';

const ROSTER = [
  { id: '11111111-1111-4111-8111-111111111111', slug: 'president', title: 'President' },
  { id: '33333333-3333-4333-8333-333333333333', slug: 'treasurer', title: 'Treasurer' },
  { id: '55555555-5555-4555-8555-555555555555', slug: 'member-at-large', title: 'Member at Large' },
];
const ID = 'c0e20000-0000-4000-8000-0000000000e4';
const HASH = new Uint8Array(32).fill(7);
const LINKS_HASH = new Uint8Array(32).fill(9);
const reader = { bearer: 'token' };

function version(over: Partial<EditorVersion> = {}): EditorVersion {
  return {
    id: 'v1',
    number: 1,
    status: 'ready',
    title: 'T',
    summary: '',
    visibility: 'public',
    markup: '',
    markupWithheld: false,
    contentHash: HASH,
    targets: { website: true, newsletter: false, email: false },
    editionId: '',
    printAsIs: false,
    onBehalfOf: '',
    sendBackNote: '',
    callerEdited: false,
    callerMayApprove: true,
    callerMayPublish: false,
    approvedAsLabel: '',
    approvalKindSelf: false,
    ...over,
  };
}
const item = (over: Partial<EditorItem> = {}, working: Partial<EditorVersion> | undefined = {}): EditorItem => ({
  id: ID,
  slug: 's',
  kind: 'announcement',
  officeId: ROSTER[0]!.id,
  state: 'ready',
  ...(working === undefined ? {} : { working: version(working) }),
  ...over,
});
const link = (over: Partial<PieceLink> = {}): PieceLink => ({ url: 'https://club.example/a', label: '', where: 'in the text', loginWalled: false, neverFetched: false, answeredByLabel: '', reviewerAnswer: 'none', accepted: false, ...over });
const form = (fields: Record<string, string>) => (name: string) => fields[name];
/** A fake API: the piece reads back whole unless a test says otherwise (the guard's re-read, round 4). */
const fakeApi = (over: Partial<EditorApi> = {}) => ({ getWorkingItem: vi.fn().mockResolvedValue(item()), ...over }) as EditorApi;

describe('who reviews and publishes', () => {
  it('names the Webmaster and the Admin as publishers, no one else', () => {
    expect(isPublisher(['nwfl-webmaster'])).toBe(true);
    expect(isPublisher(['nwfl-admin'])).toBe(true);
    expect(isPublisher(['nwfl-officers', 'nwfl-office-president'])).toBe(false);
  });

  it('offers only the offices a person holds: one as words, two or more as a choice, none as their role', () => {
    expect(actingChoice(['nwfl-officers', 'nwfl-office-treasurer'], ROSTER)).toEqual({ kind: 'one', office: ROSTER[1] });
    expect(actingChoice(['nwfl-officers', 'nwfl-office-treasurer', 'nwfl-office-member-at-large', 'nwfl-office-unknown'], ROSTER)).toEqual({ kind: 'pick', offices: [ROSTER[1], ROSTER[2]] });
    // The Admin acts for every office when writing, but approves only as what they hold.
    expect(actingChoice(['nwfl-admin'], ROSTER)).toEqual({ kind: 'none', label: 'Admin' });
    expect(actingChoice(['nwfl-webmaster'], ROSTER)).toEqual({ kind: 'none', label: 'Webmaster' });
    expect(actingChoice(['nwfl-officers'], ROSTER)).toEqual({ kind: 'none', label: 'Officer' });
  });

  it('reads the acting office from a choice, and refuses one the person does not hold or none at all', () => {
    const pick = actingChoice(['nwfl-office-treasurer', 'nwfl-office-member-at-large'], ROSTER);
    expect(parseActing(form({ acting: ROSTER[2]!.id }), pick)).toEqual({ ok: true, officeId: ROSTER[2]!.id });
    expect(parseActing(form({ acting: ROSTER[0]!.id }), pick)).toEqual({ ok: false, error: 'Choose which of your offices you act for.' });
    expect(parseActing(form({}), pick)).toEqual({ ok: false, error: 'Choose which of your offices you act for.' });
    // One office or none: nothing to choose; whatever was posted is not read.
    expect(parseActing(form({ acting: ROSTER[0]!.id }), actingChoice(['nwfl-office-treasurer'], ROSTER))).toEqual({ ok: true, officeId: ROSTER[1]!.id });
    expect(parseActing(form({ acting: ROSTER[0]!.id }), actingChoice(['nwfl-admin'], ROSTER))).toEqual({ ok: true, officeId: '' });
  });

  it('with the roster unread, an office holder is told to reload and nothing is sent for no office (N1)', () => {
    const unknown = actingChoice(['nwfl-officers', 'nwfl-office-treasurer', 'nwfl-office-member-at-large'], undefined);
    expect(unknown).toEqual({ kind: 'unknown' });
    expect(actingChoice(['nwfl-officers', 'nwfl-office-treasurer'], undefined)).toEqual({ kind: 'unknown' });
    expect(parseActing(form({ acting: ROSTER[1]!.id }), unknown)).toEqual({ ok: false, error: 'We could not load your offices, so nothing was sent. Reload the page, then try again.' });
    // Holding no office, there is nothing to load: their role says who acted.
    expect(actingChoice(['nwfl-webmaster'], undefined)).toEqual({ kind: 'none', label: 'Webmaster' });
  });
});

describe('the queue (S6) and the officer-area counts', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 10, 17, 16, minute));
  const waitingNew = item({ id: 'new' }, { readyAt: at(30) });
  const waitingOld = item({ id: 'old' }, { readyAt: at(10), callerEdited: true, callerMayApprove: false });
  const waitingNoTime = item({ id: 'no-time' }, {});
  const clearedOld = item({ id: 'c-old' }, { status: 'cleared', approvedAt: at(5), callerMayApprove: false, callerMayPublish: true });
  const clearedNew = item({ id: 'c-new', state: 'published' }, { status: 'cleared', approvedAt: at(40), callerMayApprove: false });
  const draft = item({ id: 'draft', state: 'draft' }, { status: 'draft', callerMayApprove: false });

  it('lists what waits for approval and what is approved, oldest first, a missing time last', () => {
    const queue = reviewQueue([waitingNew, draft, clearedNew, waitingNoTime, waitingOld, clearedOld]);
    expect(queue.waiting.map((i) => i.id)).toEqual(['old', 'new', 'no-time']);
    expect(queue.toPublish.map((i) => i.id)).toEqual(['c-old', 'c-new']);
  });

  it('counts what this person may approve (not what they edited) and publish, in words', () => {
    const counts = homeCounts([waitingNew, waitingOld, waitingNoTime, clearedOld, clearedNew, draft]);
    expect(counts).toEqual({ toApprove: 2, toPublish: 1 });
    // E4 round 2: a version with parts withheld from the caller (no hash) is not theirs to approve or publish.
    const partWaiting = item({}, { readyAt: new Date(1), contentHash: new Uint8Array(0), markupWithheld: true });
    const partCleared = item({}, { status: 'cleared', callerMayPublish: true, contentHash: new Uint8Array(0), markupWithheld: true });
    expect(homeCounts([waitingNew, partWaiting, clearedOld, partCleared])).toEqual({ toApprove: 1, toPublish: 1 });
    expect(homeLines(counts, true)).toEqual(['2 pieces wait for your approval.', '1 piece is approved and ready to publish.']);
    expect(homeLines({ toApprove: 1, toPublish: 3 }, true)).toEqual(['1 piece waits for your approval.', '3 pieces are approved and ready to publish.']);
    // Not a publisher: no publish line, even with a count.
    expect(homeLines({ toApprove: 0, toPublish: 3 }, false)).toEqual(['No pieces wait for your approval.']);
  });
});

describe('the links panel (S7)', () => {
  it('says each link\'s latest answer and who gave it, and how many are checked', () => {
    const links = [
      link({ url: 'https://club.example/a', accepted: true, answeredByLabel: 'Treasurer', reviewerAnswer: 'yes' }),
      link({ url: 'https://club.example/b', answeredByLabel: 'Webmaster', reviewerAnswer: 'no' }),
      link({ url: 'https://www.facebook.com/x', loginWalled: true, label: 'our group' }),
    ];
    expect(linkRows(links).map((r) => [r.index, r.answer, r.text])).toEqual([
      [0, 'yes', 'https://club.example/a'],
      [1, 'no', 'https://club.example/b'],
      [2, 'none', 'our group'],
    ]);
    expect(linkRows(links).map(answerWords)).toEqual([
      'Checked by Treasurer: it shows the right page.',
      'Webmaster answered no: it does not show the right page.',
      'Not checked yet.',
    ]);
    // L-ITEM: "checked" is what the gate accepts, so a no is not counted (E7B S1).
    expect(linksSummary(links)).toBe('1 of 3 links checked.');
    expect(linksSummary([link()])).toBe('0 of 1 link checked.');
    expect(linksSummary([])).toBe('This piece has no links.');
  });

  it("L-ITEM: counts a link the link checker found working as checked, and reads a yes over the checker's DROP as the reviewer's own answer", () => {
    const at = new Date('2026-11-14T15:00:00Z');
    const links = [
      link({ url: 'https://club.example/ok', accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: at } }),
      // A yes with no note over a DROP: the reviewer said yes, and the gate still waits.
      link({ url: 'https://club.example/drop', answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', machine: { verdict: 'drop', reasons: ['dead'], checkedAt: at } }),
    ];
    expect(linkRows(links).map((r) => r.answer)).toEqual(['none', 'yes']);
    expect(linksSummary(links)).toBe('1 of 2 links checked.');
  });

  it("L-ITEM: says the link checker's verdict and its age per row, in plain words", () => {
    const now = new Date('2026-11-15T15:00:00Z');
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const HOUR = 3_600_000;
    const words = (over: Partial<PieceLink>) => machineWords(linkRows([link(over)])[0] as ReturnType<typeof linkRows>[number], now);
    expect(words({})).toBe('The link checker has not checked it yet.');
    expect(words({ loginWalled: true })).toBe('The link checker does not open links that need a sign-in: a person checks it.');
    expect(words({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(20 * 60_000) } })).toBe('The link checker found it working less than an hour ago.');
    expect(words({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } })).toBe('The link checker found it working 1 hour ago.');
    expect(words({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(5 * HOUR) } })).toBe('The link checker found it working 5 hours ago.');
    expect(words({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(24 * HOUR) } })).toBe('The link checker found it working 1 day ago.');
    expect(words({ machine: { verdict: 'ok', reasons: [], checkedAt: ago(8 * 24 * HOUR) } })).toBe(
      'The link checker found it working 8 days ago. That no longer counts (an OK counts for 7 days): it checks the link again, or a person answers.',
    );
    expect(words({ machine: { verdict: 'confirm', reasons: ['blocked'], checkedAt: ago(2 * HOUR) } })).toBe('The link checker could not tell 2 hours ago (blocked): a person checks it.');
    expect(words({ machine: { verdict: 'drop', reasons: ['dead', 'nxdomain'], checkedAt: ago(3 * 24 * HOUR) } })).toBe(
      'The link checker found it broken 3 days ago (dead, nxdomain). Answer Yes only with a note saying why it is right.',
    );
    // A clock a little behind the API: never "in the future".
    expect(words({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: new Date(now.getTime() + 60_000) } })).toBe('The link checker found it working less than an hour ago.');
  });

  // Fix round 1 (GATE-5, challenger panel probe): each row is worded from what the gate says (`accepted`),
  // so the panel never says a link is checked while Approve still waits for it, or the other way round.
  describe('words each row from what the gate accepts', () => {
    const now = new Date('2026-11-16T15:00:00Z');
    const HOUR = 3_600_000;
    const ago = (ms: number) => new Date(now.getTime() - ms);
    const rowOf = (over: Partial<PieceLink>) => linkRows([link(over)])[0] as ReturnType<typeof linkRows>[number];

    it('says a Yes over a DROP with no note needs a note, never "Checked by"', () => {
      const row = rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: false, machine: { verdict: 'drop', reasons: ['dead'], checkedAt: ago(3 * HOUR) } });
      expect(answerWords(row)).toBe('Treasurer answered yes, but that does not count yet: the link checker found it broken, so it needs a Yes with a note saying why it is right.');
      expect(answerWords(row)).not.toContain('Checked by');
      // The same yes, once the gate accepts it (it came with a note after the DROP).
      expect(answerWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: true, machine: { verdict: 'drop', reasons: ['dead'], checkedAt: ago(3 * HOUR) } }))).toBe(
        'Checked by Treasurer: it shows the right page.',
      );
    });

    // Fix round 2 (R1-PANEL-DROP-LIFTED): once a yes with a note has lifted a DROP, the row says so and asks for nothing.
    it('says a lifted DROP is done, and asks for a note only while the DROP still holds', () => {
      const drop = { verdict: 'drop' as const, reasons: ['dead'], checkedAt: ago(2 * HOUR) };
      const lifted = rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: true, machine: drop });
      expect(machineWords(lifted, now)).toBe("The link checker found it broken 2 hours ago (dead); a person's yes with a note lets it through.");
      expect(`${answerWords(lifted)} ${machineWords(lifted, now)}`).not.toMatch(/Answer Yes|needs a|only with a note/);
      // Not lifted yet: no answer, and a yes with no note.
      const asks = 'The link checker found it broken 2 hours ago (dead). Answer Yes only with a note saying why it is right.';
      expect(machineWords(rowOf({ accepted: false, machine: drop }), now)).toBe(asks);
      expect(machineWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: false, machine: drop }), now)).toBe(asks);
      // With no reason given, the sentence still reads.
      expect(machineWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: true, machine: { ...drop, reasons: [] } }), now)).toBe(
        "The link checker found it broken 2 hours ago; a person's yes with a note lets it through.",
      );
    });

    it('says a yes the gate does not accept for any other reason does not count yet, with no reason it cannot know', () => {
      expect(answerWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: false }))).toBe('Treasurer answered yes, but that does not count yet.');
      expect(answerWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } }))).toBe(
        'Treasurer answered yes, but that does not count yet.',
      );
    });

    it('does not say "Not checked yet" on a link the link checker\'s OK let through', () => {
      const row = rowOf({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } });
      expect(answerWords(row)).toBe('No person has answered: the link checker found it working, and that counts.');
      expect(answerWords(rowOf({ accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } }))).toBe('Not checked yet.');
      expect(answerWords(rowOf({ accepted: false, machine: { verdict: 'confirm', reasons: [], checkedAt: ago(HOUR) } }))).toBe('Not checked yet.');
      expect(answerWords(rowOf({}))).toBe('Not checked yet.');
    });

    it("takes staleness from the gate, not from this server's clock", () => {
      // Half an hour short of 7 days by this clock, but the API (its database clock) no longer accepts it.
      expect(machineWords(rowOf({ accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago((7 * 24 - 0.5) * HOUR) } }), now)).toBe(
        'The link checker found it working 6 days ago. That no longer counts (an OK counts for 7 days): it checks the link again, or a person answers.',
      );
      // Past 7 days by this clock, but the API still accepts it: no "no longer counts".
      expect(machineWords(rowOf({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago((7 * 24 + 0.5) * HOUR) } }), now)).toBe('The link checker found it working 7 days ago.');
      // Exactly 7 days by this clock, either way the gate went.
      expect(machineWords(rowOf({ accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(7 * 24 * HOUR) } }), now)).toBe('The link checker found it working 7 days ago.');
    });

    it("says an OK on a sign-in link does not count, and leaves the OK alone once a person has answered", () => {
      expect(machineWords(rowOf({ loginWalled: true, accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } }), now)).toBe(
        'The link checker found it working 1 hour ago. That does not count for a link that needs a sign-in: a person checks it.',
      );
      expect(machineWords(rowOf({ answeredByLabel: 'Webmaster', reviewerAnswer: 'no', accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago(9 * 24 * HOUR) } }), now)).toBe(
        'The link checker found it working 9 days ago.',
      );
      expect(machineWords(rowOf({ answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(9 * 24 * HOUR) } }), now)).toBe(
        'The link checker found it working 9 days ago.',
      );
    });

    // Fix round 2 (R1-N1): the checker never requests a no-fetch host, so an OK on one (only ever written past
    // the service) did not age out: it never counted.
    it('says the link checker does not check a site it never fetches, never that its OK aged out', () => {
      const ok = { verdict: 'ok' as const, reasons: [], checkedAt: ago(HOUR) };
      const waiting = machineWords(rowOf({ url: 'https://us.mensa.org/x', neverFetched: true, accepted: false, machine: ok }), now);
      expect(waiting).toBe('The link checker does not check this site: a person opens it and answers.');
      expect(waiting).not.toMatch(/no longer counts|7 days|found it working/);
      // However old the OK is.
      expect(machineWords(rowOf({ neverFetched: true, accepted: false, machine: { ...ok, checkedAt: ago(30 * 24 * HOUR) } }), now)).toBe(waiting);
      // Once a person has answered, it asks for nothing, and still claims no check that never happened.
      expect(machineWords(rowOf({ neverFetched: true, answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: true, machine: ok }), now)).toBe('The link checker does not check this site.');
      expect(machineWords(rowOf({ neverFetched: true, answeredByLabel: 'Treasurer', reviewerAnswer: 'no', accepted: false, machine: ok }), now)).toBe('The link checker does not check this site.');
      // Its usual verdict there, CONFIRM, and a DROP read as on any site.
      expect(machineWords(rowOf({ neverFetched: true, accepted: false, machine: { verdict: 'confirm', reasons: ['no-fetch'], checkedAt: ago(HOUR) } }), now)).toBe(
        'The link checker could not tell 1 hour ago (no-fetch): a person checks it.',
      );
      // An address nobody can read is both (the API fails closed): the gate holds it as a sign-in link, and so do the words.
      expect(machineWords(rowOf({ loginWalled: true, neverFetched: true, accepted: false, machine: ok }), now)).toBe(
        'The link checker found it working 1 hour ago. That does not count for a link that needs a sign-in: a person checks it.',
      );
    });

    it('the summary counts what the gate accepts, in the same three rows', () => {
      const links = [
        link({ url: 'https://drop.example.org/', answeredByLabel: 'Treasurer', reviewerAnswer: 'yes', accepted: false, machine: { verdict: 'drop', reasons: ['dead'], checkedAt: ago(3 * HOUR) } }),
        link({ url: 'https://skew.example.org/', accepted: false, machine: { verdict: 'ok', reasons: [], checkedAt: ago((7 * 24 - 0.5) * HOUR) } }),
        link({ url: 'https://ok.example.org/', accepted: true, machine: { verdict: 'ok', reasons: [], checkedAt: ago(HOUR) } }),
      ];
      expect(linksSummary(links)).toBe('1 of 3 links checked.');
      const said = linkRows(links).map((row) => `${answerWords(row)} ${machineWords(row, now)}`);
      expect(said.filter((words) => /Checked by|found it working, and that counts/.test(words))).toHaveLength(1);
      expect(said.filter((words) => /does not count yet|Not checked yet|no longer counts/.test(words))).toHaveLength(2);
    });
  });

  it('keys each row by its address and where it is, so two rows of one address are kept apart (N4)', () => {
    const text = link({ url: 'https://club.example/a', where: 'in the text' });
    const event = link({ url: 'https://club.example/a', where: 'in the event "Picnic"' });
    expect(rowKey(text)).toMatch(/^[0-9a-f]{12}$/);
    expect(rowKey(text)).not.toBe(rowKey(event));
    expect(rowKey(text)).toBe(rowKey(link({ ...text, label: 'other words' })));
    expect(linkRows([text, event]).map((r) => r.key)).toEqual([rowKey(text), rowKey(event)]);
  });

  it('opens a web link in a new tab, and writes an email to a mail link\'s address in this tab (S5)', () => {
    const rows = linkRows([
      link({ url: 'https://club.example/a' }),
      link({ url: 'http://club.example/b' }),
      link({ url: 'mailto:events@example.org?subject=Picnic' }),
      link({ url: 'mailto:%E0%A4%A' }),
      link({ url: 'tel:+18505550100' }),
    ]);
    expect(rows.map((r) => r.open)).toEqual([
      { newTab: true, words: 'Open the link (opens a new tab)' },
      { newTab: true, words: 'Open the link (opens a new tab)' },
      { newTab: false, words: 'Write an email to events@example.org' },
      { newTab: false, words: 'Write an email to %E0%A4%A' },
      { newTab: false, words: 'Open the link' },
    ]);
  });

  it('reads the answers given by row, with their notes: no address is posted, only the row\'s place and key (S1)', () => {
    const fields = {
      'row-0': 'k0',
      'answer-0': 'yes',
      'note-0': '  Fine.  ',
      'row-1': 'k1',
      'answer-1': 'no',
      'note-1': '',
      'row-2': 'k2',
      'note-2': 'Not opened yet',
      'row-3': 'k3',
      'answer-3': 'maybe',
    };
    expect(parseAnswers(form(fields))).toEqual({
      ok: true,
      value: {
        answers: [
          { index: 0, key: 'k0', yes: true, note: 'Fine.' },
          { index: 1, key: 'k1', yes: false, note: '' },
        ],
      },
    });
  });

  it('asks for one answer at least, and keeps a note under the cap', () => {
    expect(parseAnswers(form({ 'row-0': 'k0', 'note-0': 'typed' }))).toEqual({
      ok: false,
      errors: { answers: 'Choose Yes or No for at least one link.' },
      values: { answers: {}, notes: { k0: 'typed' }, places: { k0: 1 } },
    });
    const long = parseAnswers(form({ 'row-0': 'k0', 'answer-0': 'no', 'note-0': 'x'.repeat(2001) }));
    expect(long).toMatchObject({ ok: false, errors: { 'note-0': 'This note is too long: at most 2,000 characters.' }, values: { answers: { k0: 'no' } } });
    // At most 500 rows are read, as the API takes at most 500 answers.
    const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [[`row-${i}`, `k${i}`], [`answer-${i}`, 'yes']]).flat());
    const read = parseAnswers(form(many));
    expect(read.ok && read.value.answers).toHaveLength(500);
  });

  it('links each problem in the list at the top to its field, only when the page shows that field (N2)', () => {
    const errors = { acting: 'Choose.', answers: 'Choose Yes or No for at least one link.', reason: 'Write why.', 'note-3': 'Too long.' };
    expect(errorList(errors, new Set(['acting', 'links', 'note-3']))).toEqual([
      { href: '#acting', text: 'Choose.' },
      { href: '#links', text: 'Choose Yes or No for at least one link.' },
      { text: 'Write why.' },
      { href: '#note-3', text: 'Too long.' },
    ]);
    expect(errorList({}, new Set())).toEqual([]);
  });

  it('finds the frozen edition in the API\'s refusal', () => {
    expect(frozenEditionOf('October–November 2026 is already frozen for print: send it back to pick an open edition')).toBe('October–November 2026');
    expect(frozenEditionOf('only a ready version can be approved')).toBeUndefined();
  });
});

describe('what the history tells the review page', () => {
  const step = (over: Partial<HistoryStep>): HistoryStep => ({ action: 'save', actorSubject: 's', actorLabel: 'President', actingOfficeId: '', versionNumber: 1, fromState: '', toState: '', note: '', ...over });

  it('says when the Admin entered the version for the office', () => {
    expect(enteredForOffice([step({ action: 'create', actorLabel: 'Admin' }), step({ action: 'ready', actorLabel: 'Admin' })], 1)).toBe(true);
    expect(enteredForOffice([step({ action: 'save', actorLabel: 'Admin', versionNumber: 1 }), step({ action: 'save', actorLabel: 'President', versionNumber: 2 })], 2)).toBe(false);
    expect(enteredForOffice([step({ action: 'send_back', actorLabel: 'Admin' })], 1)).toBe(false);
    // A create step tells no version: it started version 1.
    expect(enteredForOffice([step({ action: 'create', actorLabel: 'Admin', versionNumber: 0 })], 1)).toBe(true);
    expect(enteredForOffice([step({ action: 'create', actorLabel: 'Admin', versionNumber: 0 })], 2)).toBe(false);
  });

  it('says when and by whom an item was last taken down', () => {
    const when = new Date('2026-11-12T15:00:00Z');
    expect(takenDown([step({ action: 'withdraw', actorLabel: 'President', at: new Date('2026-11-01T15:00:00Z') }), step({ action: 'withdraw', actorLabel: 'Webmaster', at: when })])).toEqual({ by: 'Webmaster', on: 'November 12, 2026' });
    expect(takenDown([step({ action: 'withdraw', actorLabel: '' })])).toEqual({ by: 'someone' });
    expect(takenDown([step({})])).toBeUndefined();
  });

  // E7B-N5: the banner is the piece's real state (read from the API), never the address alone.
  it('puts a finished step in words only when the piece read from the API shows it', () => {
    const done = (step: string, it: EditorItem | undefined, links: PieceLink[] = []) => doneText(new URLSearchParams(`done=${step}`), it, links, ['Webmaster']);
    const waiting = item();
    const cleared = item({}, { status: 'cleared' });
    /** With no working version: what is live is all there is. */
    const settled = (over: Partial<EditorItem>): EditorItem => ({ id: ID, slug: 's', kind: 'announcement', officeId: ROSTER[0]!.id, state: 'published', ...over });
    const published = settled({ live: version({ status: 'approved' }) });
    const changeCleared = item({ state: 'published', live: version({ status: 'approved' }) }, { status: 'cleared', number: 2 });
    const changeWaiting = item({ state: 'published', live: version({ status: 'approved' }) }, { status: 'ready', number: 2 });
    const down = settled({ state: 'withdrawn' });

    expect(done('approved', cleared)).toBe(`Approved. ${APPROVE_NOTE}`);
    expect(done('approved', changeCleared)).toBe(`Approved. ${APPROVE_NOTE}`);
    expect(done('published', published)).toBe('Published. It is on the website now.');
    expect(done('taken-down', down)).toBe('Taken down. It is no longer on the website.');
    expect(done('answers', waiting, [link({ reviewerAnswer: 'none' }), link({ reviewerAnswer: 'no', answeredByLabel: 'Webmaster' })])).toBe('Your answers are saved.');
    expect(done('answers', cleared, [link({ reviewerAnswer: 'yes', answeredByLabel: 'Webmaster' })])).toBe('Your answers are saved.');

    // A crafted address: the step named did not happen to this piece.
    for (const it of [waiting, cleared, changeCleared, changeWaiting, down, undefined]) expect(done('published', it), it?.state).toBeUndefined();
    for (const it of [waiting, published, changeWaiting, down, undefined]) expect(done('approved', it), it?.state).toBeUndefined();
    for (const it of [waiting, cleared, published, changeCleared, undefined]) expect(done('taken-down', it), it?.state).toBeUndefined();
    expect(done('answers', waiting)).toBeUndefined();
    expect(done('answers', waiting, [link({ reviewerAnswer: 'none' })])).toBeUndefined();
    expect(done('answers', undefined, [link({ reviewerAnswer: 'yes' })])).toBeUndefined();
    // Sent back is the queue's, and a word that is no step is nothing.
    for (const step of ['sent-back', 'other', 'constructor', '']) expect(done(step, cleared, [link({ reviewerAnswer: 'yes' })]), step).toBeUndefined();
    expect(doneText(new URLSearchParams(''), published, [], ['Webmaster'])).toBeUndefined();
  });

  // Fix round 1 (S2): "Your answers" only when this viewer's answer (by role, as the API names who answered) is on the piece.
  it('says "Your answers are saved." only when an answer on the piece is this viewer\'s', () => {
    const answers = (links: PieceLink[], mine: readonly string[]) => doneText(new URLSearchParams('done=answers'), item(), links, mine);
    const byTreasurer = link({ reviewerAnswer: 'yes', answeredByLabel: 'Treasurer' });
    const byWebmaster = link({ url: 'https://club.example/b', reviewerAnswer: 'no', answeredByLabel: 'Webmaster' });
    // Two reviewers: the Treasurer answered; the Webmaster did not.
    expect(answers([byTreasurer], ['Treasurer'])).toBe('Your answers are saved.');
    expect(answers([byTreasurer], ['Webmaster'])).toBeUndefined();
    expect(answers([byTreasurer, byWebmaster], ['Webmaster'])).toBe('Your answers are saved.');
    // A label with no answer is no answer; a viewer whose role is unknown has none.
    expect(answers([link({ reviewerAnswer: 'none', answeredByLabel: 'Webmaster' })], ['Webmaster'])).toBeUndefined();
    expect(answers([byTreasurer], [])).toBeUndefined();
    expect(answers([link({ reviewerAnswer: 'yes', answeredByLabel: '' })], [''])).toBeUndefined();
  });

  it('names the roles an answer by this viewer is given under, as the API words them', () => {
    const [president, treasurer] = [ROSTER[0]!, ROSTER[1]!];
    expect(answerLabels({ kind: 'one', office: president })).toEqual([president.title]);
    expect(answerLabels({ kind: 'pick', offices: [president, treasurer] })).toEqual([president.title, treasurer.title]);
    expect(answerLabels({ kind: 'none', label: 'Webmaster' })).toEqual(['Webmaster']);
    expect(answerLabels({ kind: 'unknown' })).toEqual([]);
  });

  // Fix round 1 (B1): the queue says "sent back" only when the piece named in the address reads as sent back.
  it('says "sent back" on the queue only when the piece named reads as sent back; "your note" only to the role that sent it', async () => {
    const MINE = 'Sent back to the writer with your note.';
    const NEUTRAL = 'This piece was sent back to the writer.';
    const back = item({ state: 'draft' }, { status: 'draft', sendBackNote: 'Shorter.' });
    const history = [step({ action: 'send_back', actorLabel: 'Webmaster', versionNumber: 1 }), step({ action: 'mark_ready', actorLabel: 'President' }), step({ action: 'send_back', actorLabel: 'Treasurer', versionNumber: 2 })];
    type Read = (id: string) => Promise<{ item: EditorItem; history: HistoryStep[] }>;
    const q = (query: string, read: Read | undefined, mine: readonly string[] = ['Treasurer']) => queueDoneText(new URLSearchParams(query), read, mine);
    const reads = vi.fn(async (id: string) => ({ item: id === ID ? back : item(), history }));
    expect(statusOf(back).key).toBe('sent_back');
    // The role that sent it back (the latest send-back step) is told "your note"; anyone else, the neutral line.
    expect(await q(`done=sent-back&id=${ID}`, reads)).toBe(MINE);
    expect(reads).toHaveBeenCalledWith(ID);
    expect(await q(`done=sent-back&id=${ID}`, reads, ['Webmaster'])).toBe(NEUTRAL);
    expect(await q(`done=sent-back&id=${ID}`, reads, ['Officer'])).toBe(NEUTRAL);
    expect(await q(`done=sent-back&id=${ID}`, reads, [])).toBe(NEUTRAL);
    expect(await q(`done=sent-back&id=${ID}`, async () => ({ item: back, history: [] }))).toBe(NEUTRAL);
    expect(await q(`done=sent-back&id=${ID}`, async () => ({ item: back, history: [step({ action: 'send_back', actorLabel: '' })] }), [''])).toBe(NEUTRAL);
    // A crafted address: no id, a malformed one, a piece that was not sent back, one that cannot be read.
    reads.mockClear();
    for (const query of ['done=sent-back', 'done=sent-back&id=', 'done=sent-back&id=abc', `done=sent-back&id=${ID.toUpperCase()}x`, `done=published&id=${ID}`, `done=other&id=${ID}`, `id=${ID}`, '']) expect(await q(query, reads), query).toBeUndefined();
    expect(reads).not.toHaveBeenCalled();
    const other = 'c0e20000-0000-4000-8000-000000000002';
    expect(await q(`done=sent-back&id=${other}`, reads)).toBeUndefined();
    for (const error of [new ApiNotFound('GetWorkingItem'), new NotAllowed('GetWorkingItem'), new SignInAgain('GetWorkingItem'), new Error('down')]) {
      expect(await q(`done=sent-back&id=${ID}`, () => Promise.reject(error)), error.name).toBeUndefined();
    }
    // No API or no sign-in: nothing is read, so nothing is said.
    expect(await q(`done=sent-back&id=${ID}`, undefined)).toBeUndefined();
  });

  it('names each screen by its address', () => {
    expect(REVIEW_LINKS.review(ID)).toBe(`/officer-area/approvals/${ID}`);
    expect(REVIEW_LINKS.publish(ID)).toBe(`/officer-area/approvals/${ID}/publish`);
    expect(REVIEW_LINKS.takeDown(ID)).toBe(`/officer-area/approvals/${ID}/take-down`);
  });
});

describe('loadFailure: what a page does when it cannot read the piece', () => {
  it('shows the plain not-found page for a missing piece and for one not yours (the API says either), else asks to sign in or says unavailable', () => {
    expect(loadFailure(new ApiNotFound('GetWorkingItem'))).toBe('not-found');
    expect(loadFailure(new NotAllowed('GetItemLinks', 'not permitted'))).toBe('not-found');
    expect(loadFailure(new SignInAgain('GetWorkingItem'))).toBe('sign-in');
    expect(loadFailure(new ApiUnavailable('GetWorkingItem'))).toBe('unavailable');
    expect(loadFailure(new Error('a bug'))).toBe('unavailable');
  });
});

describe('reviewOffers: what S7 offers for a version', () => {
  const none = { partial: false, answer: false, approve: false, breakGlass: false, publish: false, sendBack: false };
  it('offers answers, Approve and Send back on a waiting version; Publish on an approved one to whom may publish it', () => {
    expect(reviewOffers(version(), false)).toEqual({ ...none, answer: true, approve: true, sendBack: true });
    expect(reviewOffers(version({ callerEdited: true, callerMayApprove: false }), false)).toEqual({ ...none, sendBack: true });
    expect(reviewOffers(version({ callerEdited: true, callerMayApprove: false }), true)).toEqual({ ...none, breakGlass: true, sendBack: true });
    expect(reviewOffers(version({ status: 'cleared', callerMayPublish: true }), false)).toEqual({ ...none, publish: true, sendBack: true });
    expect(reviewOffers(version({ status: 'cleared' }), false)).toEqual({ ...none, sendBack: true });
    expect(reviewOffers(version({ status: 'draft', contentHash: new Uint8Array(0) }), true)).toEqual(none);
    expect(reviewOffers(undefined, true)).toEqual(none);
  });

  it('says what the links panel is for: never "no links" to a reviewer who sees only part of the piece (round 3)', () => {
    const open = reviewOffers(version(), false);
    const mine = reviewOffers(version({ callerEdited: true, callerMayApprove: false }), false);
    const partial = reviewOffers(version({ contentHash: new Uint8Array(0), markupWithheld: true }), false);
    const OFFICER = 'An officer who can see all of this piece checks its links.';
    expect(linksPanel([link()], open, true)).toEqual({ summary: '0 of 1 link checked.', lead: 'Open each link, then say whether it shows the right page. Each answer is saved when you press Save my answers.' });
    expect(linksPanel([], open, true)).toEqual({ summary: 'This piece has no links.' });
    expect(linksPanel([link()], mine, true)).toEqual({ summary: '0 of 1 link checked.', lead: 'You changed this version, so someone else must check its links.' });
    expect(linksPanel([link()], reviewOffers(version({ status: 'cleared' }), false), false)).toEqual({ summary: '0 of 1 link checked.', lead: 'The answers given before it was approved.' });
    // The hidden part may hold links: no count and no "no links", whether the list the reviewer sees is empty or not.
    expect(linksPanel([], partial, true)).toEqual({ summary: OFFICER });
    expect(linksPanel([link()], partial, true)).toEqual({ summary: OFFICER });
  });

  it('with parts withheld from the caller (no hash, or the markup withheld), offers only Send back (P24)', () => {
    const partial = { ...none, partial: true, sendBack: true };
    expect(reviewOffers(version({ contentHash: new Uint8Array(0), markupWithheld: true }), true)).toEqual(partial);
    expect(reviewOffers(version({ contentHash: new Uint8Array(0) }), false)).toEqual(partial);
    expect(reviewOffers(version({ markupWithheld: true }), false)).toEqual(partial);
    expect(reviewOffers(version({ markupWithheld: true, callerEdited: true, callerMayApprove: false }), true)).toEqual(partial);
    expect(reviewOffers(version({ status: 'cleared', callerMayPublish: true, contentHash: new Uint8Array(0), markupWithheld: true }), true)).toEqual(partial);
  });
});

describe('runReview: the review page\'s posts', () => {
  const one = actingChoice(['nwfl-officers', 'nwfl-office-treasurer'], ROSTER);
  const pick = actingChoice(['nwfl-office-treasurer', 'nwfl-office-member-at-large'], ROSTER);
  const A = link({ url: 'https://club.example/a' });
  const B = link({ url: 'https://club.example/b', label: 'the map' });
  const LIST = { linksSha256: LINKS_HASH, links: [A, B] };
  const lists = () => vi.fn().mockResolvedValue(LIST);
  const answers = { step: 'links', links_hash: hashHex(LINKS_HASH), 'row-0': rowKey(A), 'answer-0': 'yes', 'note-0': 'ok', 'row-1': rowKey(B), 'note-1': 'later' };
  const CHANGED = 'The links of this piece changed since you opened the page, so nothing was saved. Here is the list again: your notes are kept; choose your answers again.';

  it('saves the answers for the office acted for, each row mapped to its address from the list read again, and goes back to the page', async () => {
    const getItemLinks = lists();
    const confirmLinks = vi.fn().mockResolvedValue({ links: [], notInPiece: [] });
    const out = await runReview(fakeApi({ getItemLinks, confirmLinks }), reader, ID, form(answers), one);
    expect(getItemLinks).toHaveBeenCalledWith(reader, ID);
    expect(confirmLinks).toHaveBeenCalledWith(reader, { itemId: ID, linksSha256: LINKS_HASH, answers: [{ url: 'https://club.example/a', yes: true, note: 'ok' }], actingAsOfficeId: ROSTER[1]!.id });
    expect(out).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=answers#links` });
  });

  it('maps rows only on the same list: another hash, a row key that differs, or a row past the end is the list again, notes kept (S1)', async () => {
    const confirmLinks = vi.fn();
    const other = vi.fn().mockResolvedValue({ ...LIST, linksSha256: new Uint8Array(32).fill(1) });
    const relisted = { status: 409, relisted: true, notice: CHANGED, kept: { answers: {}, notes: { [rowKey(A)]: 'ok', [rowKey(B)]: 'later' } } };
    expect(await runReview(fakeApi({ getItemLinks: other, confirmLinks }), reader, ID, form(answers), one)).toMatchObject(relisted);
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks }), reader, ID, form({ ...answers, 'row-0': rowKey(B) }), one)).toMatchObject({ status: 409, relisted: true });
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks }), reader, ID, form({ step: 'links', links_hash: hashHex(LINKS_HASH), 'row-0': rowKey(A), 'row-1': rowKey(B), 'row-2': 'k2', 'answer-2': 'yes' }), one)).toMatchObject({ status: 409, relisted: true });
    expect(confirmLinks).not.toHaveBeenCalled();
    // The API's own refusal of the hash says the same.
    const out = await runReview(fakeApi({ getItemLinks: lists(), confirmLinks: vi.fn().mockRejectedValue(new LinksChanged('ConfirmLinks')) }), reader, ID, form(answers), one);
    expect(out).toMatchObject(relisted);
    expect('kept' in out ? out.kept?.answers : undefined).toEqual({});
  });

  it('says which answers the API did not keep (not in the piece), and never that all were saved (S2)', async () => {
    const both = { ...answers, 'answer-1': 'no' };
    const kept = (notInPiece: string[]) => vi.fn().mockResolvedValue({ links: [], notInPiece });
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks: kept(['https://club.example/a']) }), reader, ID, form(both), one)).toMatchObject({
      status: 409,
      saved: true,
      notice: '1 answer was not saved: that link is no longer in this piece. The list below is the current one. Your other answer is saved.',
      kept: { answers: {} },
    });
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks: kept(['https://club.example/a', 'https://club.example/b']) }), reader, ID, form(both), one)).toMatchObject({
      notice: '2 answers were not saved: those links are no longer in this piece. The list below is the current one.',
    });
    // Two rows of one address (the text's and an event's) are one answer to the API.
    const C = link({ url: 'https://club.example/c' });
    const C2 = link({ url: 'https://club.example/c', where: 'in the event "Picnic"' });
    const four = vi.fn().mockResolvedValue({ linksSha256: LINKS_HASH, links: [A, B, C, C2] });
    const rows = { step: 'links', links_hash: hashHex(LINKS_HASH), 'row-0': rowKey(A), 'answer-0': 'yes', 'row-1': rowKey(B), 'answer-1': 'yes', 'row-2': rowKey(C), 'answer-2': 'yes', 'row-3': rowKey(C2), 'answer-3': 'yes' };
    expect(await runReview(fakeApi({ getItemLinks: four, confirmLinks: kept(['https://club.example/b']) }), reader, ID, form(rows), one)).toMatchObject({
      notice: '1 answer was not saved: that link is no longer in this piece. The list below is the current one. Your other answers are saved.',
    });
    // Approve pressed with them: nothing is approved.
    const approve = vi.fn();
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks: kept(['https://club.example/a']), approve }), reader, ID, form({ ...both, step: 'approve', hash: hashHex(HASH) }), one)).toMatchObject({
      notice: '1 answer was not saved: that link is no longer in this piece. The list below is the current one. Your other answer is saved. It was not approved.',
    });
    expect(approve).not.toHaveBeenCalled();
  });

  it('refuses a stale page, a missing answer, or no office chosen, before asking the API', async () => {
    const confirmLinks = vi.fn();
    const getItemLinks = vi.fn();
    expect(await runReview(fakeApi({ getItemLinks, confirmLinks }), reader, ID, form({ ...answers, links_hash: 'zz' }), one)).toMatchObject({ status: 409, notice: 'This page is out of date. Open the item again.' });
    expect(await runReview(fakeApi({ getItemLinks, confirmLinks }), reader, ID, form({ step: 'links', links_hash: hashHex(LINKS_HASH), 'row-0': rowKey(A) }), one)).toMatchObject({
      status: 400,
      errors: { answers: 'Choose Yes or No for at least one link.' },
    });
    expect(await runReview(fakeApi({ getItemLinks, confirmLinks }), reader, ID, form(answers), pick)).toMatchObject({ status: 400, errors: { acting: 'Choose which of your offices you act for.' }, kept: { answers: { [rowKey(A)]: 'yes' } } });
    expect(await runReview(fakeApi({ getItemLinks, confirmLinks }), reader, ID, form({ step: 'nonsense' }), one)).toMatchObject({ status: 400, notice: 'This page is out of date. Open the item again.' });
    expect(confirmLinks).not.toHaveBeenCalled();
    expect(getItemLinks).not.toHaveBeenCalled();
  });

  it('sends nothing for an office holder whose offices could not be read (N1)', async () => {
    const unknown = actingChoice(['nwfl-officers', 'nwfl-office-treasurer'], undefined);
    const api = fakeApi({ getItemLinks: vi.fn(), confirmLinks: vi.fn(), approve: vi.fn(), sendBack: vi.fn() });
    const reload = { acting: 'We could not load your offices, so nothing was sent. Reload the page, then try again.' };
    expect(await runReview(api, reader, ID, form(answers), unknown)).toMatchObject({ status: 400, errors: reload });
    expect(await runReview(api, reader, ID, form({ step: 'approve', hash: hashHex(HASH) }), unknown)).toMatchObject({ status: 400, errors: reload });
    expect(await runReview(api, reader, ID, form({ step: 'send-back', note: 'Fix it' }), unknown)).toMatchObject({ status: 400, errors: reload });
    for (const rpc of [api.getItemLinks, api.confirmLinks, api.approve, api.sendBack]) expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses answers, Approve and break-glass from a view with part of the piece hidden, read again, before the API; Send back stays (round 4)', async () => {
    const getWorkingItem = vi.fn().mockResolvedValue(item({}, { contentHash: new Uint8Array(0), markupWithheld: true }));
    const api = fakeApi({ getWorkingItem, getItemLinks: lists(), confirmLinks: vi.fn(), approve: vi.fn(), sendBack: vi.fn().mockResolvedValue(item()) });
    const REFUSED = 'Nothing was changed: parts of this piece are hidden from you, so an officer who can see all of it must check its links and approve it.';
    for (const fields of [answers, { ...answers, step: 'approve', hash: hashHex(HASH) }, { step: 'break-glass', hash: hashHex(HASH), reason: 'Forged' }]) {
      expect(await runReview(api, reader, ID, form(fields), one)).toMatchObject({ status: 409, notice: REFUSED, kept: { note: '' } });
    }
    expect(getWorkingItem).toHaveBeenCalledWith(reader, ID);
    for (const rpc of [api.getItemLinks, api.confirmLinks, api.approve]) expect(rpc).not.toHaveBeenCalled();
    getWorkingItem.mockClear();
    expect(await runReview(api, reader, ID, form({ step: 'send-back', note: 'Fix it' }), one)).toEqual({ redirect: `${REVIEW_LINKS.queue}?done=sent-back&id=${ID}` });
    expect(getWorkingItem).not.toHaveBeenCalled();
    // A view seen whole goes on to the API as before.
    expect(await runReview(fakeApi({ approve: vi.fn().mockResolvedValue(item()) }), reader, ID, form({ step: 'approve', hash: hashHex(HASH) }), one)).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=approved` });
  });

  it('fails closed: when the piece cannot be read again, nothing is sent and the typed text is kept (last E4 commit)', async () => {
    const CHECK = "We couldn't check this piece just now, so nothing was changed. Reload and try again.";
    for (const error of [new ApiUnavailable('GetWorkingItem'), new Error('a bug'), new NotAllowed('GetWorkingItem', 'not permitted')]) {
      const api = fakeApi({ getWorkingItem: vi.fn().mockRejectedValue(error), getItemLinks: vi.fn(), confirmLinks: vi.fn(), approve: vi.fn() });
      for (const fields of [answers, { ...answers, step: 'approve', hash: hashHex(HASH), note: 'Kept for the writer' }, { step: 'break-glass', hash: hashHex(HASH), reason: 'Away' }]) {
        expect(await runReview(api, reader, ID, form(fields), one)).toMatchObject({ status: 503, notice: CHECK, kept: { reason: fields.step === 'break-glass' ? 'Away' : '' } });
      }
      expect(await runReview(api, reader, ID, form({ ...answers, step: 'approve', hash: hashHex(HASH), note: 'Kept for the writer' }), one)).toMatchObject({ kept: { note: 'Kept for the writer', notes: { [rowKey(A)]: 'ok' }, answers: { [rowKey(A)]: 'yes' } } });
      for (const rpc of [api.getItemLinks, api.confirmLinks, api.approve]) expect(rpc).not.toHaveBeenCalled();
    }
    // A sign-in that ran out, or a piece gone, says so instead, still sending nothing.
    expect(await runReview(fakeApi({ getWorkingItem: vi.fn().mockRejectedValue(new SignInAgain('GetWorkingItem')) }), reader, ID, form(answers), one)).toMatchObject({ status: 401, signIn: true });
    expect(await runReview(fakeApi({ getWorkingItem: vi.fn().mockRejectedValue(new ApiNotFound('GetWorkingItem')) }), reader, ID, form(answers), one)).toMatchObject({ status: 404, gone: true });
  });

  it('approves by the hash seen, for the office chosen; break-glass with its reason', async () => {
    const approve = vi.fn().mockResolvedValue(item());
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), acting: ROSTER[2]!.id }), pick)).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=approved` });
    expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, actingAsOfficeId: ROSTER[2]!.id });
    await runReview(fakeApi({ approve }), reader, ID, form({ step: 'break-glass', hash: hashHex(HASH), reason: ' Away ' }), one);
    expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, breakGlass: { reason: 'Away' }, actingAsOfficeId: ROSTER[1]!.id });
    await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), break_glass: 'yes', reason: 'Not by this button' }), one);
    expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, actingAsOfficeId: ROSTER[1]!.id });
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'break-glass', hash: hashHex(HASH), reason: '' }), one)).toMatchObject({
      status: 400,
      errors: { reason: 'Write why you are approving your own change.' },
    });
  });

  it('sends the issue picked on the Approve page (PR2a), keeps the chosen one when none is picked, and refuses one not in the list', async () => {
    const E1 = 'e0000000-0000-4000-8000-0000000000e1';
    const E2 = 'e0000000-0000-4000-8000-0000000000e2';
    const open = [E1, E2].map((id) => ({ id, slug: '2027-02', title: 'Issue', volume: 31, issueNumber: 1, status: 'collecting' as const }));
    const approve = vi.fn().mockResolvedValue(item());
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), edition: E2 }), one, open)).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=approved` });
    expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, actingAsOfficeId: ROSTER[1]!.id, editionId: E2 });
    // "Not in an issue" or no picker at all: the edition chosen when it was sent is kept (no editionId).
    for (const fields of [{ edition: 'none' }, {}]) {
      await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), ...fields }), one, open);
      expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, actingAsOfficeId: ROSTER[1]!.id });
    }
    approve.mockClear();
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), edition: 'e0000000-0000-4000-8000-0000000000ff' }), one, open)).toMatchObject({
      status: 400,
      errors: { edition: 'Choose an issue from the list.' },
    });
    expect(approve).not.toHaveBeenCalled();
  });

  it('says why answers or a note were not saved, and refuses a stale page or a problem in the form before asking the API', async () => {
    const editor = new NotAllowed('ConfirmLinks', 'you edited this version; a second officer must check its links');
    expect(await runReview(fakeApi({ getItemLinks: lists(), confirmLinks: vi.fn().mockRejectedValue(editor) }), reader, ID, form(answers), one)).toMatchObject({
      status: 403,
      notice: 'Your answers were not saved: you edited this version; a second officer must check its links.',
    });
    // The list could not be read again: the same plain words.
    expect(await runReview(fakeApi({ getItemLinks: vi.fn().mockRejectedValue(new SignInAgain('GetItemLinks')) }), reader, ID, form(answers), one)).toMatchObject({ status: 401, signIn: true, kept: { notes: { [rowKey(A)]: 'ok' } } });
    const approve = vi.fn();
    // Approve with an answer chosen but no list hash; with no content hash; with a note too long; with no office chosen.
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ ...answers, step: 'approve', hash: hashHex(HASH), links_hash: '' }), one)).toMatchObject({ status: 409, notice: 'This page is out of date. Open the item again.' });
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: 'old' }), one)).toMatchObject({ status: 409, notice: 'This page is out of date. Open the item again.' });
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ ...answers, step: 'approve', hash: hashHex(HASH), 'note-0': 'x'.repeat(2001) }), one)).toMatchObject({
      status: 400,
      errors: { 'note-0': 'This note is too long: at most 2,000 characters.' },
    });
    expect(await runReview(fakeApi({ approve }), reader, ID, form({ step: 'approve', hash: hashHex(HASH) }), pick)).toMatchObject({ status: 400, errors: { acting: 'Choose which of your offices you act for.' } });
    expect(approve).not.toHaveBeenCalled();
    const sendBack = vi.fn().mockRejectedValue(new EditorRefused('SendBack', 'only a version waiting for approval, or approved and not yet published, can be sent back.'));
    expect(await runReview(fakeApi({ sendBack }), reader, ID, form({ step: 'send-back', note: 'Fix it' }), pick)).toMatchObject({ status: 400, errors: { acting: 'Choose which of your offices you act for.' } });
    expect(await runReview(fakeApi({ sendBack }), reader, ID, form({ step: 'send-back', note: 'Fix it' }), one)).toMatchObject({
      status: 409,
      notice: 'It was not sent back: only a version waiting for approval, or approved and not yet published, can be sent back.',
    });
  });

  it('approves by break-glass from its own button, and saves answers chosen in the same form first', async () => {
    const approve = vi.fn().mockResolvedValue(item());
    const getItemLinks = lists();
    const confirmLinks = vi.fn().mockResolvedValue({ links: [], notInPiece: [] });
    await runReview(fakeApi({ approve, getItemLinks, confirmLinks }), reader, ID, form({ step: 'break-glass', hash: hashHex(HASH), reason: 'The Webmaster is away' }), one);
    expect(approve).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, breakGlass: { reason: 'The Webmaster is away' }, actingAsOfficeId: ROSTER[1]!.id });
    expect(confirmLinks).not.toHaveBeenCalled();
    expect(getItemLinks).not.toHaveBeenCalled();
    // Approve pressed with a link answered in the form: the answer is saved, then it is approved.
    expect(await runReview(fakeApi({ approve, getItemLinks, confirmLinks }), reader, ID, form({ ...answers, step: 'approve', hash: hashHex(HASH) }), one)).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=approved` });
    expect(confirmLinks).toHaveBeenCalledWith(reader, { itemId: ID, linksSha256: LINKS_HASH, answers: [{ url: 'https://club.example/a', yes: true, note: 'ok' }], actingAsOfficeId: ROSTER[1]!.id });
    expect(confirmLinks.mock.invocationCallOrder[0]).toBeLessThan(approve.mock.invocationCallOrder.at(-1)!);
    // Saving them failed: nothing is approved.
    const stale = vi.fn().mockRejectedValue(new LinksChanged('ConfirmLinks'));
    const before = approve.mock.calls.length;
    expect(await runReview(fakeApi({ approve, getItemLinks, confirmLinks: stale }), reader, ID, form({ ...answers, step: 'approve', hash: hashHex(HASH) }), one)).toMatchObject({ status: 409 });
    expect(approve.mock.calls.length).toBe(before);
    // A note on a link with no answer is not an answer: Approve alone.
    await runReview(fakeApi({ approve, getItemLinks, confirmLinks }), reader, ID, form({ step: 'approve', hash: hashHex(HASH), 'row-0': rowKey(A), 'note-0': 'later' }), one);
    expect(confirmLinks).toHaveBeenCalledTimes(1);
  });

  it('says why Approve was refused, in plain words: a link answered no, the version changed, a frozen edition, a person not allowed', async () => {
    const refuse = (error: Error) => runReview(fakeApi({ approve: vi.fn().mockRejectedValue(error) }), reader, ID, form({ step: 'approve', hash: hashHex(HASH) }), one);
    expect(await refuse(new EditorRefused('Approve', '1 link needs a sign-in to check (such as Facebook)'))).toMatchObject({ status: 409, notice: 'It was not approved: 1 link needs a sign-in to check (such as Facebook).' });
    expect(await refuse(new VersionChanged('Approve'))).toMatchObject({ status: 409, notice: 'It was not approved: it changed since you opened it. Here it is again: read it, then approve.' });
    expect(await refuse(new EditorRefused('Approve', 'Fall 2026 is already frozen for print: pick an open edition, then approve'))).toMatchObject({ status: 409, frozen: 'Fall 2026' });
    expect(await refuse(new NotAllowed('Approve', 'you edited this version; a second officer must approve it'))).toMatchObject({ status: 403, notice: 'It was not approved: you edited this version; a second officer must approve it.' });
    expect(await refuse(new NotAllowed('Approve'))).toMatchObject({ status: 403, notice: 'It was not approved: you cannot do this. Ask the Webmaster or the Admin.' });
    expect(await refuse(new SignInAgain('Approve'))).toMatchObject({ status: 401, signIn: true, notice: SIGN_IN_AGAIN });
    expect(await refuse(new ApiNotFound('Approve'))).toMatchObject({ status: 404, gone: true });
    expect(await refuse(new ApiUnavailable('Approve'))).toMatchObject({ status: 503, unavailable: true });
  });

  it('sends back with a note, and goes to the queue', async () => {
    const sendBack = vi.fn().mockResolvedValue(item());
    expect(await runReview(fakeApi({ sendBack }), reader, ID, form({ step: 'send-back', note: ' Add the time. ' }), one)).toEqual({ redirect: `${REVIEW_LINKS.queue}?done=sent-back&id=${ID}` });
    expect(sendBack).toHaveBeenCalledWith(reader, { itemId: ID, note: 'Add the time.', actingAsOfficeId: ROSTER[1]!.id });
    expect(await runReview(fakeApi({ sendBack }), reader, ID, form({ step: 'send-back', note: ' ' }), one)).toMatchObject({ status: 400, errors: { note: 'Write a note for the author.' } });
  });

  it('asks to sign in again with no token, calling nothing, the typed text and choices kept by row', async () => {
    const out = await runReview(fakeApi({}), undefined, ID, form({ step: 'send-back', note: 'Keep me', 'row-0': 'k0', 'answer-0': 'no', 'note-0': 'and me', 'row-1': 'k1', reason: 'mine' }), one);
    expect(out).toEqual({ status: 401, signIn: true, notice: SIGN_IN_AGAIN, kept: { notes: { k0: 'and me' }, answers: { k0: 'no' }, places: { k0: 1, k1: 2 }, note: 'Keep me', reason: 'mine' } });
  });
});

describe('runPublish and runTakeDown: the confirm pages\' posts', () => {
  it('publishes by the hash seen; a taken-down item only with the tick', async () => {
    const publish = vi.fn().mockResolvedValue(item());
    expect(await runPublish(fakeApi({ publish }), reader, item(), form({ hash: hashHex(HASH) }))).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=published` });
    expect(publish).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, republishWithdrawn: false });
    const down = item({ state: 'withdrawn' });
    expect(await runPublish(fakeApi({ publish }), reader, down, form({ hash: hashHex(HASH) }))).toMatchObject({ status: 400, errors: { republish: 'Tick the box to put it back on the website.' } });
    await runPublish(fakeApi({ publish }), reader, down, form({ hash: hashHex(HASH), republish: 'yes' }));
    expect(publish).toHaveBeenLastCalledWith(reader, { itemId: ID, contentHash: HASH, republishWithdrawn: true });
    expect(await runPublish(fakeApi({ publish }), reader, item(), form({ hash: 'nope' }))).toMatchObject({ status: 409, notice: 'This page is out of date. Open the item again.' });
  });

  it('fails closed: with the piece not read, Publish sends nothing (last E4 commit)', async () => {
    const publish = vi.fn();
    expect(await runPublish(fakeApi({ publish }), reader, undefined, form({ hash: hashHex(HASH) }))).toEqual({
      status: 503,
      notice: "We couldn't check this piece just now, so nothing was changed. Reload and try again.",
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('refuses Publish from a view with part of the piece hidden, before the API (round 4)', async () => {
    const publish = vi.fn();
    const partial = item({}, { status: 'cleared', callerMayPublish: true, contentHash: new Uint8Array(0), markupWithheld: true });
    expect(await runPublish(fakeApi({ publish }), reader, partial, form({ hash: hashHex(HASH) }))).toEqual({
      status: 409,
      notice: 'It was not published: parts of this piece are hidden from you, so someone who can see all of it must publish it.',
    });
    expect(publish).not.toHaveBeenCalled();
  });

  it('says why Publish was refused: its own approver, a rule changed, a frozen edition, a change', async () => {
    const refuse = (error: Error) => runPublish(fakeApi({ publish: vi.fn().mockRejectedValue(error) }), reader, item(), form({ hash: hashHex(HASH) }));
    expect(await refuse(new NotAllowed('Publish', 'you approved your own change; someone else must publish it'))).toMatchObject({ status: 403, notice: 'It was not published: you approved your own change; someone else must publish it.' });
    expect(await refuse(new EditorRefused('Publish', 'the approval rule changed; send it back'))).toMatchObject({ status: 409, notice: 'It was not published: the approval rule changed; send it back.' });
    expect(await refuse(new EditorRefused('Publish', 'Fall 2026 is already frozen for print: send it back to pick an open edition'))).toMatchObject({ frozen: 'Fall 2026' });
    expect(await refuse(new VersionChanged('Publish'))).toMatchObject({ notice: 'It was not published: it changed since you opened it. Here it is again: read it, then publish.' });
    expect(await runPublish(fakeApi({}), undefined, item(), form({ hash: hashHex(HASH) }))).toMatchObject({ status: 401, signIn: true });
  });

  it('takes an item down, and says why not', async () => {
    const withdraw = vi.fn().mockResolvedValue(item());
    expect(await runTakeDown(fakeApi({ withdraw }), reader, ID)).toEqual({ redirect: `${REVIEW_LINKS.review(ID)}?done=taken-down` });
    expect(withdraw).toHaveBeenCalledWith(reader, ID);
    expect(await runTakeDown(fakeApi({ withdraw: vi.fn().mockRejectedValue(new EditorRefused('Withdraw', 'only a published item can be withdrawn')) }), reader, ID)).toMatchObject({
      status: 409,
      notice: 'It was not taken down: only a published item can be withdrawn.',
    });
    expect(await runTakeDown(fakeApi({}), undefined, ID)).toMatchObject({ status: 401, signIn: true });
  });
});
