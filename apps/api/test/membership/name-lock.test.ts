// NAME-LOCK (SR-7), as NAME-FREE leaves it: the names do not change while a check of them is asked for or held,
// or its answer would vouch for names it never saw. NAME-FREE (the owner, 12-22: "Once confirmed, they can change
// it since they may go by a different name"): names the check confirmed are the member's to change again, by
// UpdateMyProfile and in the details sent for a fresh check, and a change touches nothing the check said, nor the
// account, nor any officer power. OFFICER_VERIFY off: all as before (SR-8).
// Every name and number here is made up.
import { Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { LocalGroupStanding, MemberStatus, MembershipService, NameLock, OfficerCheck, OfficerTools } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, startApi, givenToChecker } from '../helpers/api.js';
import { APP, APP_PW, live, urlFor } from '../helpers/pg.js';
import { type Seeded, numberFor, seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const NEW = { firstName: 'Other', lastName: 'Person' };
const BEING_CHECKED = 'a membership check of your names is not finished: they cannot be changed until it is';
const verifier: TokenVerifier = {
  verify: (token) => {
    const [kind, n] = token.split('.');
    const site = (subject: string, groups: string[]): VerifiedToken => ({ client: 'site', subject, groups, scopes: [], name: 'Pat Madeup', email: 'pat@example.org' });
    if (token === 'verifier') return Promise.resolve({ client: 'verifier', subject: 'svc-nwfl-verifier', groups: [], scopes: ['membership.verify'] });
    if (token === 'approver') return Promise.resolve(site('sub-nl-approver', ['nwfl-officers', 'nwfl-membership-approvers']));
    if (kind === 'officer') return Promise.resolve(site(`sub-nl-${n}`, ['nwfl-members', 'nwfl-officers']));
    if (kind === 'member') return Promise.resolve(site(`sub-nl-${n}`, ['nwfl-members']));
    return Promise.reject(new Error('unknown token'));
  },
};
const as = (token: string): { headers: Record<string, string> } => ({ headers: { authorization: `Bearer ${token}` } });

describe.skipIf(!live)('NAME-LOCK', () => {
  let on: Api;
  let off: Api;
  let n = 0;

  beforeAll(async () => {
    on = await startApi('nwfl_nl_on', { verifier, officerVerify: true });
    off = await startApi('nwfl_nl_off', { verifier });
    await seedAccount(on.pool, { sub: 'sub-nl-approver', route: 'invite', check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    await on?.close();
    await off?.close();
  });

  /** An approved account, its check as given; Pat Madeup, a number of their own (seedAccount). */
  const seeded = async (api: Api, check: NonNullable<Seeded['check']>, status: Seeded['status'] = 'member') => {
    const i = (n += 1);
    await seedAccount(api.pool, { sub: `sub-nl-${i}`, status, check });
    const id = (await api.pool.query<{ id: string }>(`SELECT id FROM signup_request WHERE sub = $1`, [`sub-nl-${i}`])).rows[0]?.id as string;
    return { id, sub: `sub-nl-${i}`, member: `member.${i}`, officer: `officer.${i}` };
  };
  const m = (api: Api) => api.client(MembershipService);
  const profile = async (api: Api, token: string) => (await m(api).getMyAccount({}, as(token))).profile;
  const report = async (requestId: string, outcome: O, extra = {}) => {
    await givenToChecker(on, requestId);
    return on.client(MembershipVerifierService).reportVerification({ requestId, outcome, ...extra }, as('verifier'));
  };

  describe('switched on', () => {
    /** What a name change must leave as it was: the check's answers, the account and the standing it gives. */
    const kept = async (id: string) =>
      (
        await on.pool.query<Record<string, unknown>>(
          `SELECT s.verification, s.verified_on::text AS verified_on, s.first_name_matched, s.local_group, s.membership_number, s.decision,
             a.status, a.route, a.verified_on::text AS account_verified_on, a.approved_by_sub, a.affiliate_granted_by_sub
           FROM signup_request s JOIN member_account a ON a.sub = s.sub WHERE s.id = $1`,
          [id],
        )
      ).rows[0];

    it.each<[string, NonNullable<Seeded['check']>, Seeded['status']]>([
      ['a chapter member', { localGroup: CHAPTER }, 'member'],
      ['a guest', { verification: 'verified_other_group', localGroup: 'Boston Mensa' }, 'member'],
      ['an email mismatch an approver confirmed', { verification: 'email_mismatch', localGroup: CHAPTER }, 'member'],
      ['an affiliate', { verification: 'verified_other_group', localGroup: 'Boston Mensa' }, 'affiliate'],
      ['a lapsed member', { localGroup: CHAPTER }, 'lapsed'],
    ])('NAME-FREE: lets %s change the names the check confirmed, touching nothing else', async (_who, check, status) => {
      const p = await seeded(on, check, status);
      expect(await profile(on, p.member)).toMatchObject({ nameLock: NameLock.UNSPECIFIED });
      const before = await kept(p.id);
      const account = (await m(on).getMyAccount({}, as(p.member))).account;
      await m(on).updateMyProfile(NEW, as(p.member));
      expect(await profile(on, p.member)).toMatchObject({ ...NEW, membershipNumber: numberFor(p.sub), nameLock: NameLock.UNSPECIFIED });
      expect(await kept(p.id)).toEqual(before);
      expect((await m(on).getMyAccount({}, as(p.member))).account).toEqual(account);
      expect((await on.pool.query(`SELECT 1 FROM audit_event WHERE subject_id = $1 AND action = 'profile_update'`, [p.id])).rowCount).toBe(1);
    });

    it('NAME-FREE: an officer the check confirmed in the chapter changes their names and keeps their tools open', async () => {
      const p = await seeded(on, { localGroup: CHAPTER });
      const before = await m(on).getMyAccount({}, as(p.officer));
      expect(before).toMatchObject({ officerTools: OfficerTools.OPEN, account: { status: MemberStatus.MEMBER, localGroupStanding: LocalGroupStanding.CHAPTER } });
      const row = await kept(p.id);
      await m(on).updateMyProfile(NEW, as(p.officer));
      const after = await m(on).getMyAccount({}, as(p.officer));
      expect(after).toMatchObject({ officerTools: OfficerTools.OPEN, officerCheck: OfficerCheck.UNSPECIFIED, account: before.account, profile: { ...NEW, nameLock: NameLock.UNSPECIFIED } });
      expect(await kept(p.id)).toEqual(row);
    });

    it('NAME-FREE: a guest the check confirmed, whose tools wait for a grant, changes their names and still waits for the grant only', async () => {
      const p = await seeded(on, { verification: 'verified_other_group', localGroup: 'Boston Mensa' });
      expect((await m(on).getMyAccount({}, as(p.officer))).officerCheck).toBe(OfficerCheck.NEEDS_GRANT);
      const row = await kept(p.id);
      await m(on).updateMyProfile(NEW, as(p.officer));
      expect(await m(on).getMyAccount({}, as(p.officer))).toMatchObject({ officerTools: OfficerTools.AWAITING_CHECK, officerCheck: OfficerCheck.NEEDS_GRANT, profile: NEW });
      expect(await kept(p.id)).toEqual(row);
    });

    it.each<[string, NonNullable<Seeded['check']>]>([
      ['a person not found', { verification: 'not_found' }],
      ['an unchecked one', { verification: 'unchecked' }],
      ['one whose check failed', { verification: 'error' }],
      ['a first name that did not match', { localGroup: CHAPTER, firstNameMatched: false }],
      ['a first name the check did not speak of', { localGroup: CHAPTER, firstNameMatched: null }],
    ])('leaves the form to %s, approved on an approver\'s word', async (_who, check) => {
      const p = await seeded(on, check);
      expect(await profile(on, p.member)).toMatchObject({ nameLock: NameLock.UNSPECIFIED });
      await m(on).updateMyProfile(NEW, as(p.member));
      expect(await profile(on, p.member)).toMatchObject(NEW);
    });

    it('NAME-FREE: takes changed names, confirmed before, in the details sent again for a fresh check', async () => {
      // Confirmed in full but with no group reported: the tools wait, and a fresh check is theirs to ask for.
      const p = await seeded(on, { localGroup: null });
      expect((await m(on).getMyAccount({}, as(p.officer))).officerCheck).toBe(OfficerCheck.CONFIRM_DETAILS);
      expect((await m(on).submitSignup(NEW, as(p.officer))).requestId).toBe(p.id);
      expect(await m(on).getMyAccount({}, as(p.officer))).toMatchObject({ officerCheck: OfficerCheck.RUNNING, profile: { ...NEW, nameLock: NameLock.BEING_CHECKED } });
      // And while that check runs, the names wait.
      await expect(m(on).updateMyProfile({ firstName: 'Pat', lastName: 'Madeup' }, as(p.officer))).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: BEING_CHECKED });
    });

    it('holds the names while a fresh check of them runs, and while an approver has its answer', async () => {
      const p = await seeded(on, { verification: 'not_found' });
      await m(on).submitSignup({ firstName: 'Pat', lastName: 'Right' }, as(p.officer));
      expect(await profile(on, p.officer)).toMatchObject({ nameLock: NameLock.BEING_CHECKED });
      await expect(m(on).updateMyProfile(NEW, as(p.officer))).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: BEING_CHECKED });
      await report(p.id, O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER });
      await expect(m(on).updateMyProfile(NEW, as(p.officer))).rejects.toMatchObject({ rawMessage: BEING_CHECKED });
      await m(on).approveSignup({ requestId: p.id, confirmedWarning: true }, as('approver'));
      // NAME-FREE: settled, the confirmed names are the member's again.
      expect(await profile(on, p.officer)).toMatchObject({ firstName: 'Pat', lastName: 'Right', nameLock: NameLock.UNSPECIFIED });
    });

    it('refuses a change that waited behind a request for a fresh check: the names being checked stay', async () => {
      const p = await seeded(on, { verification: 'not_found' });
      const other = new pg.Client({ connectionString: urlFor(APP, APP_PW, on.db) });
      await other.connect();
      try {
        const { rows } = await other.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`);
        await other.query('BEGIN');
        await other.query(`UPDATE signup_request SET first_name = 'Asked', last_name = 'Right', recheck_requested_at = now() WHERE id = $1`, [p.id]);
        const change = m(on).updateMyProfile(NEW, as(p.member)).then(
          () => 'changed',
          (error: unknown) => (error as { rawMessage?: string }).rawMessage,
        );
        // Until the change really waits on that row.
        await expect.poll(async () => (await on.pool.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))`, [rows[0]?.pid])).rowCount, { timeout: 10_000, interval: 20 }).toBe(1);
        await other.query('COMMIT');
        expect(await change).toBe(BEING_CHECKED);
      } finally {
        await other.end();
      }
      expect(await profile(on, p.member)).toMatchObject({ firstName: 'Asked', lastName: 'Right', nameLock: NameLock.BEING_CHECKED });
    });

    it('gives the form back when the fresh check does not confirm them', async () => {
      const p = await seeded(on, { verification: 'not_found' });
      await m(on).submitSignup({ firstName: 'Pat', lastName: 'Wrong' }, as(p.officer));
      await report(p.id, O.NOT_FOUND);
      await m(on).updateMyProfile(NEW, as(p.officer));
      expect(await profile(on, p.officer)).toMatchObject({ ...NEW, nameLock: NameLock.UNSPECIFIED });
    });

    it('never vouches for names the check did not see, when a change races the check\'s answer', async () => {
      // NAME-FREE: a change that lands after the answer is the member's own, made after confirmation; one before it
      // is refused. Either way the check's answers stand for the names it was sent.
      for (let round = 0; round < 6; round += 1) {
        const p = await seeded(on, { verification: 'not_found' });
        await m(on).submitSignup({ firstName: 'Pat', lastName: 'Right' }, as(p.officer));
        const [, change] = await Promise.allSettled([report(p.id, O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER }), m(on).updateMyProfile(NEW, as(p.officer))]);
        const names = await profile(on, p.officer);
        expect(change.status === 'fulfilled' ? { firstName: names?.firstName, lastName: names?.lastName } : { firstName: 'Pat', lastName: 'Right' }).toEqual(
          change.status === 'fulfilled' ? NEW : { firstName: names?.firstName, lastName: names?.lastName },
        );
        expect(await kept(p.id)).toMatchObject({ verification: 'verified_local', first_name_matched: true, local_group: CHAPTER });
      }
    });
  });

  it('switched off, a member the check confirmed still changes their names, as before', async () => {
    const p = await seeded(off, { localGroup: CHAPTER });
    expect(await profile(off, p.member)).toMatchObject({ nameLock: NameLock.UNSPECIFIED });
    await m(off).updateMyProfile(NEW, as(p.member));
    expect(await profile(off, p.member)).toMatchObject(NEW);
  });
});
