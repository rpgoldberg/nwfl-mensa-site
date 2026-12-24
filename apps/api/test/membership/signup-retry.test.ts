// SIGNUP-RETRY: a person whose sign-up the check did not confirm sends their details again, three tries in all.
//   SR-1  The owner is told one thing whatever was wrong: not confirmed, and how many tries are left.
//   SR-2  Tries are counted from the stored rows; an approver's reopening gives three more.
//   SR-3  Not a try, and no form: a check still running, one that could not be completed, another local group,
//         and anything a person decided.
//   SR-4  The API alone enforces it, races included: one wins, the other gets the one answer, one try is used.
//   SR-5  The verifier sees a new sign-up like any other, the old one never again, and its claim released.
//   SR-6  The approvers see one open sign-up with its try; a replaced try is never an officer's rejection.
//   SR-8  The same with OFFICER_VERIFY off; what is the same in both runs in both.
// Every name and number here is made up.
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { MemberStatus, MembershipService, OfficerTools, SignupDecision, SignupTryState as S, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { ClaimReleaseKind, MembershipVerifierService, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, dump, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { accountId, seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const ACTOR = 'system:signup-retry';
const ON_FILE = { code: Code.AlreadyExists, rawMessage: 'a sign-up is already on file for this account' };
const person = (subject: string, groups: string[]): VerifiedToken => ({ client: 'site', subject, groups, scopes: [], name: `Sam ${subject}`, email: `${subject}@example.org` });
const PEOPLE: Record<string, VerifiedToken> = {
  verifier: { client: 'verifier', subject: 'svc-nwfl-verifier', groups: [], scopes: ['membership.verify'] },
  approver: person(accountId('sub-sr-approver'), ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers']),
  admin: person(accountId('sub-sr-admin'), ['nwfl-members', 'nwfl-officers', 'nwfl-admin']),
};
const verifier: TokenVerifier = {
  verify: (token) => {
    const known = PEOPLE[token];
    if (known !== undefined) return Promise.resolve(known);
    const [kind, n] = token.split('.');
    if (kind === 'joiner') return Promise.resolve(person(accountId(`sub-sr-joiner-${n}`), ['nwfl-pending']));
    if (kind === 'promoted') return Promise.resolve(person(accountId(`sub-sr-joiner-${n}`), ['nwfl-members', 'nwfl-officers']));
    if (kind === 'invitee') return Promise.resolve(person(accountId(`sub-sr-invitee-${n}`), ['nwfl-users', 'nwfl-invited']));
    if (kind === 'officer') return Promise.resolve(person(accountId(`sub-sr-officer-${n}`), ['nwfl-members', 'nwfl-officers']));
    return Promise.reject(new Error('unknown token'));
  },
};
const as = (token: string): { headers: Record<string, string> } => ({ headers: { authorization: `Bearer ${token}` } });
const outcomeOf = async (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => 'ok',
    (error: unknown) => Code[ConnectError.from(error).code],
  );
type Extra = { firstNameMatched?: boolean; localGroup?: string; conflictingRequestId?: string };

describe.skipIf(!live).each([
  ['on', true],
  ['off', false],
] as const)('SIGNUP-RETRY, OFFICER_VERIFY %s', (label, officerVerify) => {
  let api: Api;
  let n = 0;
  const m = () => api.client(MembershipService);
  const v = () => api.client(MembershipVerifierService);

  beforeAll(async () => {
    api = await startApi(`nwfl_sr_${label}`, { verifier, officerVerify });
    for (const sub of [accountId('sub-sr-approver'), accountId('sub-sr-admin')]) await seedAccount(api.pool, { sub, route: 'invite', check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    await api?.close();
  });

  const details = (i: number, extra: { firstName?: string; lastName?: string; membershipNumber?: string; retryOf?: string } = {}) => ({
    firstName: 'Sam',
    lastName: 'Madeup',
    membershipNumber: String(7000000 + i),
    ...extra,
  });
  /** A fresh person's first sign-up. */
  const signUp = async (kind: 'joiner' | 'invitee' | 'officer' = 'joiner') => {
    const i = (n += 1);
    const token = `${kind}.${i}`;
    const { requestId } = await m().submitSignup(details(i), as(token));
    return { i, token, id: requestId, sub: accountId(`sub-sr-${kind}-${i}`) };
  };
  const report = (requestId: string, outcome: O, extra: Extra = {}) => v().reportVerification({ requestId, outcome, ...extra }, as('verifier'));
  const tryOf = async (token: string) => (await m().getMyAccount({}, as(token))).signupTry;
  const retry = async (p: { i: number; token: string }, retryOf: string) => (await m().submitSignup(details(p.i, { retryOf }), as(p.token))).requestId;
  /** A person whose `used` tries the check all refused; the open sign-up is the last. */
  const refused = async (used: number, kind: 'joiner' | 'invitee' | 'officer' = 'joiner') => {
    const p = await signUp(kind);
    const ids = [p.id];
    await report(p.id, O.NOT_FOUND);
    while (ids.length < used) {
      const id = await retry(p, ids.at(-1) as string);
      await report(id, O.NOT_FOUND);
      ids.push(id);
    }
    return { ...p, ids, open: ids.at(-1) as string };
  };
  const rows = async (sub: string) =>
    (
      await api.pool.query<{ id: string; decision: string; decided_by_sub: string | null; reopened_by_sub: string | null; verification: string }>(
        `SELECT id, decision, decided_by_sub, reopened_by_sub, verification FROM signup_request WHERE sub = $1 ORDER BY created_at, id`,
        [sub],
      )
    ).rows;
  const account = async (sub: string) => (await api.pool.query<{ status: string; route: string }>(`SELECT status, route FROM member_account WHERE sub = $1`, [sub])).rows[0];
  const audits = async (subjectId: string) =>
    (
      await api.pool.query<Record<string, unknown>>(`SELECT action, actor_kind, actor_sub, from_state, to_state, note, payload FROM audit_event WHERE subject_id = $1 AND action <> 'verification_listed' ORDER BY id`, [subjectId])
    ).rows;

  describe('SR-1: what the owner is told', () => {
    it('says not confirmed, with the tries left and the sign-up to replace, and the very same for a person not found, a claimed number and another email', async () => {
      const other = await signUp();
      const missing = await signUp();
      const claimed = await signUp();
      const named = await signUp();
      await report(missing.id, O.NOT_FOUND);
      await report(claimed.id, O.DUPLICATE_CLAIM);
      await report(named.id, O.DUPLICATE_CLAIM, { conflictingRequestId: other.id });
      // The same words whatever the check did not confirm, an email among it.
      const otherEmail = await signUp();
      await report(otherEmail.id, O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER });
      for (const p of [missing, claimed, named, otherEmail]) {
        const mine = await m().getMyAccount({}, as(p.token));
        expect(mine.account?.status).toBe(MemberStatus.PENDING);
        expect(mine.signupTry).toMatchObject({ state: S.NOT_CONFIRMED, requestId: p.id, triesLeft: 2 });
        // Nothing but the id differs between the four, whole answers compared.
        expect(dump(mine).replaceAll(p.id, 'ID')).toBe(dump(await m().getMyAccount({}, as(missing.token))).replaceAll(missing.id, 'ID'));
      }
    });

    it.runIf(officerVerify)('says the same of an invited person, or an officer, whose first name did not match', async () => {
      for (const kind of ['invitee', 'officer'] as const) {
        for (const localGroup of [CHAPTER, '']) {
          const p = await signUp(kind);
          await report(p.id, O.VERIFIED_LOCAL, { firstNameMatched: false, localGroup });
          expect(await tryOf(p.token), `${kind} ${localGroup}`).toMatchObject({ state: S.NOT_CONFIRMED, requestId: p.id, triesLeft: 2 });
          expect(await outcomeOf(retry(p, p.id))).toBe('ok');
        }
      }
    });

    it('says nothing of a first name that did not match on a plain sign-up: an approver decides it, as today', async () => {
      const p = await signUp('joiner');
      await report(p.id, O.VERIFIED_LOCAL, { firstNameMatched: false, localGroup: CHAPTER });
      expect(await tryOf(p.token)).toBeUndefined();
      await expect(retry(p, p.id)).rejects.toMatchObject(ON_FILE);
    });
  });

  describe('SR-2: three tries, from the stored rows', () => {
    it('counts 2, then 1, then none; the fourth is refused and changes nothing', async () => {
      const p = await refused(1);
      expect(await tryOf(p.token)).toMatchObject({ state: S.NOT_CONFIRMED, triesLeft: 2 });
      const second = await retry(p, p.open);
      expect(await tryOf(p.token)).toBeUndefined(); // the check runs
      await report(second, O.DUPLICATE_CLAIM);
      expect(await tryOf(p.token)).toMatchObject({ state: S.NOT_CONFIRMED, requestId: second, triesLeft: 1 });
      const third = await retry(p, second);
      await report(third, O.NOT_FOUND);
      expect(await tryOf(p.token)).toMatchObject({ state: S.NO_TRIES_LEFT, requestId: '', triesLeft: 0 });
      const before = await rows(p.sub);
      for (const retryOf of [third, second, p.id, '']) await expect(m().submitSignup(details(p.i, { retryOf }), as(p.token))).rejects.toMatchObject(ON_FILE);
      expect(await rows(p.sub)).toEqual(before);
      expect(before.map((r) => [r.id, r.reopened_by_sub])).toEqual([
        [p.id, ACTOR],
        [second, ACTOR],
        [third, null],
      ]);
    });

    it('gives three new tries after an approver rejects and reopens, and only those', async () => {
      const p = await refused(3);
      await m().rejectSignup({ requestId: p.open }, as('approver'));
      expect(await tryOf(p.token)).toBeUndefined();
      await m().reopenSignup({ requestId: p.open }, as('approver'));
      const again = (await m().submitSignup(details(p.i), as(p.token))).requestId;
      await report(again, O.NOT_FOUND);
      expect(await tryOf(p.token)).toMatchObject({ state: S.NOT_CONFIRMED, triesLeft: 2 });
      const fifth = await retry(p, again);
      await report(fifth, O.NOT_FOUND);
      const sixth = await retry(p, fifth);
      await report(sixth, O.NOT_FOUND);
      expect(await tryOf(p.token)).toMatchObject({ state: S.NO_TRIES_LEFT });
      await expect(retry(p, sixth)).rejects.toMatchObject(ON_FILE);
      expect(await rows(p.sub)).toHaveLength(6);
    });
  });

  describe('SR-2: whose tries', () => {
    it('gives nobody else new tries when an officer reopens one person\'s sign-up', async () => {
      const p = await refused(3);
      const other = await refused(1);
      await m().rejectSignup({ requestId: other.open }, as('approver'));
      await m().reopenSignup({ requestId: other.open }, as('approver'));
      expect(await tryOf(p.token)).toMatchObject({ state: S.NO_TRIES_LEFT });
      await expect(retry(p, p.open)).rejects.toMatchObject(ON_FILE);
    });
  });

  describe('SR-3: not a try, and no form', () => {
    it('a check still running: nothing said, and a retry refused', async () => {
      const p = await signUp();
      expect(await tryOf(p.token)).toBeUndefined();
      await expect(retry(p, p.id)).rejects.toMatchObject(ON_FILE);
      expect(await rows(p.sub)).toHaveLength(1);
    });

    it('With every try used, another email reads as any other; the approvers see why throughout, and may approve it', async () => {
      const p = await signUp();
      const open = [p.id];
      for (let used = 1; used <= 3; used += 1) {
        await report(open.at(-1) as string, O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER });
        const seen = (await m().listSignupRequests({}, as('approver'))).requests.find((r) => r.requestId === open.at(-1));
        expect(seen).toMatchObject({ verification: Verification.EMAIL_MISMATCH, tryNumber: used });
        if (used < 3) open.push(await retry(p, open.at(-1) as string));
      }
      const missing = await refused(3);
      const answer = async (token: string) => dump(await m().getMyAccount({}, as(token)));
      expect(await answer(p.token)).toBe(await answer(missing.token));
      expect(await tryOf(p.token)).toMatchObject({ state: S.NO_TRIES_LEFT });
      await m().approveSignup({ requestId: open.at(-1) as string, confirmedWarning: true }, as('approver'));
      expect((await account(p.sub))?.status).toBe('member');
    });

    it('a check that could not be completed: said so, with nothing to send', async () => {
      const p = await signUp();
      await report(p.id, O.ERROR);
      expect(await tryOf(p.token)).toMatchObject({ state: S.COULD_NOT_COMPLETE, requestId: '', triesLeft: 0 });
      await expect(retry(p, p.id)).rejects.toMatchObject(ON_FILE);
    });

    it.each<[string, O, Extra]>([
      ['another local group', O.VERIFIED_OTHER_GROUP, { firstNameMatched: false, localGroup: 'Boston Mensa' }],
      ['a local match naming another group', O.VERIFIED_LOCAL, { firstNameMatched: false, localGroup: 'Boston Mensa' }],
      ['a local match that says nothing of the first name', O.VERIFIED_LOCAL, { localGroup: CHAPTER }],
      ['a full match not approved by itself', O.VERIFIED_LOCAL, { firstNameMatched: true }],
    ])('%s is an approver\'s, invited or not: the same silence as while the check runs', async (_what, outcome, extra) => {
      for (const kind of ['joiner', 'invitee'] as const) {
        const running = await signUp(kind);
        const p = await signUp(kind);
        await report(p.id, outcome, extra);
        expect(dump(await m().getMyAccount({}, as(p.token)))).toBe(dump(await m().getMyAccount({}, as(running.token))));
        await expect(retry(p, p.id)).rejects.toMatchObject(ON_FILE);
      }
    });

    it('anything a person decided: a rejection, and an approval', async () => {
      const no = await refused(1);
      await m().rejectSignup({ requestId: no.open }, as('approver'));
      const yes = await refused(1);
      await m().approveSignup({ requestId: yes.open, confirmedWarning: true }, as('approver'));
      for (const p of [no, yes]) {
        expect(await tryOf(p.token)).toBeUndefined();
        await expect(retry(p, p.open)).rejects.toMatchObject(ON_FILE);
        expect(await rows(p.sub)).toHaveLength(1);
      }
      expect((await account(yes.sub))?.status).toBe('member');
    });
  });

  describe('SR-4: enforced here', () => {
    it('refuses another person\'s sign-up, one replaced already, one that does not exist and no id at all, alike, using no try', async () => {
      const p = await refused(2);
      const other = await refused(1);
      const before = [await rows(p.sub), await rows(other.sub)];
      for (const retryOf of [other.open, p.ids[0] as string, '00000000-0000-4000-8000-000000000000', 'x\'; --', '']) {
        await expect(m().submitSignup(details(p.i, { retryOf }), as(p.token)), retryOf).rejects.toMatchObject(ON_FILE);
      }
      expect([await rows(p.sub), await rows(other.sub)]).toEqual(before);
      expect(await tryOf(p.token)).toMatchObject({ triesLeft: 1 });
    });

    it('refuses a person with no sign-up who names someone else\'s, and takes nothing', async () => {
      const other = await refused(1);
      const token = `joiner.${(n += 1)}`;
      await expect(m().submitSignup(details(n, { retryOf: other.open }), as(token))).rejects.toMatchObject(ON_FILE);
      expect(await rows(accountId(`sub-sr-joiner-${n}`))).toEqual([]);
      expect(await account(accountId(`sub-sr-joiner-${n}`))).toBeUndefined();
    });

    it.runIf(officerVerify)('refuses any retry_of on an approved account whose officer tools wait: no name changes, no fresh check is asked for', async () => {
      const p = await refused(1);
      await m().approveSignup({ requestId: p.open, confirmedWarning: true }, as('approver'));
      // The same person, given an officer group since, with the old retry form still open.
      const officer = as(`promoted.${p.i}`);
      expect((await m().getMyAccount({}, officer)).officerTools).toBe(OfficerTools.AWAITING_CHECK);
      const held = async () => (await api.pool.query<Record<string, unknown>>(`SELECT first_name, last_name, recheck_requested_at FROM signup_request WHERE id = $1`, [p.open])).rows;
      for (const retryOf of [p.open, '00000000-0000-4000-8000-000000000000', 'x']) {
        for (const membershipNumber of [String(7000000 + p.i), '']) {
          await expect(m().submitSignup({ firstName: 'Other', lastName: 'Person', membershipNumber, retryOf }, officer), retryOf).rejects.toMatchObject(ON_FILE);
        }
      }
      expect(await held()).toEqual([{ first_name: 'Sam', last_name: 'Madeup', recheck_requested_at: null }]);
      // Without one, the fresh check is theirs to ask for, as before.
      expect((await m().submitSignup({ firstName: 'Sam', lastName: 'Madeup' }, officer)).requestId).toBe(p.open);
    });

    it('uses no try for details it will not take, and leaves the open sign-up as it was', async () => {
      const p = await refused(1);
      const before = await rows(p.sub);
      for (const bad of [{ membershipNumber: '12x' }, { membershipNumber: '' }, { lastName: ' ' }, { firstName: 'a\u0000' }]) {
        expect(await outcomeOf(m().submitSignup(details(p.i, { retryOf: p.open, ...bad }), as(p.token)))).toBe('InvalidArgument');
      }
      expect(await rows(p.sub)).toEqual(before);
      expect((await account(p.sub))?.status).toBe('pending');
      expect(await tryOf(p.token)).toMatchObject({ triesLeft: 2 });
    });

    it('takes one of many at once: the others get the one answer, and one try is used', async () => {
      const p = await refused(1);
      const all = await Promise.all(Array.from({ length: 6 }, () => outcomeOf(retry(p, p.open))));
      expect(all.sort()).toEqual([...Array<string>(5).fill('AlreadyExists'), 'ok']);
      expect((await rows(p.sub)).map((r) => r.decision)).toEqual(['rejected', 'pending']);
      const open = (await rows(p.sub))[1]?.id as string;
      await report(open, O.NOT_FOUND);
      expect(await tryOf(p.token)).toMatchObject({ triesLeft: 1 });
      // On the last try too: never a fourth.
      const last = await retry(p, open);
      await report(last, O.NOT_FOUND);
      expect(await Promise.all([1, 2, 3].map(() => outcomeOf(retry(p, last))))).toEqual(Array<string>(3).fill('AlreadyExists'));
      expect(await rows(p.sub)).toHaveLength(3);
    });

    it('racing an approver, ends in one whole state: approved with no new sign-up, or replaced with the approval refused', async () => {
      for (let round = 0; round < 8; round += 1) {
        const p = await refused(1);
        const calls = [() => outcomeOf(retry(p, p.open)), () => outcomeOf(m().approveSignup({ requestId: p.open, confirmedWarning: true }, as('approver')))];
        if (round % 2 === 1) calls.reverse();
        const got = await Promise.all(calls.map((call) => call()));
        const [sent, approved] = round % 2 === 1 ? got.reverse() : got;
        const decisions = (await rows(p.sub)).map((r) => r.decision);
        const status = (await account(p.sub))?.status;
        if (approved === 'ok') expect([sent, decisions, status]).toEqual(['AlreadyExists', ['approved'], 'member']);
        else expect([sent, approved, decisions, status]).toEqual(['ok', 'FailedPrecondition', ['rejected', 'pending'], 'pending']);
      }
    });

    // A removal and a grant lock the account first, a retry the sign-up first: the database may end one of the two
    // (Aborted), and then nothing of it stands. Whatever order they land in, the person has one open sign-up and the
    // account that goes with it.
    it.each([
      ['a rejection', (p: { open: string; sub: string }) => m().rejectSignup({ requestId: p.open }, as('approver'))],
      ['a removal', (p: { open: string; sub: string }) => m().removeMember({ subject: p.sub }, as('approver'))],
      ['an affiliate grant', (p: { open: string; sub: string }) => m().grantAffiliate({ subject: p.sub }, as('admin'))],
    ])('racing %s, ends in one whole state', async (_what, act) => {
      for (let round = 0; round < 8; round += 1) {
        const p = await refused(1);
        const calls = [() => outcomeOf(retry(p, p.open)), () => outcomeOf(act(p))];
        if (round % 2 === 1) calls.reverse();
        const got = await Promise.all(calls.map((call) => call()));
        const [sent, acted] = round % 2 === 1 ? got.reverse() : got;
        expect(['ok', 'AlreadyExists', 'Aborted']).toContain(sent);
        expect(['ok', 'FailedPrecondition', 'NotFound', 'Aborted']).toContain(acted);
        const all = await rows(p.sub);
        const open = all.filter((r) => r.reopened_by_sub === null);
        expect(open).toHaveLength(1);
        expect(all).toHaveLength(sent === 'ok' ? 2 : 1);
        const status = { pending: 'pending', rejected: 'removed', approved: 'affiliate' }[open[0]?.decision as 'pending' | 'rejected' | 'approved'];
        expect((await account(p.sub))?.status, `${sent} ${acted}`).toBe(status);
        // Never both undone: one of the two always stands.
        expect([sent, acted]).toContain('ok');
      }
    });
  });

  describe('SR-5: the verifier', () => {
    it('is given the new sign-up like any other and the old one never again; the claim is released; a late report is refused', async () => {
      const p = await refused(1);
      let nextCursor = '';
      for (;;) {
        const page = await v().listReleasedClaims({ after: nextCursor }, as('verifier'));
        if (page.nextCursor === nextCursor) break;
        nextCursor = page.nextCursor;
      }
      const second = await retry(p, p.open);
      const pending = [];
      for (;;) {
        const page = (await v().listPendingVerifications({}, as('verifier'))).pending;
        pending.push(...page);
        if (page.length < 10) break;
        for (const other of page) if (other.requestId !== second) await report(other.requestId, O.ERROR);
        if (page.some((r) => r.requestId === second)) break;
      }
      expect(pending.find((r) => r.requestId === second)).toMatchObject({ membershipNumber: String(7000000 + p.i), lastName: 'Madeup', email: `${p.sub}@example.org` });
      expect(pending.map((r) => r.requestId)).not.toContain(p.id);
      const released = (await v().listReleasedClaims({ after: nextCursor }, as('verifier'))).released;
      expect(released.map((r) => [r.requestId, r.kind])).toEqual([
        [p.id, ClaimReleaseKind.REJECTED],
        [p.id, ClaimReleaseKind.REOPENED],
      ]);

      const before = await rows(p.sub);
      for (const outcome of [O.VERIFIED_LOCAL, O.ERROR, O.EMAIL_MISMATCH]) {
        await expect(report(p.id, outcome, { firstNameMatched: true, localGroup: CHAPTER })).rejects.toMatchObject({ code: Code.FailedPrecondition });
      }
      // The very report that landed, sent again: OK as the contract says, and nothing changes.
      await report(p.id, O.NOT_FOUND);
      expect(await rows(p.sub)).toEqual(before);
      expect((await account(p.sub))?.status).toBe('pending');
    });

    it('frees only the person\'s own claim', async () => {
      const other = await refused(1);
      const p = await refused(1);
      await retry(p, p.open);
      const { rows: freed } = await api.pool.query(`SELECT 1 FROM signup_claim_release WHERE request_id = $1`, [other.open]);
      expect(freed).toEqual([]);
      expect(await tryOf(other.token)).toMatchObject({ requestId: other.open, triesLeft: 2 });
    });

    it.runIf(officerVerify)('approves a corrected, invited sign-up by its report, as a first one, and the tools of an officer open', async () => {
      const p = await refused(2, 'officer');
      expect((await account(p.sub))?.route).toBe('invite');
      const third = await retry(p, p.open);
      expect((await m().getMyAccount({}, as(p.token))).officerTools).toBe(OfficerTools.AWAITING_CHECK);
      await report(third, O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER });
      const mine = await m().getMyAccount({}, as(p.token));
      expect(mine.account?.status).toBe(MemberStatus.MEMBER);
      expect(mine.officerTools).toBe(OfficerTools.OPEN);
      expect(mine.signupTry).toBeUndefined();
    });
  });

  describe('SR-6: the approvers and the records', () => {
    it('lists one open sign-up per person, with its try, and never a replaced one, in any list', async () => {
      const p = await refused(2);
      const first = p.ids[0] as string;
      const mine = (await m().listSignupRequests({}, as('approver'))).requests.filter((r) => p.ids.includes(r.requestId));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ requestId: p.open, tryNumber: 2, triesAllowed: 3 });
      expect((await m().listRejectedSignups({}, as('admin'))).requests.map((r) => r.requestId)).not.toContain(first);
      expect((await m().listSignupRecords({}, as('admin'))).records.map((r) => r.requestId)).not.toContain(first);
      expect((await m().getSignupRequest({ requestId: first }, as('approver'))).decision).toBe(SignupDecision.UNSPECIFIED);
      await expect(m().reopenSignup({ requestId: first }, as('admin'))).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(m().approveSignup({ requestId: first, confirmedWarning: true }, as('approver'))).rejects.toMatchObject({ code: Code.FailedPrecondition });

      // Decided by an officer now: their decision is listed, the replaced try still is not.
      await m().rejectSignup({ requestId: p.open }, as('approver'));
      expect((await m().listRejectedSignups({}, as('admin'))).requests.map((r) => r.requestId)).toContain(p.open);
      const records = (await m().listSignupRecords({}, as('admin'))).records.map((r) => r.requestId);
      expect(records).toContain(p.open);
      expect(records).not.toContain(first);
    });

    it('still shows an officer\'s own rejection, reopened, in the records', async () => {
      const p = await refused(1);
      await m().rejectSignup({ requestId: p.open }, as('approver'));
      await m().reopenSignup({ requestId: p.open }, as('approver'));
      expect((await m().listSignupRecords({}, as('admin'))).records.find((r) => r.requestId === p.open)?.decision).toBe(SignupDecision.REOPENED);
      expect((await m().getSignupRequest({ requestId: p.open }, as('approver'))).decision).toBe(SignupDecision.REOPENED);
    });

    it('shows another person\'s duplicate claim on a replaced try as closed, with no name', async () => {
      const p = await refused(1);
      await retry(p, p.open);
      const later = await signUp();
      await report(later.id, O.DUPLICATE_CLAIM, { conflictingRequestId: p.open });
      const claim = (await m().listSignupRequests({}, as('approver'))).requests.find((r) => r.requestId === later.id)?.earlierClaim;
      expect(claim).toMatchObject({ closed: true, displayName: '', firstName: '', lastName: '', membershipNumber: '' });
    });

    it('erases the replaced tries with the person', async () => {
      const p = await refused(3);
      await m().rejectSignup({ requestId: p.open }, as('approver'));
      expect(await m().eraseSignup({ requestId: p.open }, as('admin'))).toMatchObject({ erased: 3 });
      const { rows: left } = await api.pool.query<{ held: number }>(
        `SELECT num_nonnulls(display_name, email, first_name, last_name, membership_number) AS held FROM signup_request WHERE sub = $1`,
        [p.sub],
      );
      expect(left.map((r) => r.held)).toEqual([0, 0, 0]);
    });

    it('audits every step in fixed words: no name, no number, no note', async () => {
      const p = await refused(1);
      const second = await retry(p, p.open);
      const plain = { note: null, payload: {} };
      expect((await audits(p.id)).slice(-1)).toEqual([{ action: 'retry_close', actor_kind: 'system', actor_sub: ACTOR, from_state: 'pending', to_state: 'retried', ...plain }]);
      expect(await audits(p.sub)).toEqual([{ action: 'retry_close', actor_kind: 'system', actor_sub: ACTOR, from_state: 'pending', to_state: null, ...plain }]);
      expect(await audits(second)).toEqual([{ action: 'signup_retry', actor_kind: 'user', actor_sub: p.sub, from_state: null, to_state: 'try_2', ...plain }]);
    });
  });

  it('SR-9: a site from before the retry sends no retry_of, and is answered as before, using no try', async () => {
    const p = await refused(1);
    await expect(m().submitSignup(details(p.i), as(p.token))).rejects.toMatchObject(ON_FILE);
    expect(await tryOf(p.token)).toMatchObject({ requestId: p.open, triesLeft: 2 });
  });

  it('logs no number, through every call above', () => {
    expect(JSON.stringify(api.logs)).not.toMatch(/\b70000\d\d\b/);
  });
});
