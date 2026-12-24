// Through the API, with the officer check on. A sign-up the membership check has not answered:
//   WAIT    is not approved for its first 24 hours, whatever is sent, nor granted; after that only with the confirmation.
//   LATE    a report that arrives after such an approval is kept and shown to the approvers with its answer, and
//           changes nothing by itself: not the sign-up, not the account, not the person's reading or officer tools.
//   SEEN    an approver takes it off their list; never the person's own; no one but an approver reads or clears one.
//   ERASED  with the person's record, and with the removal of the account.
// Switched off, all is as before. Every person is made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { LocalGroupStanding, MemberStatus, MembershipService, OfficerTools, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { ClaimReleaseKind, MembershipVerifierService, VerificationOutcome } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, PEOPLE, as, dump, startApi, seenOf } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const ADMIN = as('admin-token');
const APPROVER = as('approver-token');
const VERIFIER = as('verifier-token');

describe.skipIf(!live)('A sign-up the membership check has not answered', () => {
  let on: Api;
  let off: Api;
  let n = 0;

  const m = (api: Api): Client<typeof MembershipService> => api.client(MembershipService);
  const v = (api: Api): Client<typeof MembershipVerifierService> => api.client(MembershipVerifierService);
  const code = async (call: Promise<unknown>): Promise<Code | 'ok'> => call.then(() => 'ok' as const, (error: unknown) => ConnectError.from(error).code);

  const signUp = async (api: Api, groups: string[] = ['nwfl-users']) => {
    n += 1;
    const token = `lc-${n}-token`;
    const who: VerifiedToken = { client: 'site', subject: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, groups, scopes: [], name: `Late Sample ${n}`, email: `late${n}@example.org` };
    PEOPLE[token] = who;
    const { requestId: id } = await m(api).submitSignup({ firstName: 'Ann', lastName: `Late${n}`, membershipNumber: String(660_000_000 + n) }, as(token));
    return { id, sub: who.subject, me: as(token), last: `Late${n}` };
  };
  /** The sign-up as it stands a day and a minute later. */
  const aDayLater = (api: Api, id: string) => api.pool.query(`UPDATE signup_request SET created_at = created_at - interval '24 hours 1 minute' WHERE id = $1`, [id]);
  const approvedUnanswered = async (api: Api, groups?: string[]) => {
    const p = await signUp(api, groups);
    await aDayLater(api, p.id);
    await m(api).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(api, p.id) }, APPROVER);
    return p;
  };
  const queued = async (api: Api, id: string) => (await m(api).listSignupRequests({}, APPROVER)).requests.find((r) => r.requestId === id);
  const late = async (api: Api, id: string, who = APPROVER) => (await m(api).listSignupRequests({}, who)).lateChecks.find((r) => r.requestId === id);
  const stored = async (api: Api, p: { id: string; sub: string }) => ({
    signup: (await api.pool.query<{ row: unknown }>(`SELECT to_jsonb(s) AS row FROM signup_request s WHERE id = $1`, [p.id])).rows[0]?.row,
    account: (await api.pool.query<{ row: unknown }>(`SELECT to_jsonb(a) AS row FROM member_account a WHERE sub = $1`, [p.sub])).rows[0]?.row,
  });
  const audited = async (api: Api, id: string) => (await api.pool.query<{ action: string; to_state: string | null }>(`SELECT action, to_state FROM audit_event WHERE subject_id = $1 ORDER BY id`, [id])).rows.map((r) => [r.action, r.to_state]);

  beforeAll(async () => {
    on = await startApi('nwfl_late_on', { officerVerify: true });
    off = await startApi('nwfl_late_off');
    for (const sub of ['sub-admin', 'sub-approver']) await seedAccount(on.pool, { sub, check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith('lc-'))) delete PEOPLE[token];
    await on?.close();
    await off?.close();
  });

  describe('WAIT', () => {
    it('for its first 24 hours it is not approved, confirmed or not, nor granted, by an approver or the Admin; the queue says why', async () => {
      const p = await signUp(on);
      const before = await stored(on, p);
      // Up to the last minute of the 24 hours.
      await on.pool.query(`UPDATE signup_request SET created_at = now() - interval '23 hours 59 minutes' WHERE id = $1`, [p.id]);
      const lastMinute = await stored(on, p);
      expect(await code(m(on).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(on, p.id) }, APPROVER))).toBe(Code.FailedPrecondition);
      expect(await stored(on, p)).toEqual(lastMinute);
      await on.pool.query(`UPDATE signup_request SET created_at = now() WHERE id = $1`, [p.id]);
      expect(await queued(on, p.id)).toMatchObject({ verification: Verification.UNCHECKED, awaitingCheck: true });
      for (const who of [APPROVER, ADMIN]) for (const confirmedWarning of [false, true]) expect(await code(m(on).approveSignup({ requestId: p.id, confirmedWarning }, who))).toBe(Code.FailedPrecondition);
      expect(await code(m(on).grantAffiliate({ subject: p.sub }, ADMIN))).toBe(Code.FailedPrecondition);
      expect((await stored(on, p)).account).toEqual(before.account);
      expect(await queued(on, p.id)).toBeDefined();
      // The check answers within the day: then as before, on one click.
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true }, VERIFIER);
      expect((await queued(on, p.id))?.awaitingCheck).toBe(false);
      expect(await code(m(on).approveSignup({ requestId: p.id }, APPROVER))).toBe('ok');
    });

    it('after that it is approved only with the confirmation, which the record keeps', async () => {
      const p = await signUp(on);
      await aDayLater(on, p.id);
      expect(await queued(on, p.id)).toMatchObject({ verification: Verification.UNCHECKED, awaitingCheck: false });
      expect(await code(m(on).approveSignup({ requestId: p.id, seen: await seenOf(on, p.id) }, APPROVER))).toBe(Code.FailedPrecondition);
      expect((await m(on).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(on, p.id) }, APPROVER)).account?.status).toBe(MemberStatus.MEMBER);
      expect(await audited(on, p.id)).toEqual([['signup', null], ['approve', 'approved'], ['approve_confirmed_unchecked', null]]);
    });

    it('it may be rejected at any time', async () => {
      const p = await signUp(on);
      expect(await code(m(on).rejectSignup({ requestId: p.id }, APPROVER))).toBe('ok');
    });

    it('an invited one is said to wait too, and is never approved unanswered', async () => {
      const p = await signUp(on, ['nwfl-users', 'nwfl-invited']);
      expect((await queued(on, p.id))?.awaitingCheck).toBe(true);
      await aDayLater(on, p.id);
      expect((await queued(on, p.id))?.awaitingCheck).toBe(false);
      expect(await code(m(on).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(on, p.id) }, APPROVER))).toBe(Code.FailedPrecondition);
    });

    it('switched off, nothing waits: approved at once, with no confirmation, as before', async () => {
      const p = await signUp(off);
      expect((await queued(off, p.id))?.awaitingCheck).toBe(false);
      expect(await code(m(off).approveSignup({ requestId: p.id }, APPROVER))).toBe('ok');
      expect(await code(v(off).reportVerification({ requestId: p.id, outcome: VerificationOutcome.NOT_FOUND }, VERIFIER))).toBe(Code.FailedPrecondition);
    });
  });

  describe('LATE', () => {
    it.each([
      ['not found', { outcome: VerificationOutcome.NOT_FOUND }, Verification.NOT_FOUND, { localGroupStanding: LocalGroupStanding.UNSPECIFIED, localGroup: '' }],
      ['this chapter', { outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true }, Verification.VERIFIED_LOCAL, { localGroupStanding: LocalGroupStanding.CHAPTER, localGroup: CHAPTER, firstNameMatched: true }],
      ['another group', { outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, localGroup: 'Synthetic Coast Mensa', firstNameMatched: false }, Verification.VERIFIED_OTHER_GROUP, { localGroupStanding: LocalGroupStanding.GUEST_UNLISTED, firstNameMatched: false }],
      ['another email', { outcome: VerificationOutcome.EMAIL_MISMATCH }, Verification.EMAIL_MISMATCH, {}],
    ])('an answer after the approval (%s) is kept and shown, and changes nothing by itself', async (_what, report, verification, more) => {
      const p = await approvedUnanswered(on, ['nwfl-users']);
      const before = await stored(on, p);
      const mine = await m(on).getMyAccount({}, p.me);
      await v(on).reportVerification({ requestId: p.id, ...report }, VERIFIER);
      expect(await stored(on, p)).toEqual(before);
      expect(await m(on).getMyAccount({}, p.me)).toEqual(mine);
      expect(await late(on, p.id)).toMatchObject({
        displayName: `Late Sample ${n}`, email: `late${n}@example.org`,
        firstName: 'Ann', lastName: p.last, verification, reportedOn: { year: 2026, month: 10, day: 22 }, ...more,
      });
      expect((await audited(on, p.id)).at(-1)).toEqual(['verification_report_late', Verification[verification].toLowerCase()]);
    });

    it('opens no officer tools, even when it confirms everything', async () => {
      const p = await signUp(on, ['nwfl-users']);
      await aDayLater(on, p.id);
      await m(on).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(on, p.id) }, APPROVER);
      const token = Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === p.sub) as string;
      PEOPLE[token] = { ...(PEOPLE[token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
      expect((await m(on).getMyAccount({}, p.me)).officerTools).toBe(OfficerTools.AWAITING_CHECK);
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true }, VERIFIER);
      expect((await m(on).getMyAccount({}, p.me)).officerTools).toBe(OfficerTools.AWAITING_CHECK);
    });

    it('beside a name changed after the approval it says so, and nothing of the first name: the check was asked about another', async () => {
      const p = await approvedUnanswered(on);
      await m(on).updateMyProfile({ firstName: 'Zed', lastName: 'Zero' }, p.me);
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true }, VERIFIER);
      for (const who of [APPROVER, ADMIN]) {
        const card = await late(on, p.id, who);
        expect(card).toMatchObject({ firstName: 'Zed', lastName: 'Zero', nameChanged: true });
        expect(card?.firstNameMatched).toBeUndefined();
        expect(dump(card)).not.toMatch(/"Ann"|Late\d/);
      }
      // One name alone is a change too; back to the names that were asked about, it is none.
      await m(on).updateMyProfile({ firstName: 'Ann', lastName: 'Zero' }, p.me);
      expect((await late(on, p.id))?.nameChanged).toBe(true);
      await m(on).updateMyProfile({ firstName: 'Ann', lastName: p.last }, p.me);
      expect(await late(on, p.id)).toMatchObject({ nameChanged: false, firstNameMatched: true });
    });

    it('a duplicate claim shows the earlier claim beside it, with its email', async () => {
      const first = await signUp(on);
      const p = await approvedUnanswered(on);
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.DUPLICATE_CLAIM, conflictingRequestId: first.id }, VERIFIER);
      expect((await late(on, p.id))?.earlierClaim).toMatchObject({ lastName: first.last, email: `late${n - 1}@example.org`, closed: false });
      // It is on no other list.
      expect(await queued(on, p.id)).toBeUndefined();
    });

    it('the same report again is answered OK and kept once; another answer is refused; the claim is released with the account', async () => {
      const p = await approvedUnanswered(on);
      const report = { requestId: p.id, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true };
      for (let i = 0; i < 2; i += 1) expect(await code(v(on).reportVerification(report, VERIFIER))).toBe('ok');
      expect((await audited(on, p.id)).filter(([a]) => a === 'verification_report_late')).toHaveLength(1);
      // Another answer, whichever part of it differs.
      for (const other of [{ outcome: VerificationOutcome.NOT_FOUND }, { localGroup: 'Synthetic Coast Mensa' }, { localGroup: '' }, { firstNameMatched: false }]) {
        expect(await code(v(on).reportVerification({ ...report, ...other }, VERIFIER)), JSON.stringify(other)).toBe(Code.FailedPrecondition);
      }
      expect(await late(on, p.id)).toMatchObject({ verification: Verification.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true });
      await m(on).removeMember({ subject: p.sub }, APPROVER);
      const { released } = await v(on).listReleasedClaims({}, VERIFIER);
      expect(released.find((r) => r.requestId === p.id)?.kind).toBe(ClaimReleaseKind.ACCOUNT_DELETED);
    });

    it('is refused, as before, for a sign-up rejected, or whose account was removed or erased since', async () => {
      const rejected = await signUp(on);
      await m(on).rejectSignup({ requestId: rejected.id }, APPROVER);
      const removed = await approvedUnanswered(on);
      await m(on).removeMember({ subject: removed.sub }, APPROVER);
      const erased = await approvedUnanswered(on);
      await m(on).eraseSignup({ requestId: erased.id }, ADMIN);
      for (const p of [rejected, removed, erased]) expect(await code(v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.NOT_FOUND }, VERIFIER))).toBe(Code.FailedPrecondition);
      expect((await on.pool.query(`SELECT 1 FROM signup_late_check WHERE request_id = ANY($1::uuid[])`, [[rejected.id, removed.id, erased.id]])).rowCount).toBe(0);
    });
  });

  // The checker names a sign-up in its answer, not which question it answers. So while the first question, about the names of
  // the sign-up, may still be answered, a fresh check asks about those names only; and an answer belongs to a fresh check
  // only once the checker has been given that one.
  describe('ASKED AGAIN, the first question still open', () => {
    const FULL = { outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true };
    /** The checker takes its whole list, as it does; ten at a time, so the others waiting are answered first. */
    const given = async (id: string) => {
      for (;;) {
        const { pending } = await v(on).listPendingVerifications({}, VERIFIER);
        if (pending.some((r) => r.requestId === id)) return;
        expect(pending.length).toBeGreaterThan(0);
        for (const r of pending) await v(on).reportVerification({ requestId: r.requestId, outcome: VerificationOutcome.ERROR }, VERIFIER);
      }
    };
    /** Approved by hand unanswered, whether or not the checker had been given the sign-up; an officer, so the tools wait. */
    const waiting = async (wasGiven = true) => {
      const p = await signUp(on);
      if (wasGiven) await given(p.id);
      await aDayLater(on, p.id);
      await m(on).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(on, p.id) }, APPROVER);
      const token = Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === p.sub) as string;
      PEOPLE[token] = { ...(PEOPLE[token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
      return p;
    };
    type Waiting = Awaited<ReturnType<typeof waiting>>;
    const ask = (p: Waiting, firstName: string, lastName = p.last) => code(m(on).submitSignup({ firstName, lastName, membershipNumber: '' }, p.me));
    const answer = (p: Waiting, report: object = FULL) => code(v(on).reportVerification({ requestId: p.id, ...report }, VERIFIER));
    const tools = async (p: Waiting) => (await m(on).getMyAccount({}, p.me)).officerTools;
    const confirmedName = async (p: Waiting) => (await on.pool.query<{ c: boolean }>(`SELECT names_confirmed AS c FROM signup_request WHERE id = $1`, [p.id])).rows[0]?.c;

    it('another name is refused, in the words for a name being checked, whether sent at once or saved on the profile first; the answer about the old name opens nothing', async () => {
      for (const savedFirst of [false, true]) {
        const p = await waiting();
        if (savedFirst) await m(on).updateMyProfile({ firstName: 'Zed', lastName: p.last }, p.me);
        const before = await stored(on, p);
        await expect(m(on).submitSignup({ firstName: 'Zed', lastName: p.last, membershipNumber: '' }, p.me)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'a membership check of your names is not finished: they cannot be changed until it is' });
        expect(await ask(p, 'Ann', 'Zero')).toBe(Code.FailedPrecondition);
        expect(await stored(on, p)).toEqual(before);
        expect(await answer(p)).toBe('ok');
        expect(await late(on, p.id)).toMatchObject({ verification: Verification.VERIFIED_LOCAL, nameChanged: savedFirst });
        expect([await tools(p), await confirmedName(p)]).toEqual([OfficerTools.AWAITING_CHECK, false]);
        // Answered: any name may be asked about now, and its own answer opens the tools.
        expect(await ask(p, 'Zed')).toBe('ok');
        await given(p.id);
        expect(await answer(p)).toBe('ok');
        expect([await tools(p), await confirmedName(p)]).toEqual([OfficerTools.OPEN, true]);
      }
    });

    it('with the names of the sign-up it may be asked, also from a changed profile', async () => {
      const p = await waiting();
      await m(on).updateMyProfile({ firstName: 'Zed', lastName: p.last }, p.me);
      expect(await ask(p, 'Ann')).toBe('ok');
      await given(p.id);
      expect(await answer(p)).toBe('ok');
      expect([await tools(p), await confirmedName(p)]).toEqual([OfficerTools.OPEN, true]);
    });

    it('an answer that comes before the checker was given the fresh question is the late one to the first; after it, it is the fresh one', async () => {
      const p = await waiting();
      expect(await ask(p, 'Ann')).toBe('ok');
      expect(await answer(p)).toBe('ok');
      expect(await late(on, p.id)).toMatchObject({ verification: Verification.VERIFIED_LOCAL });
      expect(await tools(p)).toBe(OfficerTools.AWAITING_CHECK);
      // Another answer to the first question is refused, and the fresh one still waits for its own.
      expect(await answer(p, { outcome: VerificationOutcome.NOT_FOUND })).toBe(Code.FailedPrecondition);
      await given(p.id);
      expect(await answer(p)).toBe('ok');
      expect(await tools(p)).toBe(OfficerTools.OPEN);
    });

    it('the first answer got lost: asked once more with the same names and answered, then with any', async () => {
      const p = await waiting();
      expect(await ask(p, 'Zed')).toBe(Code.FailedPrecondition);
      expect(await ask(p, 'Ann')).toBe('ok');
      await given(p.id);
      expect(await answer(p, { outcome: VerificationOutcome.NOT_FOUND })).toBe('ok');
      expect(await ask(p, 'Zed')).toBe('ok');
    });

    it('declined by an approver, any name may be asked about', async () => {
      const p = await waiting();
      expect(await ask(p, 'Ann')).toBe('ok');
      await given(p.id);
      expect(await answer(p, { ...FULL, outcome: VerificationOutcome.EMAIL_MISMATCH })).toBe('ok');
      await m(on).rejectSignup({ requestId: p.id, seen: await seenOf(on, p.id) }, APPROVER);
      expect(await ask(p, 'Zed')).toBe('ok');
    });

    it('never given to the checker, there is no open question: any name may be asked about', async () => {
      expect(await ask(await waiting(false), 'Zed')).toBe('ok');
    });

    it('a question and the first answer at the same moment, 40 times: another name is never confirmed by it', async () => {
      for (let i = 0; i < 40; i += 1) {
        const p = await waiting();
        const [asked, answered] = i % 2 === 0 ? await Promise.all([ask(p, 'Zed'), answer(p)]) : (await Promise.all([answer(p), ask(p, 'Zed')])).reverse();
        // Whichever comes first: the answer is kept as the late one, and the question is refused or waits for its own.
        expect(answered).toBe('ok');
        expect(['ok', Code.FailedPrecondition]).toContain(asked);
        expect((await late(on, p.id))?.verification).toBe(Verification.VERIFIED_LOCAL);
        expect([await tools(p), await confirmedName(p)]).toEqual([OfficerTools.AWAITING_CHECK, false]);
      }
    }, 120_000);
  });

  describe('SEEN', () => {
    it('an approver takes it off the list, once; the answer stays on file with who saw it', async () => {
      const p = await approvedUnanswered(on);
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.NOT_FOUND }, VERIFIER);
      const before = await stored(on, p);
      expect(await code(m(on).markLateCheckSeen({ requestId: p.id }, p.me))).toBe(Code.PermissionDenied);
      await m(on).markLateCheckSeen({ requestId: p.id }, APPROVER);
      expect(await late(on, p.id)).toBeUndefined();
      expect(await stored(on, p)).toEqual(before);
      expect((await on.pool.query(`SELECT outcome, seen_by_sub FROM signup_late_check WHERE request_id = $1`, [p.id])).rows).toEqual([{ outcome: 'not_found', seen_by_sub: 'sub-approver' }]);
      expect((await audited(on, p.id)).at(-1)).toEqual(['late_check_seen', null]);
      expect(await code(m(on).markLateCheckSeen({ requestId: p.id }, ADMIN))).toBe(Code.NotFound);
      expect(await code(m(on).markLateCheckSeen({ requestId: 'x' }, ADMIN))).toBe(Code.InvalidArgument);
    });

    it('no one clears the answer about themselves', async () => {
      const p = await approvedUnanswered(on);
      await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.NOT_FOUND }, VERIFIER);
      PEOPLE['lc-self-token'] = { client: 'site', subject: p.sub, groups: ['nwfl-admin'], scopes: [] };
      // The Admin's power needs a full check; given one here by hand, to reach the rule itself.
      await on.pool.query(`UPDATE signup_request SET verification = 'verified_local', verified_on = '2026-10-01', first_name_matched = true, local_group = $2 WHERE id = $1`, [p.id, CHAPTER]);
      expect(await code(m(on).markLateCheckSeen({ requestId: p.id }, as('lc-self-token')))).toBe(Code.PermissionDenied);
      expect(await code(m(on).markLateCheckSeen({ requestId: p.id }, ADMIN))).toBe('ok');
    });
  });

  it.each(['erase', 'remove'] as const)('ERASED: %s takes the late answer with the rest', async (how) => {
    const p = await approvedUnanswered(on);
    await v(on).reportVerification({ requestId: p.id, outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, localGroup: 'Synthetic Coast Mensa' }, VERIFIER);
    if (how === 'erase') await m(on).eraseSignup({ requestId: p.id }, ADMIN);
    else await m(on).removeMember({ subject: p.sub }, APPROVER);
    expect((await on.pool.query(`SELECT 1 FROM signup_late_check WHERE request_id = $1`, [p.id])).rowCount).toBe(0);
    expect(dump(await m(on).listSignupRequests({}, APPROVER))).not.toContain(p.id);
  });
});
