// A person whose account ended signs up again with the same sign-in (0051):
//   WHO      a member whose record was erased, one who was removed, an affiliate by a grant alone, somebody not approved
//            whose record was erased. Anybody else with a sign-up on file: refused as before.
//   HOW      a new sign-up with new details and three tries, decided by an approver, never by the check alone.
//   KEPT     nothing erased comes back; the card gives the dates and the decision; a new sign-up that is not approved
//            keeps what was typed, and can be reopened.
//   HELD     a return is membership only: the officer tools stay off until the Admin gives them back, for this return
//            alone.
//   NUMBER   free after the end; taken again only by an approval.
// With the officer check on and off. Every person and number is made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { MemberStatus, MembershipService, OfficerCheck, OfficerTools, SignupDecision, SignupTryState, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { ClaimReleaseKind, MembershipVerifierService, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, PEOPLE, as, seenOf, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const FULL = { outcome: O.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true };
const ADMIN = as('admin-token');
const APPROVER = as('approver-token');
const VERIFIER = as('verifier-token');

describe.skipIf(!live).each([['on', true], ['off', false]] as const)('signing up again after an account ended (officer check %s)', (which, officerVerify) => {
  let api: Api;
  let n = 0;
  const m = (): Client<typeof MembershipService> => api.client(MembershipService);
  const v = (): Client<typeof MembershipVerifierService> => api.client(MembershipVerifierService);
  const code = async (call: Promise<unknown>): Promise<string> => call.then(() => 'ok', (error: unknown) => Code[ConnectError.from(error).code]);
  interface Person { id: string; sub: string; token: string; me: ReturnType<typeof as>; number: string; last: string }

  const person = (groups = ['nwfl-users']): Omit<Person, 'id'> => {
    n += 1;
    const token = `again-${which}-${n}-token`;
    const who: VerifiedToken = { client: 'site', subject: `00000000-0000-4000-${officerVerify ? '8' : '9'}100-${String(n).padStart(12, '0')}`, groups, scopes: [], name: `Again Sample ${n}`, email: `again${n}@example.org` };
    PEOPLE[token] = who;
    return { sub: who.subject, token, me: as(token), number: String(440_000_000 + n), last: `Before${n}` };
  };
  const send = async (p: Omit<Person, 'id'>, lastName = p.last, membershipNumber = p.number, retryOf = '') =>
    (await m().submitSignup({ firstName: 'Ann', lastName, membershipNumber, retryOf }, p.me)).requestId;
  const signUp = async (groups?: string[]): Promise<Person> => {
    const p = person(groups);
    return { ...p, id: await send(p) };
  };
  const report = (id: string, more: object = FULL) => v().reportVerification({ requestId: id, ...more }, VERIFIER);
  const card = async (id: string, who = APPROVER) => (await m().listSignupRequests({}, who)).requests.find((r) => r.requestId === id);
  const approve = async (id: string, more: { seen?: string } = {}) => m().approveSignup({ requestId: id, confirmedWarning: true, seen: await seenOf(api, id), ...more }, APPROVER);
  const mine = (p: Omit<Person, 'id'>) => m().getMyAccount({}, p.me);
  const row = async (id: string) =>
    (await api.pool.query<{ decision: string; closed: boolean; last: string | null; number: string | null }>(`SELECT decision, reopened_at IS NOT NULL AS closed, last_name AS last, membership_number AS number FROM signup_request WHERE id = $1`, [id])).rows[0];
  const audits = async (...ids: string[]) => (await api.pool.query<{ action: string }>(`SELECT action FROM audit_event WHERE subject_id = ANY ($1) ORDER BY id`, [ids])).rows.map((r) => r.action);
  const member = async (groups?: string[]): Promise<Person> => {
    const p = await signUp(groups);
    await report(p.id);
    if ((await row(p.id))?.decision === 'pending') await approve(p.id);
    return p;
  };
  const erased = async (groups?: string[]): Promise<Person> => {
    const p = await member(groups);
    await m().eraseSignup({ requestId: p.id }, ADMIN);
    return p;
  };
  const removed = async (): Promise<Person> => {
    const p = await member();
    await m().removeMember({ subject: p.sub }, APPROVER);
    return p;
  };
  const granted = async (): Promise<Person> => {
    const p = person();
    await m().grantAffiliate({ subject: p.sub }, ADMIN);
    await m().removeMember({ subject: p.sub }, ADMIN);
    return { ...p, id: '' };
  };
  const refusedThenErased = async (): Promise<Person> => {
    const p = await signUp();
    await m().rejectSignup({ requestId: p.id }, APPROVER);
    await m().eraseSignup({ requestId: p.id }, ADMIN);
    return p;
  };
  const ENDED: Array<[string, () => Promise<Person>]> = [['erased', () => erased()], ['removed', removed], ['granted, then removed', granted], ['not approved, then erased', refusedThenErased]];

  beforeAll(async () => {
    api = await startApi(`nwfl_again_${which}`, { officerVerify });
    for (const sub of ['sub-admin', 'sub-approver']) await seedAccount(api.pool, { sub, check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith(`again-${which}-`))) delete PEOPLE[token];
    await api?.close();
  });

  describe('WHO', () => {
    it.each(ENDED)('%s: is told they may, signs up, waits, is approved with new details', async (_what, end) => {
      const p = await end();
      expect(await mine(p)).toMatchObject({ maySignUpAgain: true, account: { status: MemberStatus.REMOVED } });
      const id = await send(p, 'After');
      expect(id).not.toBe(p.id);
      const waits = await mine(p);
      expect(waits).toMatchObject({ maySignUpAgain: false, account: { status: MemberStatus.PENDING } });
      expect(waits.account?.verifiedOn).toBeUndefined();
      expect(waits.profile).toBeUndefined();
      await report(id);
      expect(await row(id)).toMatchObject({ decision: 'pending', last: 'After' });
      expect(await code(approve(id))).toBe('ok');
      expect(await mine(p)).toMatchObject({ account: { status: MemberStatus.MEMBER }, profile: { lastName: 'After', membershipNumber: p.number } });
    });

    it('an account opened with no sign-up, then removed, is told apart from a sign-up that was not approved: it keeps the day it was verified', async () => {
      const affiliate = await granted();
      const invited = person();
      await seedAccount(api.pool, { sub: invited.sub });
      await m().removeMember({ subject: invited.sub }, APPROVER);
      const refused = await signUp();
      await m().rejectSignup({ requestId: refused.id }, APPROVER);
      await m().eraseSignup({ requestId: refused.id }, ADMIN);
      for (const [p, verified] of [[affiliate, true], [invited, true], [refused, false]] as const) {
        const { account, maySignUpAgain } = await mine(p);
        expect([account?.status, account?.verifiedOn !== undefined, maySignUpAgain]).toEqual([MemberStatus.REMOVED, verified, true]);
      }
    });

    it('nobody else: a member, one who waits, one not approved, one who has come back', async () => {
      const waits = await signUp();
      const refused = await signUp();
      await m().rejectSignup({ requestId: refused.id }, APPROVER);
      const back = await erased();
      await send(back);
      for (const p of [await member(), waits, refused, back]) {
        expect((await mine(p)).maySignUpAgain).toBe(false);
        expect(await code(send(p))).toBe('AlreadyExists');
      }
      // The one not approved still has the officer's way.
      expect(await code(m().reopenSignup({ requestId: refused.id }, ADMIN))).toBe('ok');
      expect(await code(send(refused))).toBe('ok');
    });

    it('a sign-up that is not accepted leaves the ended account as it was', async () => {
      const p = await erased();
      const before = [await row(p.id), await audits(p.id, p.sub)];
      expect(await code(send(p, '', p.number))).toBe('InvalidArgument');
      expect(await code(send(p, 'After', 'abc'))).toBe('InvalidArgument');
      expect([await row(p.id), await audits(p.id, p.sub)]).toEqual(before);
      expect((await mine(p)).maySignUpAgain).toBe(true);
    });

    it('twice at once: one sign-up, and the other call is told there is one', async () => {
      for (let i = 0; i < 10; i += 1) {
        const p = await erased();
        expect((await Promise.all([code(send(p)), code(send(p)), code(send(p))])).sort()).toEqual(['AlreadyExists', 'AlreadyExists', 'ok']);
        const { rows } = await api.pool.query(`SELECT 1 FROM signup_request WHERE sub = $1 AND reopened_at IS NULL`, [p.sub]);
        expect(rows).toHaveLength(1);
      }
    });

    it('again after each end: a second account that ended opens the way once more', async () => {
      const p = await erased();
      for (const end of ['erase', 'remove'] as const) {
        const id = await send(p);
        await report(id);
        await approve(id);
        await (end === 'erase' ? m().eraseSignup({ requestId: id }, ADMIN) : m().removeMember({ subject: p.sub }, APPROVER));
        expect((await mine(p)).maySignUpAgain).toBe(true);
      }
      expect(await code(send(p))).toBe('ok');
    });
  });

  describe('HOW', () => {
    it('an approver decides, never the check: its answer is kept', async () => {
      const p = await erased(['nwfl-users', 'nwfl-invited']);
      const id = await send(p, 'After');
      expect(await code(report(id))).toBe('ok');
      expect(await row(id)).toMatchObject({ decision: 'pending' });
      expect(await card(id)).toMatchObject({ verification: Verification.VERIFIED_LOCAL });
      expect((await mine(p)).account?.status).toBe(MemberStatus.PENDING);
      expect(await code(approve(id))).toBe('ok');
    });

    it('three tries, counted from one; an earlier try keeps its details', async () => {
      const p = await erased();
      let id = await send(p, 'First');
      for (const last of ['Second', 'Third']) {
        await report(id, { outcome: O.NOT_FOUND });
        expect((await mine(p)).signupTry?.state).toBe(SignupTryState.NOT_CONFIRMED);
        const next = await send(p, last, p.number, id);
        expect((await row(id))?.last).not.toBeNull();
        id = next;
      }
      expect(await card(id)).toMatchObject({ tryNumber: 3, earlierAccount: { approved: true } });
      await report(id, { outcome: O.NOT_FOUND });
      expect((await mine(p)).signupTry?.state).toBe(SignupTryState.NO_TRIES_LEFT);
    });

    it('an old answer about the earlier sign-up is refused, and changes nothing on the new one', async () => {
      const p = await signUp();
      await api.pool.query(`UPDATE signup_request SET created_at = created_at - interval '25 hours' WHERE id = $1`, [p.id]);
      await approve(p.id);
      await m().eraseSignup({ requestId: p.id }, ADMIN);
      const id = await send(p);
      expect(await code(report(p.id, { outcome: O.NOT_FOUND }))).toBe('FailedPrecondition');
      // One that speaks of the first name, which was erased, is no answer to it at all.
      expect(await code(report(p.id))).toBe(officerVerify ? 'InvalidArgument' : 'FailedPrecondition');
      expect(await card(id)).toMatchObject({ verification: Verification.UNCHECKED });
    });

    it("beside an erasure and an approver's removal at once: nothing waits for ever, and the person is never left without a way", async () => {
      for (let i = 0; i < 15; i += 1) {
        const p = await member();
        const results = await Promise.all([code(m().eraseSignup({ requestId: p.id }, ADMIN)), code(m().removeMember({ subject: p.sub }, APPROVER)), code(send(p)), code(send(p))]);
        expect(results.join()).not.toMatch(/Aborted|Internal|Unknown/);
        const now = await mine(p);
        // Signed up again before the removal came: that sign-up is then not approved, and an officer can reopen it.
        const reopenable = (await m().listRejectedSignups({}, ADMIN)).requests.some((r) => r.lastName === p.last);
        expect([now.maySignUpAgain, now.account?.status === MemberStatus.PENDING, reopenable].filter(Boolean), results.join()).toHaveLength(1);
      }
    }, 60_000);
  });

  describe('KEPT', () => {
    it('the card gives the dates and the decision, and nothing that was erased or that the old record still holds', async () => {
      for (const [what, end] of ENDED) {
        const p = await end();
        PEOPLE[p.token] = { ...(PEOPLE[p.token] as VerifiedToken), name: 'New Name', email: 'new-name@example.org' };
        const id = await send(p, 'After', String(450_000_000 + n));
        const shown = await card(id);
        const was = shown?.earlierAccount;
        expect(was, what).toBeDefined();
        expect(was?.approved, what).toBe(what !== 'not approved, then erased');
        expect(was?.decidedAt === undefined, what).toBe(what === 'granted, then removed' || what === 'not approved, then erased');
        expect(was?.endedAt === undefined, what).toBe(what === 'not approved, then erased');
        expect(was?.notApprovedAt === undefined, what).toBe(what !== 'not approved, then erased');
        for (const at of [was?.decidedAt, was?.endedAt, was?.notApprovedAt]) if (at !== undefined) expect(Math.abs(timestampDate(at).getTime() - Date.now())).toBeLessThan(60_000);
        for (const who of [APPROVER, ADMIN]) {
          const all = JSON.stringify(await card(id, who), (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x));
          for (const old of [p.last, p.number, `again${n}@`, 'Again Sample']) expect(all, what).not.toContain(old);
        }
      }
    });

    it('an account that ended is said, though a sign-up since was not approved and erased; and the other way round only the account', async () => {
      const p = await removed();
      const second = await send(p, 'Second');
      await m().rejectSignup({ requestId: second }, APPROVER);
      await m().eraseSignup({ requestId: second }, ADMIN);
      const third = await send(p, 'Third');
      const was = (await card(third))?.earlierAccount;
      expect([was?.approved, was?.decidedAt !== undefined, was?.endedAt !== undefined, was?.notApprovedAt !== undefined]).toEqual([true, true, true, true]);
      await report(third);
      await approve(third);
      await m().removeMember({ subject: p.sub }, APPROVER);
      const last = (await card(await send(p, 'Fourth')))?.earlierAccount;
      expect([last?.approved, last?.notApprovedAt]).toEqual([true, undefined]);
    });

    it('of two accounts that ended the last one is said', async () => {
      const p = await removed();
      const second = await send(p, 'Second');
      await report(second);
      await approve(second);
      const decided = (await api.pool.query<{ at: Date }>(`SELECT decided_at AS at FROM signup_request WHERE id = $1`, [second])).rows[0]?.at;
      await m().removeMember({ subject: p.sub }, APPROVER);
      const was = (await card(await send(p, 'Third')))?.earlierAccount;
      expect(was?.decidedAt && timestampDate(was.decidedAt)).toEqual(decided);
      const ends = (await api.pool.query<{ at: Date }>(`SELECT at FROM audit_event WHERE subject_id = $1 AND action = 'remove' ORDER BY id`, [p.sub])).rows.map((r) => r.at);
      expect(ends).toHaveLength(2);
      expect(was?.endedAt && timestampDate(was.endedAt)).toEqual(ends[1]);
    });

    it('somebody removed while they waited had no account to speak of', async () => {
      const p = await signUp();
      await m().removeMember({ subject: p.sub }, APPROVER);
      await m().eraseSignup({ requestId: p.id }, ADMIN);
      const was = (await card(await send(p)))?.earlierAccount;
      expect([was?.approved, was?.endedAt, was?.notApprovedAt !== undefined]).toEqual([false, undefined, true]);
    });

    it('nothing of the earlier account goes on: the grant and the way they came', async () => {
      const p = await granted();
      const id = await send(p);
      expect((await api.pool.query(`SELECT status, route, affiliate_granted_by_sub AS by, affiliate_granted_at AS at, approved_by_sub AS approved, removed_at AS removed FROM member_account WHERE sub = $1`, [p.sub])).rows).toEqual([{ status: 'pending', route: 'signup', by: null, at: null, approved: null, removed: null }]);
      // With the old grant left, a rejection could not be reopened.
      await m().rejectSignup({ requestId: id }, APPROVER);
      expect(await code(m().reopenSignup({ requestId: id }, ADMIN))).toBe('ok');
    });

    it('on another card a claim whose account ended is closed: no name, and never an approved member', async () => {
      for (const again of [false, true]) {
        const holder = await member();
        const later = person();
        const id = await send(later, 'Later', holder.number);
        await report(id, { outcome: O.DUPLICATE_CLAIM, conflictingRequestId: holder.id });
        expect((await card(id))?.earlierClaim).toMatchObject({ approved: true, closed: false });
        await m().removeMember({ subject: holder.sub }, APPROVER);
        if (again) await send(holder, 'After', String(460_000_000 + n));
        expect((await card(id))?.earlierClaim).toMatchObject({ approved: false, closed: true, displayName: '', email: '' });
      }
    });

    it('a first sign-up says nothing of an earlier account, nor does one reopened by an officer', async () => {
      const p = await signUp();
      expect((await card(p.id))?.earlierAccount).toBeUndefined();
      await m().rejectSignup({ requestId: p.id }, APPROVER);
      await m().reopenSignup({ requestId: p.id }, ADMIN);
      expect((await card(await send(p)))?.earlierAccount).toBeUndefined();
    });

    it('not approved this time: what they typed is kept, the Admin can reopen it, and the next one still says there was an account', async () => {
      const p = await erased();
      const id = await send(p, 'After');
      await m().rejectSignup({ requestId: id }, APPROVER);
      expect(await row(id)).toEqual({ decision: 'rejected', closed: false, last: 'After', number: p.number });
      expect((await mine(p)).maySignUpAgain).toBe(false);
      expect((await m().listRejectedSignups({}, ADMIN)).requests.find((r) => r.requestId === id)).toMatchObject({ lastName: 'After' });
      expect(await code(m().reopenSignup({ requestId: id }, ADMIN))).toBe('ok');
      expect((await card(await send(p)))?.earlierAccount?.approved).toBe(true);
    });

    it('the old record stays closed: its decision and date in the list of a removed one, marked; and the new one is erased with it', async () => {
      const p = await removed();
      const id = await send(p, 'After');
      const records = async () => (await m().listSignupRecords({}, ADMIN)).records;
      expect((await records()).find((r) => r.requestId === p.id)).toMatchObject({ decision: SignupDecision.APPROVED, cameBack: true, accountStatus: MemberStatus.UNSPECIFIED, lastName: '', membershipNumber: '' });
      await report(id);
      await approve(id);
      expect((await records()).find((r) => r.requestId === id)).toMatchObject({ cameBack: false, accountStatus: MemberStatus.MEMBER, accountStatusNow: MemberStatus.UNSPECIFIED });
      // A name changed since belongs to the present record alone.
      await m().updateMyProfile({ firstName: 'Ann', lastName: 'Renamed' }, p.me);
      expect((await records()).filter((r) => [p.id, id].includes(r.requestId)).map((r) => [r.requestId === id, r.earlierNames.length])).toEqual(expect.arrayContaining([[true, 1], [false, 0]]));
      // Erasing the closed one ends the present account: the record says that there is one.
      expect((await records()).find((r) => r.requestId === p.id)).toMatchObject({ accountStatus: MemberStatus.UNSPECIFIED, accountStatusNow: MemberStatus.MEMBER });
      // Each names the other: one erasure takes both.
      const others = async (of: string) => (await records()).find((r) => r.requestId === of)?.otherRecords;
      expect([await others(p.id), await others(id)]).toEqual([[id], [p.id]]);
      expect((await records()).filter((r) => r.otherRecords.length > 0 && ![p.id, id].includes(r.requestId)).every((r) => !r.otherRecords.includes(id))).toBe(true);
      expect(await m().eraseSignup({ requestId: id }, ADMIN)).toMatchObject({ erased: 2, accessEnded: true });
      expect((await records()).filter((r) => [p.id, id].includes(r.requestId))).toEqual([]);
    });

    it('a reopened record says too whether its person is a member now; not while they wait', async () => {
      const p = await signUp();
      await m().rejectSignup({ requestId: p.id }, APPROVER);
      await m().reopenSignup({ requestId: p.id }, ADMIN);
      const now = async () => (await m().listSignupRecords({}, ADMIN)).records.find((r) => r.requestId === p.id)?.accountStatusNow;
      expect(await now()).toBe(MemberStatus.UNSPECIFIED);
      const id = await send(p);
      expect(await now()).toBe(MemberStatus.UNSPECIFIED);
      await report(id);
      await approve(id);
      expect(await now()).toBe(MemberStatus.MEMBER);
      expect(await m().eraseSignup({ requestId: p.id }, ADMIN)).toMatchObject({ erased: 2, accessEnded: true });
    });

    it('is on record as what it is, by the person, with no name or number', async () => {
      const p = await erased();
      const id = await send(p, 'After');
      const { rows } = await api.pool.query<{ subject_id: string; actor_sub: string; from_state: string; to_state: string; note: string | null }>(`SELECT subject_id, actor_sub, from_state, to_state, note FROM audit_event WHERE action = 'sign_up_again' AND subject_id = ANY ($1) ORDER BY id`, [[p.id, p.sub, id]]);
      expect(rows).toEqual([
        { subject_id: p.id, actor_sub: p.sub, from_state: 'approved', to_state: 'closed', note: null },
        { subject_id: p.sub, actor_sub: p.sub, from_state: 'removed', to_state: 'pending', note: null },
      ]);
    });
  });

  describe('HELD', () => {
    const POWERS = ['nwfl-users', 'nwfl-officers', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers', 'nwfl-office-treasurer'];
    const give = (p: Omit<Person, 'id'>, groups: string[]) => void (PEOPLE[p.token] = { ...(PEOPLE[p.token] as VerifiedToken), groups });
    const tools = (p: Omit<Person, 'id'>) => code(m().listSignupRequests({}, p.me));
    const giveBack = (id: string, who = ADMIN) => m().giveOfficerToolsBack({ requestId: id }, who);
    /** Came back and approved by an approver who is not the Admin; the check confirmed everything. */
    const returned = async (p: Person, groups?: string[]): Promise<string> => {
      if (groups) give(p, groups);
      const id = await send(p, 'After');
      await report(id);
      await approve(id);
      return id;
    };
    const held = async (p: Omit<Person, 'id'>, what = '') => {
      expect(await tools(p), what).toBe('PermissionDenied');
      expect(await mine(p), what).toMatchObject({ officerTools: OfficerTools.AWAITING_CHECK, officerCheck: OfficerCheck.HELD, account: { status: MemberStatus.MEMBER } });
    };

    it('a returning officer is a member again, with no officer tools; the Admin gives them back', async () => {
      const p = await removed();
      const id = await returned(p, POWERS);
      await held(p);
      const record = async () => (await m().listSignupRecords({}, ADMIN)).records.find((r) => r.requestId === id);
      expect((await record())?.officerToolsHeld).toBe(true);
      await giveBack(id);
      expect(await tools(p)).toBe('ok');
      expect(await mine(p)).toMatchObject({ officerTools: OfficerTools.OPEN, officerCheck: OfficerCheck.UNSPECIFIED });
      expect((await record())?.officerToolsHeld).toBe(false);
      expect((await api.pool.query(`SELECT actor_sub, from_state, to_state, note FROM audit_event WHERE action = 'give_officer_tools_back' AND subject_id = $1`, [p.sub])).rows).toEqual([{ actor_sub: 'sub-admin', from_state: 'held', to_state: 'open', note: null }]);
    });

    it('held too when the groups are set after the approval', async () => {
      const p = await erased();
      await returned(p);
      expect((await mine(p)).officerTools).toBe(OfficerTools.UNSPECIFIED);
      give(p, POWERS);
      await held(p);
    });

    it('while they wait too, and whatever way the return is approved: a retry, a reopening, other claims rejected with it, another email address on file', async () => {
      const retry = await removed();
      give(retry, POWERS);
      const first = await send(retry, 'After');
      expect(await tools(retry)).toBe('PermissionDenied');
      expect(await mine(retry)).toMatchObject({ officerCheck: OfficerCheck.HELD, account: { status: MemberStatus.PENDING } });
      await report(first, { outcome: O.NOT_FOUND });
      const second = await send(retry, 'After', retry.number, first);
      await report(second);
      await approve(second);
      await held(retry, 'retry');

      const reopened = await removed();
      const refused = await send(reopened, 'After');
      await m().rejectSignup({ requestId: refused }, APPROVER);
      await m().reopenSignup({ requestId: refused }, ADMIN);
      await returned(reopened, POWERS);
      await held(reopened, 'reopened by an officer, a new account row');

      const claimed = await removed();
      give(claimed, POWERS);
      const id = await send(claimed, 'After');
      await send(person(), 'Rival', claimed.number);
      await report(id);
      await m().approveSignup({ requestId: id, seen: await seenOf(api, id), rejectOtherClaims: true }, APPROVER);
      await held(claimed, 'with other claims');

      const mismatch = await removed();
      give(mismatch, POWERS);
      const other = await send(mismatch, 'After');
      await report(other, { ...FULL, outcome: O.EMAIL_MISMATCH });
      expect((await row(other))?.decision).toBe('pending');
      await approve(other);
      await held(mismatch, 'another email address on file');
    });

    it('a second return is held again, though the first was lifted', async () => {
      const p = await removed();
      await giveBack(await returned(p, POWERS));
      expect(await tools(p)).toBe('ok');
      await m().removeMember({ subject: p.sub }, APPROVER);
      await returned(p);
      await held(p);
    });

    it("the Admin's affiliate grant does not give them back", async () => {
      const p = await removed();
      give(p, POWERS);
      const id = await send(p, 'After');
      await report(id, { outcome: O.VERIFIED_OTHER_GROUP, localGroup: 'Synthetic Coast Mensa', firstNameMatched: true });
      await m().grantAffiliate({ subject: p.sub }, ADMIN);
      expect(await tools(p)).toBe('PermissionDenied');
      expect(await mine(p)).toMatchObject({ officerCheck: OfficerCheck.HELD, account: { status: MemberStatus.AFFILIATE } });
      await giveBack(id);
      expect(await tools(p)).toBe('ok');
    });

    it('no fresh check is taken meanwhile: it could not help', async () => {
      const p = await removed();
      const id = await send(p, 'After');
      await report(id, { outcome: O.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: false });
      await approve(id);
      give(p, POWERS);
      expect(await code(m().submitSignup({ firstName: 'Ann', lastName: 'After' }, p.me))).toBe('AlreadyExists');
      await giveBack(id);
      // What the check still wants comes after it, as for anybody.
      if (officerVerify) expect(await mine(p)).toMatchObject({ officerTools: OfficerTools.AWAITING_CHECK, officerCheck: OfficerCheck.CONFIRM_DETAILS });
    });

    it('only the Admin gives them back, never their own, only to a member, only when held, and once', async () => {
      const p = await removed();
      const id = await send(p, 'After');
      expect(await code(giveBack(id))).toBe('FailedPrecondition');
      await report(id);
      await approve(id);
      expect(await code(giveBack(id, APPROVER))).toBe('PermissionDenied');
      give(p, POWERS);
      expect(await code(giveBack(id, p.me))).toBe('PermissionDenied');
      expect(await code(giveBack(p.id))).toBe('FailedPrecondition');
      expect(await code(giveBack('6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f'))).toBe('NotFound');
      expect(await code(giveBack('no-id'))).toBe('InvalidArgument');
      await held(p);
      const never = await member();
      expect(await code(giveBack(never.id))).toBe('FailedPrecondition');
      expect(await code(giveBack(id))).toBe('ok');
      expect(await code(giveBack(id))).toBe('FailedPrecondition');
    });

    it('nobody who never left is held: a first sign-up, one reopened by an officer', async () => {
      const p = await signUp();
      await m().rejectSignup({ requestId: p.id }, APPROVER);
      await m().reopenSignup({ requestId: p.id }, ADMIN);
      await returned(p);
      give(p, POWERS);
      expect(await tools(p)).toBe('ok');
      expect((await m().listSignupRecords({}, ADMIN)).records.filter((r) => r.officerToolsHeld && r.requestId === p.id)).toEqual([]);
    });
  });

  describe('NUMBER', () => {
    it('taken by somebody else meanwhile: the card says so, and it stays theirs', async () => {
      const p = await erased();
      const other = person();
      const theirs = await send(other, 'Other', p.number);
      await report(theirs);
      await approve(theirs);
      const id = await send(p, 'After');
      await report(id);
      expect(await card(id)).toMatchObject({ numberTaken: true });
      expect(await code(approve(id))).toBe('FailedPrecondition');
    });

    it('a new sign-in on the number of a member: refused until the old record is erased, then the old sign-in meets the taken number', async () => {
      const old = await member();
      const fresh = person();
      const id = await send(fresh, 'After', old.number);
      await report(id);
      expect(await code(approve(id))).toBe('FailedPrecondition');
      await m().eraseSignup({ requestId: old.id }, ADMIN);
      expect(await code(approve(id))).toBe('ok');
      expect((await card(await send(old)))?.numberTaken).toBe(true);
    });

    it('its release is told to the checker once, when the account ended', async () => {
      const p = await erased();
      const id = await send(p);
      await m().rejectSignup({ requestId: id }, APPROVER);
      const kinds: Record<string, ClaimReleaseKind[]> = {};
      let after = '';
      for (;;) {
        const page = await v().listReleasedClaims({ after }, VERIFIER);
        for (const r of page.released) (kinds[r.requestId] ??= []).push(r.kind);
        if (page.nextCursor === after) break;
        after = page.nextCursor;
      }
      expect([kinds[p.id], kinds[id]]).toEqual([[ClaimReleaseKind.ACCOUNT_DELETED], [ClaimReleaseKind.REJECTED]]);
    });
  });
});
