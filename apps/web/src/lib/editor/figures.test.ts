// NEWS-RENDER R3a: the issue figures' forms (the Treasurer's report, the membership figures) and the freeze's
// figures, without a server: who may open each page, the amounts read from what an officer types (dollars and
// cents, in plain words when it cannot be read), each error tied to its field, and each save's outcome.
// Every value here is made up.
import { describe, expect, it, vi } from 'vitest';
import { ApiNotFound, ApiUnavailable } from '../api/client';
import { type EditorApi, EditorRefused, NotAllowed, SignInAgain, VersionChanged } from '../api/editor';
import {
  FIGURE_LINKS,
  centsField,
  countText,
  dollars,
  figuresGate,
  freezeHashes,
  mayEnter,
  parseCount,
  parseDollars,
  planMembership,
  planTreasurer,
  runFigureSave,
  savedFigures,
} from './figures';

const A = 'e0000000-0000-4000-8000-00000000000a';
const READER = { bearer: 'treasurer.tok-en' };
const fields = (values: Record<string, string>) => (name: string) => values[name];

describe('who may open the figure pages', () => {
  it.each([
    [['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'], { treasurer: true, membership: false }],
    [['nwfl-members', 'nwfl-officers', 'nwfl-office-membership'], { treasurer: false, membership: true }],
    [['nwfl-admin', 'nwfl-members'], { treasurer: true, membership: true }],
    [['nwfl-admin', 'nwfl-officers'], { treasurer: true, membership: true }],
    // A17: the figures print in the members' copy only; an Admin or a seat holder who reads only the public copy may not.
    [['nwfl-admin'], { treasurer: false, membership: false }],
    [['nwfl-office-treasurer'], { treasurer: false, membership: false }],
    [['nwfl-office-membership', 'nwfl-users'], { treasurer: false, membership: false }],
    [['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'], { treasurer: false, membership: false }],
    [['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'], { treasurer: false, membership: false }],
    [['nwfl-members', 'nwfl-office-treasurer-x'], { treasurer: false, membership: false }],
    [['nwfl-members'], { treasurer: false, membership: false }],
  ])('%j: %j', (groups, may) => {
    expect({ treasurer: mayEnter(groups, 'treasurer'), membership: mayEnter(groups, 'membership') }).toEqual(may);
    expect(figuresGate({ groups }, 'treasurer')).toBe(may.treasurer ? 'ok' : 'forbidden');
    expect(figuresGate({ groups })).toBe(may.treasurer || may.membership ? 'ok' : 'forbidden');
  });

  it('sends the signed-out to sign in, and links each page', () => {
    expect(figuresGate(undefined, 'membership')).toBe('sign-in');
    expect([FIGURE_LINKS.list, FIGURE_LINKS.treasurer(A), FIGURE_LINKS.membership(A)]).toEqual([
      '/officer-area/figures',
      `/officer-area/figures/${A}/treasurer`,
      `/officer-area/figures/${A}/membership`,
    ]);
  });
});

describe('amounts in dollars and cents', () => {
  it.each([
    ['1,234.56', 123456],
    ['$1,234.56', 123456],
    ['  1234.5 ', 123450],
    ['1234', 123400],
    ['0.07', 7],
    ['.50', 50],
    ['$0', 0],
    ['-30.00', -3000],
    ['-$30', -3000],
    ['$-30.25', -3025],
    ['9,999,999,999.99', 999999999999],
  ])('reads %j as %i cents', (typed, cents) => {
    expect(parseDollars(typed, true)).toEqual({ ok: true, cents });
  });

  it.each([
    ['', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['12.345', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['1,23.00', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['12 dollars', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['1e5', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['--5', 'Type an amount in dollars and cents, like 1,234.56.'],
    ['10,000,000,000.00', 'That amount is too large: it must be less than $10,000,000,000.00.'],
  ])('refuses %j in plain words', (typed, error) => {
    expect(parseDollars(typed, true)).toEqual({ ok: false, error });
  });

  it('refuses a negative amount where none can be', () => {
    expect(parseDollars('-5.00', false)).toEqual({ ok: false, error: 'This cannot be less than zero.' });
    expect(parseDollars('0.00', false)).toEqual({ ok: true, cents: 0 });
  });

  it('writes cents back for the form and for reading', () => {
    expect([centsField(123456), centsField(-3000), centsField(7), centsField(0)]).toEqual(['1,234.56', '-30.00', '0.07', '0.00']);
    expect([dollars(123456), dollars(-3000), dollars(999999999999)]).toEqual(['$1,234.56', '-$30.00', '$9,999,999,999.99']);
  });

  it('writes a count grouped as money is (N-5)', () => {
    expect([countText(0), countText(999), countText(1234), countText(999999)]).toEqual(['0', '999', '1,234', '999,999']);
  });

  it('reads a count as a whole number of 0 or more', () => {
    expect([parseCount('12'), parseCount(' 1,204 '), parseCount('0')]).toEqual([
      { ok: true, count: 12 },
      { ok: true, count: 1204 },
      { ok: true, count: 0 },
    ]);
    for (const typed of ['', '-1', '1.5', 'twelve', '1000000', ',123', '1,23', '12,', '1,,234']) expect(parseCount(typed).ok, typed).toBe(false);
    expect(parseCount('999,999')).toEqual({ ok: true, count: 999999 });
    expect(parseCount('-1')).toEqual({ ok: false, error: 'Type a whole number, like 12.' });
    expect(parseCount('1000000')).toEqual({ ok: false, error: 'That number is too large.' });
  });
});

describe("planTreasurer: the Treasurer's form, each error on its field", () => {
  const good = { period: 'October and November 2026', beginning: '7,319.11', deposits: '44.17', checks: '9.19', ending: '7,354.09' };

  it('reads a report whose sum holds', () => {
    expect(planTreasurer(fields(good))).toEqual({
      ok: true,
      report: { periodLabel: 'October and November 2026', beginningCents: 731911, depositsCents: 4417, checksCents: 919, endingCents: 735409 },
    });
  });

  // The 12-15 next proof's page half: a bad sum is refused on the ending balance's field, with the sum it should be.
  it('ties a bad sum to the ending balance, saying what it adds up to', () => {
    expect(planTreasurer(fields({ ...good, ending: '7,354.08' }))).toEqual({
      ok: false,
      errors: { ending: 'This does not add up: the beginning balance plus deposits minus checks is $7,354.09. Check each amount.' },
    });
  });

  it('ties each unreadable or missing value to its own field, all at once, and checks no sum then', () => {
    expect(planTreasurer(fields({ period: ' ', beginning: 'abc', deposits: '-1', checks: '', ending: '5' }))).toEqual({
      ok: false,
      errors: {
        period: 'Type the period these figures cover, for example October and November 2026.',
        beginning: 'Type an amount in dollars and cents, like 1,234.56.',
        deposits: 'This cannot be less than zero.',
        checks: 'Type an amount in dollars and cents, like 1,234.56.',
      },
    });
    expect(planTreasurer(fields({ ...good, period: 'x'.repeat(121) }))).toEqual({ ok: false, errors: { period: 'The period can be at most 120 characters.' } });
    expect(planTreasurer(fields({}))).toMatchObject({ ok: false });
  });
});

describe('planMembership: the Membership Officer\'s form', () => {
  it('reads three counts and a period, each error on its field', () => {
    expect(planMembership(fields({ period: 'October 2026', entered: '4', exited: '2', total: '131' }))).toEqual({ ok: true, stats: { periodLabel: 'October 2026', entered: 4, exited: 2, total: 131 } });
    expect(planMembership(fields({ period: '', entered: 'x', exited: '-2', total: '131' }))).toEqual({
      ok: false,
      errors: {
        period: 'Type the period these figures cover, for example October and November 2026.',
        entered: 'Type a whole number, like 12.',
        exited: 'Type a whole number, like 12.',
      },
    });
  });
});

describe('runFigureSave: a save, then the page again saying so', () => {
  const report = { periodLabel: 'p', beginningCents: 0, depositsCents: 0, checksCents: 0, endingCents: 0 };
  const api = (saveTreasurerReport: EditorApi['saveTreasurerReport'], saveMembershipStats: EditorApi['saveMembershipStats'] = vi.fn()) =>
    ({ saveTreasurerReport, saveMembershipStats }) as unknown as EditorApi;

  it('saves through the form\'s own call and goes back to its page', async () => {
    const t = vi.fn().mockResolvedValue({});
    const m = vi.fn().mockResolvedValue({});
    expect(await runFigureSave(api(t, m), READER, A, { form: 'treasurer', report })).toEqual({ redirect: `${FIGURE_LINKS.treasurer(A)}?saved=1` });
    expect(t).toHaveBeenCalledWith(READER, A, report);
    const stats = { periodLabel: 'p', entered: 1, exited: 0, total: 1 };
    expect(await runFigureSave(api(t, m), READER, A, { form: 'membership', stats })).toEqual({ redirect: `${FIGURE_LINKS.membership(A)}?saved=1` });
    expect(m).toHaveBeenCalledWith(READER, A, stats);
  });

  it('says each refusal in words, saving nothing', async () => {
    const save = (error: Error) => runFigureSave(api(vi.fn().mockRejectedValue(error)), READER, A, { form: 'treasurer', report });
    expect(await runFigureSave(api(vi.fn()), undefined, A, { form: 'treasurer', report })).toEqual({ status: 401, signIn: true });
    expect(await save(new SignInAgain('SaveTreasurerReport'))).toEqual({ status: 401, signIn: true });
    expect(await save(new ApiNotFound('SaveTreasurerReport'))).toEqual({ status: 404, gone: true });
    expect(await save(new NotAllowed('SaveTreasurerReport', 'not permitted'))).toEqual({ status: 403, notice: "Nothing was saved: only the Treasurer or the Admin can enter the Treasurer's report." });
    expect(await save(new EditorRefused('SaveTreasurerReport', 'This issue is frozen for print: its figures cannot be changed now'))).toEqual({
      status: 409,
      notice: 'Nothing was saved: This issue is frozen for print: its figures cannot be changed now.',
    });
    expect(await save(new ApiUnavailable('SaveTreasurerReport'))).toEqual({
      status: 503,
      unavailable: true,
      notice: 'Nothing was saved: the site could not reach its records just now. Try again in a few minutes.',
    });
    const m = await runFigureSave(api(vi.fn(), vi.fn().mockRejectedValue(new NotAllowed('SaveMembershipStats', 'x'))), READER, A, { form: 'membership', stats: { periodLabel: 'p', entered: 0, exited: 0, total: 0 } });
    expect(m).toEqual({ status: 403, notice: 'Nothing was saved: only the Membership Officer or the Admin can enter the membership figures.' });
  });

  it("ties the API's refusal of the period to the period's own field (S-4)", async () => {
    const save = (form: 'treasurer' | 'membership') =>
      runFigureSave(
        api(vi.fn().mockRejectedValue(new EditorRefused('SaveTreasurerReport', 'The period has a hidden character in it (U+202E): retype it without it')), vi.fn().mockRejectedValue(new EditorRefused('SaveMembershipStats', 'The period is at most 120 characters.'))),
        READER,
        A,
        form === 'treasurer' ? { form, report } : { form, stats: { periodLabel: 'p', entered: 0, exited: 0, total: 0 } },
      );
    expect(await save('treasurer')).toEqual({
      status: 400,
      notice: 'Nothing was saved: please correct the boxes marked below.',
      errors: { period: 'The period has a hidden character in it (U+202E): retype it without it.' },
    });
    expect(await save('membership')).toEqual({ status: 400, notice: 'Nothing was saved: please correct the boxes marked below.', errors: { period: 'The period is at most 120 characters.' } });
  });

  it('says a save landed only after its redirect', () => {
    expect(savedFigures(new URLSearchParams('saved=1'))).toBe('Saved. The figures below are what the members’ copy will print.');
    expect(savedFigures(new URLSearchParams(''))).toBeUndefined();
  });
});

describe('freezeHashes: what the freeze form carries back', () => {
  it('takes two hashes of 64 hex characters, and anything else as none', () => {
    const m = 'a1'.repeat(32);
    const p = 'b2'.repeat(32);
    expect(freezeHashes(fields({ members_hash: m, public_hash: p }))).toEqual({ members: m, public: p });
    expect(freezeHashes(fields({ members_hash: m.toUpperCase(), public_hash: 'nope' }))).toEqual({ members: '', public: '' });
    expect(freezeHashes(fields({}))).toEqual({ members: '', public: '' });
  });

  it('is told apart from a stale freeze by its error (VersionChanged)', () => {
    expect(new VersionChanged('FreezeEdition')).toBeInstanceOf(VersionChanged);
  });
});
