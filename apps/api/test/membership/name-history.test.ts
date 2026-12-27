// Earlier names: what is kept, who may read it, and when it is erased.
// Through the API as each person:
//   KEPT     a member's change keeps the names before it, with whether the check had confirmed them; the same names
//            again write no history, no audit row and no change.
//   LIMIT    five changes a day, a fresh check with other names among them, also when they come at once.
//   SEEN     by the Admin and the Membership Officer on the member's record, by no one else on any call; and where two
//            claims on one number are settled, that the name was changed after the check (which name: those two alone).
//   ERASED   with the record, and with the removal of the account.
// The privacy page's sentence is held to this. Every person, name and number is made up.
import { readFileSync } from 'node:fs';
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, PEOPLE, as, dump, startApi, givenToChecker } from '../helpers/api.js';
import { live, url, withClient } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const ADMIN = as('admin-token');
const OFFICER_SEAT = as('approver-token');
const PLAIN_APPROVER = as('nh-approver-token');
const VERIFIER = as('verifier-token');
const PRIVACY_SENTENCE = 'You can correct your name there. If you change it, we keep the earlier one and the date. Of the officers, only the Admin and the Membership Officer can see it.';

const person = (n: number): VerifiedToken => ({ client: 'site', subject: `sub-nh-${n}`, groups: ['nwfl-users'], scopes: [], name: `Signin Sample ${n}`, email: `nh${n}@example.org` });

describe.skipIf(!live)('NAME-HISTORY: the names a member had before', () => {
  let api: Api;
  let membership: Client<typeof MembershipService>;
  let verifier: Client<typeof MembershipVerifierService>;
  let n = 0;

  const code = async (call: Promise<unknown>): Promise<Code | 'ok'> => call.then(() => 'ok' as const, (error: unknown) => ConnectError.from(error).code);
  const audits = async (sub: string): Promise<string[]> => (await api.pool.query<{ action: string }>(`SELECT action FROM audit_event WHERE actor_sub = $1 ORDER BY id`, [sub])).rows.map((r) => r.action);
  const kept = async (sub: string) => (await api.pool.query<{ first: string; last: string; confirmed: boolean }>(`SELECT first_name AS first, last_name AS last, confirmed FROM member_name_history WHERE sub = $1 ORDER BY id DESC`, [sub])).rows;

  /** A made-up person who signed up as `first last`; the check confirmed them in full, and an approver approved. */
  const newMember = async (first: string, last: string, options: { groups?: string[]; matched?: boolean } = {}) => {
    n += 1;
    const token = `nh-${n}-token`;
    const who = { ...person(n), ...(options.groups === undefined ? {} : { groups: options.groups }) };
    PEOPLE[token] = who;
    const me = as(token);
    const number = String(770_000_000 + n);
    const { requestId } = await membership.submitSignup({ firstName: first, lastName: last, membershipNumber: number }, me);
    await verifier.reportVerification({ requestId, outcome: VerificationOutcome.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: options.matched ?? true }, VERIFIER);
    // An invite-route person with a full match is approved by the report itself.
    await membership.approveSignup({ requestId }, OFFICER_SEAT).catch(() => undefined);
    return { me, sub: who.subject, requestId, number, rename: (firstName: string, lastName: string) => membership.updateMyProfile({ firstName, lastName }, me) };
  };
  const memberId = async (sub: string): Promise<string> => (await membership.listMembers({}, ADMIN)).members.find((m) => m.subject === sub)?.id as string;
  const shown = (names: { firstName: string; lastName: string; confirmedByCheck: boolean }[]) => names.map((e) => [e.firstName, e.lastName, e.confirmedByCheck]);

  beforeAll(async () => {
    PEOPLE['nh-approver-token'] = { client: 'site', subject: 'sub-nh-approver', groups: ['nwfl-members', 'nwfl-membership-approvers'], scopes: [] };
    api = await startApi('nwfl_name_history', { officerVerify: true });
    membership = api.client(MembershipService);
    verifier = api.client(MembershipVerifierService);
    // With the officer check on, a power needs member standing with a full check.
    for (const sub of ['sub-admin', 'sub-approver', 'sub-nh-approver']) await seedAccount(api.pool, { sub, check: { localGroup: CHAPTER } });
  });

  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith('nh-'))) delete PEOPLE[token];
    await api?.close();
  });

  describe('KEPT', () => {
    it('keeps the names before each change, and which of them the check had confirmed', async () => {
      const m = await newMember('Ann', 'Realname');
      await m.rename('Zed', 'Realname');
      await m.rename('Zed', 'Zero');
      expect(await kept(m.sub)).toEqual([
        { first: 'Zed', last: 'Realname', confirmed: false },
        { first: 'Ann', last: 'Realname', confirmed: true },
      ]);
      expect((await audits(m.sub)).filter((a) => a === 'profile_update')).toHaveLength(2);
      expect(dump(api.logs)).not.toMatch(/Realname|Zero/);
    });

    it('the same names again, spaces around them or not, change nothing: no history, no audit row', async () => {
      const m = await newMember('Ann', 'Samename');
      const before = await audits(m.sub);
      await m.rename('Ann', 'Samename');
      await m.rename('  Ann ', ' Samename ');
      expect(await kept(m.sub)).toEqual([]);
      expect(await audits(m.sub)).toEqual(before);
    });

    it('no name of the change is in the audit log', async () => {
      const m = await newMember('Ann', 'Auditless');
      await m.rename('Zed', 'Auditmore');
      const { rows } = await api.pool.query(`SELECT to_jsonb(a)::text AS row FROM audit_event a`);
      expect(dump(rows)).not.toMatch(/Auditless|Auditmore/);
    });
  });

  describe('LIMIT', () => {
    it('five changes a day, then a plain refusal; the same names are still taken, and another person is not held', async () => {
      const m = await newMember('Ann', 'Limit');
      for (let i = 1; i <= 5; i += 1) await m.rename(`Name${i}`, 'Limit');
      expect(await code(m.rename('Name6', 'Limit'))).toBe(Code.ResourceExhausted);
      expect(await code(m.rename('Name5', 'Limit'))).toBe('ok');
      expect((await membership.getMyAccount({}, m.me)).profile?.firstName).toBe('Name5');
      expect(await kept(m.sub)).toHaveLength(5);
      const other = await newMember('Bea', 'Limit');
      expect(await code(other.rename('Bee', 'Limit'))).toBe('ok');
    });

    it('holds when ten changes come at once', async () => {
      const m = await newMember('Ann', 'Race');
      const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => code(m.rename(`Race${i}`, 'Race'))));
      expect(answers.filter((a) => a === 'ok')).toHaveLength(5);
      expect(answers.filter((a) => a === Code.ResourceExhausted)).toHaveLength(5);
      expect(await kept(m.sub)).toHaveLength(5);
    });

    // The two sides of the group's midnight: at any hour, one of them is in another day by UTC.
    it("a minute before the group's midnight is yesterday, a minute after it is today, whatever the day is by UTC", async () => {
      const target = new URL(url as string);
      target.pathname = `/${api.db}`;
      for (const [side, outcome] of [['- interval \'1 minute\'', 'ok'], ['+ interval \'1 minute\'', Code.ResourceExhausted]] as const) {
        const m = await newMember('Ann', 'Midnight');
        for (let i = 1; i <= 5; i += 1) await m.rename(`Name${i}`, 'Midnight');
        await withClient(target.toString(), (root) =>
          root.query(`UPDATE member_name_history SET changed_at = date_trunc('day', now() AT TIME ZONE 'America/Chicago') AT TIME ZONE 'America/Chicago' ${side} WHERE sub = $1`, [m.sub]),
        );
        expect(await code(m.rename('Name6', 'Midnight')), side).toBe(outcome);
      }
    });

    it("yesterday's changes do not count: the day is the group's own", async () => {
      const m = await newMember('Ann', 'Yesterday');
      for (let i = 1; i <= 5; i += 1) await m.rename(`Name${i}`, 'Yesterday');
      const target = new URL(url as string);
      target.pathname = `/${api.db}`;
      await withClient(target.toString(), (root) => root.query(`UPDATE member_name_history SET changed_at = changed_at - interval '1 day' WHERE sub = $1`, [m.sub]));
      expect(await code(m.rename('Name6', 'Yesterday'))).toBe('ok');
    });

    it('a fresh check with other names counts as a change; with the same names it is taken', async () => {
      const m = await newMember('Ann', 'Fresh', { groups: ['nwfl-users', 'nwfl-officers'], matched: false });
      await api.pool.query(`UPDATE signup_request SET decision = 'approved', decided_at = now(), decided_by_sub = 'sub-approver' WHERE id = $1 AND decision = 'pending'`, [m.requestId]);
      await api.pool.query(`UPDATE member_account SET status = 'member', approved_by_sub = 'sub-approver', approved_at = now(), verified_on = '2026-10-01' WHERE sub = $1`, [m.sub]);
      for (let i = 1; i <= 5; i += 1) await m.rename(`Name${i}`, 'Fresh');
      const ask = (firstName: string) => code(membership.submitSignup({ firstName, lastName: 'Fresh', membershipNumber: '' }, m.me));
      expect(await ask('Name6')).toBe(Code.ResourceExhausted);
      expect((await membership.getMyAccount({}, m.me)).profile?.firstName).toBe('Name5');
      expect(await ask('Name5')).toBe('ok');
      expect(await kept(m.sub)).toHaveLength(5);
    });
  });

  describe('SEEN', () => {
    let m: Awaited<ReturnType<typeof newMember>>;
    let id: string;
    beforeAll(async () => {
      m = await newMember('Ann', 'Seenbefore');
      await m.rename('Zed', 'Seenbefore');
      await m.rename('Zed', 'Seenafter');
      id = await memberId(m.sub);
    });

    it('by the Admin and the Membership Officer, on the member: newest first, dated, the confirmed one marked', async () => {
      for (const reader of [ADMIN, OFFICER_SEAT]) {
        const { profile, earlierNames } = await membership.getMember({ id }, reader);
        expect(profile?.lastName).toBe('Seenafter');
        expect(shown(earlierNames)).toEqual([['Zed', 'Seenbefore', false], ['Ann', 'Seenbefore', true]]);
        expect(earlierNames.every((e) => Math.abs(Number(e.changedAt?.seconds) * 1000 - Date.now()) < 600_000)).toBe(true);
      }
    });

    it("by the Admin in the member records; none for a member who never changed it", async () => {
      const still = await newMember('Bea', 'Unchanged');
      const { records } = await membership.listSignupRecords({}, ADMIN);
      expect(shown(records.find((r) => r.requestId === m.requestId)?.earlierNames ?? [])).toEqual([['Zed', 'Seenbefore', false], ['Ann', 'Seenbefore', true]]);
      expect(records.find((r) => r.requestId === still.requestId)?.earlierNames).toEqual([]);
    });

    it('by no one else: not a plain approver, an officer, the Webmaster, a member, nor the member themselves', async () => {
      const plain = await membership.getMember({ id }, PLAIN_APPROVER);
      expect(plain.member?.subject).toBe(m.sub);
      expect(plain.earlierNames).toEqual([]);
      const calls = (who: { headers: Record<string, string> }) => [
        membership.getMember({ id }, who), membership.listMembers({}, who), membership.listSignupRequests({}, who), membership.listSignupRecords({}, who),
        membership.listRejectedSignups({}, who), membership.getMyAccount({}, who), membership.getSignupRequest({ requestId: m.requestId }, who),
      ];
      for (const who of [PLAIN_APPROVER, as('officer-token'), as('webmaster-token'), as('member-token'), VERIFIER, m.me]) {
        const answers = await Promise.allSettled(calls(who));
        expect(dump(answers.map((a) => (a.status === 'fulfilled' ? a.value : String(a.reason))))).not.toContain('Seenbefore');
      }
      // The search does see it, where it is.
      expect(dump(await membership.getMember({ id }, ADMIN))).toContain('Seenbefore');
    });

    describe('where two claims on one number are settled', () => {
      const claim = async (earlier: { requestId: string; number: string }) => {
        n += 1;
        const token = `nh-${n}-token`;
        PEOPLE[token] = person(n);
        const { requestId } = await membership.submitSignup({ firstName: 'Ann', lastName: 'Claimant', membershipNumber: earlier.number }, as(token));
        await verifier.reportVerification({ requestId, outcome: VerificationOutcome.DUPLICATE_CLAIM, conflictingRequestId: earlier.requestId }, VERIFIER);
        const read = async (who: { headers: Record<string, string> }) => {
          const found = (await membership.listSignupRequests({}, who)).requests.find((r) => r.requestId === requestId)?.earlierClaim;
          return [found?.firstName, found?.lastName, found?.nameChangedAfterCheck, found?.confirmedFirstName, found?.confirmedLastName];
        };
        return { read };
      };

      it('says that the earlier name was changed after the check, and to the two roles which name was confirmed', async () => {
        const { read } = await claim(m);
        for (const who of [ADMIN, OFFICER_SEAT]) expect(await read(who)).toEqual(['Zed', 'Seenafter', true, 'Ann', 'Seenbefore']);
        expect(await read(PLAIN_APPROVER)).toEqual(['Zed', 'Seenafter', true, '', '']);
      });

      it('says nothing for a name never changed, one changed back, or one the check never confirmed', async () => {
        const never = await newMember('Bea', 'Never');
        const back = await newMember('Cat', 'Back');
        await back.rename('Kit', 'Back');
        await back.rename('Cat', 'Back');
        const unconfirmed = await newMember('Dee', 'Unmatched', { matched: false });
        await unconfirmed.rename('Dot', 'Unmatched');
        for (const earlier of [never, back, unconfirmed]) expect((await (await claim(earlier)).read(ADMIN)).slice(2)).toEqual([false, '', '']);
      });

      it('says nothing of a name a later check refused: not after the person left it, nor while it is on file', async () => {
        const refused = await newMember('Fay', 'Refused');
        await refused.rename('Fern', 'Refused');
        await refused.rename('Fay', 'Refused');
        // A fresh check about the confirmed name, answered as the verifier's report does (service.ts, verifier.ts).
        await api.pool.query(`UPDATE signup_request SET recheck_requested_at = now() WHERE id = $1`, [refused.requestId]);
        await api.pool.query(`INSERT INTO audit_event (actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id) VALUES ('user', $1, '{}', 'recheck_requested', 'signup_request', $2)`, [refused.sub, refused.requestId]);
        await givenToChecker(api, refused.requestId);
        await verifier.reportVerification({ requestId: refused.requestId, outcome: VerificationOutcome.NOT_FOUND }, VERIFIER);
        const { read } = await claim(refused);
        expect((await read(ADMIN)).slice(2)).toEqual([false, '', '']);
        await refused.rename('Flo', 'Refused');
        expect((await read(ADMIN)).slice(2)).toEqual([false, '', '']);
      });

      it('names no one once the earlier claim is erased', async () => {
        const gone = await newMember('Gil', 'Gonebefore');
        await gone.rename('Gus', 'Goneafter');
        const { read } = await claim(gone);
        await membership.eraseSignup({ requestId: gone.requestId }, ADMIN);
        expect(await read(ADMIN)).toEqual(['', '', false, '', '']);
      });
    });
  });

  describe('ERASED', () => {
    let m: Awaited<ReturnType<typeof newMember>>;
    const anywhere = async (value: string): Promise<string[]> => {
      const { rows } = await api.pool.query<{ t: string }>(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND has_table_privilege(format('%I.%I', table_schema, table_name), 'SELECT')`);
      const found: string[] = [];
      for (const { t } of rows) if ((await api.pool.query(`SELECT 1 FROM "${t}" x WHERE to_jsonb(x)::text LIKE '%' || $1 || '%' LIMIT 1`, [value])).rows.length > 0) found.push(t);
      return found;
    };
    beforeEach(async () => {
      m = await newMember('Eve', `Erasebefore${n}`);
      await m.rename('Eva', `Eraseafter${n}`);
      expect(await anywhere('Erasebefore')).toEqual(['member_name_history']);
    });

    it('by EraseSignup', async () => {
      await membership.eraseSignup({ requestId: m.requestId }, ADMIN);
      expect([await anywhere('Erasebefore'), await anywhere('Eraseafter')]).toEqual([[], []]);
    });

    it('by RemoveMember', async () => {
      await membership.removeMember({ subject: m.sub }, PLAIN_APPROVER);
      expect([await anywhere('Erasebefore'), await anywhere('Eraseafter')]).toEqual([[], []]);
    });
  });

  it('AFTER: a removed person has no earlier names, nor when they sign up again, and the audit still tells, without a name, that the account existed', async () => {
    const m = await newMember('Gail', 'Goneafter');
    await m.rename('Gale', 'Goneafter');
    await membership.removeMember({ subject: m.sub }, PLAIN_APPROVER);
    expect(await kept(m.sub)).toEqual([]);
    // Signed up again with the same sign-in, they start with none.
    await membership.submitSignup({ firstName: 'Gale', lastName: 'Goneafter', membershipNumber: m.number }, m.me);
    expect(await kept(m.sub)).toEqual([]);
    const { rows } = await api.pool.query<{ action: string }>(`SELECT action, to_jsonb(a)::text AS whole FROM audit_event a WHERE subject_id IN ($1, $2) ORDER BY id`, [m.sub, m.requestId]);
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['signup', 'profile_update', 'remove']));
    expect(JSON.stringify(rows)).not.toMatch(/Gail|Gale|Goneafter/);
  });

  it('the privacy page says so', () => {
    const page = readFileSync(new URL('../../../web/src/pages/privacy.astro', import.meta.url), 'utf8');
    expect(page.replace(/\s+/g, ' ')).toContain(PRIVACY_SENTENCE);
  });
});
