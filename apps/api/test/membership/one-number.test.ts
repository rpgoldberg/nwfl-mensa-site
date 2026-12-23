// At most one approved person holds a membership number (0050; the database's side is test/migrations/one-number-0050):
//   CARDS     each waiting sign-up shows every other claim on its number: who, whether approved, what the check said.
//   APPROVE   refused while another holds the number, whatever is sent; with others waiting, only when they are
//             rejected in the same step.
//   OTHER WAYS a grant, a correction, a check's report that approves, a reopened sign-up.
//   AT ONCE   two decisions on one number: one person approved, and none waits for ever.
// With the officer check on and off. Every person and number is made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { CorrectionReason, MemberStatus, MembershipService, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, PEOPLE, as, givenToChecker, seenOf, startApi } from '../helpers/api.js';
import { APP, APP_PW, live, urlFor } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const FULL = { outcome: O.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true };
const ADMIN = as('admin-token');
const APPROVER = as('approver-token');
const VERIFIER = as('verifier-token');
const TAKEN = 'another member holds this membership number: that account is removed or its number corrected first';

describe.skipIf(!live).each([['on', true], ['off', false]] as const)('one number, one member (officer check %s)', (which, officerVerify) => {
  let api: Api;
  let n = 0;
  const m = (): Client<typeof MembershipService> => api.client(MembershipService);
  const v = (): Client<typeof MembershipVerifierService> => api.client(MembershipVerifierService);
  const code = async (call: Promise<unknown>): Promise<string> => call.then(() => 'ok', (error: unknown) => Code[ConnectError.from(error).code]);
  interface Person { id: string; sub: string; me: ReturnType<typeof as>; name: string }

  const newNumber = (): string => String(330_000_000 + (n += 1));
  const signUp = async (number: string, groups = ['nwfl-users']): Promise<Person> => {
    n += 1;
    const token = `on-${which}-${n}-token`;
    const who: VerifiedToken = { client: 'site', subject: `00000000-0000-4000-${officerVerify ? 'a' : 'b'}000-${String(n).padStart(12, '0')}`, groups, scopes: [], name: `Number Sample ${n}`, email: `number${n}@example.org` };
    PEOPLE[token] = who;
    const { requestId: id } = await m().submitSignup({ firstName: 'Ann', lastName: `Claim${n}`, membershipNumber: number }, as(token));
    return { id, sub: who.subject, me: as(token), name: who.name as string };
  };
  const report = (p: Person, more: object = FULL) => v().reportVerification({ requestId: p.id, ...more }, VERIFIER);
  const card = async (p: Person, who = APPROVER) => (await m().listSignupRequests({}, who)).requests.find((r) => r.requestId === p.id);
  const approve = async (p: Person, more: { rejectOtherClaims?: boolean; confirmedWarning?: boolean; seen?: string } = {}) =>
    m().approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(api, p.id), ...more }, APPROVER);
  const state = async (p: Person) =>
    (await api.pool.query<{ s: string }>(`SELECT s.decision || '/' || coalesce(a.status, 'none') AS s FROM signup_request s LEFT JOIN member_account a ON a.sub = s.sub WHERE s.id = $1`, [p.id])).rows[0]?.s;
  const audits = async (p: Person) => (await api.pool.query<{ action: string }>(`SELECT action FROM audit_event WHERE subject_id IN ($1, $2) ORDER BY id`, [p.id, p.sub])).rows.map((r) => r.action);
  /** An approved holder of the number and a later claim on it, both confirmed by the check. */
  const heldAndLater = async () => {
    const number = newNumber();
    const holder = await signUp(number);
    await report(holder);
    await approve(holder);
    const later = await signUp(`00${number}`);
    await report(later, { outcome: O.DUPLICATE_CLAIM, conflictingRequestId: holder.id });
    return { number, holder, later };
  };

  /** Runs with a connection of its own beside the API's, given back whatever happens. */
  const beside = async <T>(run: (client: pg.Client) => Promise<T>): Promise<T> => {
    const client = new pg.Client({ connectionString: urlFor(APP, APP_PW, api.db) });
    await client.connect();
    try {
      return await run(client);
    } finally {
      await client.end();
    }
  };
  /** Until a call of the API waits for a lock another connection holds. */
  const untilItWaits = () =>
    expect.poll(async () => (await api.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]?.n, { timeout: 10_000 }).toBeGreaterThan(0);
  /** A claim written and approved past the service: what another decision, not seen by this one, leaves. */
  const approvedBeside = async (client: Pick<pg.Client, 'query'>, number: string): Promise<void> => {
    n += 1;
    await client.query(`INSERT INTO signup_request (sub, display_name, email, last_name, membership_number, decision, decided_at, decided_by_sub) VALUES ($1, 'Beside Sample', 'beside@example.org', 'Sample', $2, 'approved', now(), 'sub-approver')`, [`sub-beside-${which}-${n}`, number]);
  };

  beforeAll(async () => {
    api = await startApi(`nwfl_one_${which}`, { officerVerify });
    for (const sub of ['sub-admin', 'sub-approver']) await seedAccount(api.pool, { sub, check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith(`on-${which}-`))) delete PEOPLE[token];
    await api?.close();
  });

  describe('CARDS', () => {
    it('both cards show the other claim, with what the check said of it; an approval shows on the one that still waits', async () => {
      const number = newNumber();
      const [first, second] = [await signUp(number), await signUp(`0${number}`)];
      expect(await card(first)).toMatchObject({ numberTaken: false, otherClaims: [{ displayName: second.name, membershipNumber: `0${number}`, verification: Verification.UNCHECKED, approved: false }] });
      const before = await seenOf(api, second.id);
      await report(first);
      // The answer on the earlier claim is on the later card, and so in its digest.
      expect(await card(second)).toMatchObject({ otherClaims: [{ displayName: first.name, email: PEOPLE[Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === first.sub) as string]?.email, verification: Verification.VERIFIED_LOCAL, verifiedOn: { year: 2026, month: 10, day: 22 } }] });
      expect(await seenOf(api, second.id)).not.toBe(before);
      expect(await code(approve(second, { rejectOtherClaims: true, seen: before }))).toBe('Aborted');
      // Named by the check, it is the earlier claim, and not listed twice.
      await report(second, { outcome: O.DUPLICATE_CLAIM, conflictingRequestId: first.id });
      expect(await card(second)).toMatchObject({ earlierClaim: { displayName: first.name, verification: Verification.VERIFIED_LOCAL, approved: false }, otherClaims: [] });
      const third = await signUp(number);
      expect((await card(second))?.otherClaims.map((c) => c.displayName)).toEqual([third.name]);
    });

    it('a number another holds is said to be taken; a claim with another number, or one that was rejected, is not shown', async () => {
      const { holder, later } = await heldAndLater();
      expect(await card(later)).toMatchObject({ numberTaken: true, earlierClaim: { displayName: holder.name, approved: true } });
      const number = newNumber();
      const [gone, alone] = [await signUp(number), await signUp(number)];
      await signUp(`1${number}`);
      await m().rejectSignup({ requestId: gone.id }, APPROVER);
      expect(await card(alone)).toMatchObject({ numberTaken: false, otherClaims: [] });
    });

    it('tells the people themselves nothing of each other', async () => {
      const { later } = await heldAndLater();
      const plain = await signUp(newNumber());
      await report(plain, { outcome: O.NOT_FOUND });
      const answer = async (p: Person) => JSON.stringify(await m().getMyAccount({}, p.me), (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x)).replaceAll(p.id, 'ID');
      expect(await answer(later)).toBe(await answer(plain));
    });
  });

  describe('APPROVE', () => {
    it('is refused while another holds the number, whatever is sent; nothing is written, and it names no one', async () => {
      const { holder, later } = await heldAndLater();
      const before = [await state(holder), await state(later), await audits(later)];
      for (const more of [{}, { rejectOtherClaims: true }, { seen: '' }, { seen: '', rejectOtherClaims: true }]) {
        await expect(approve(later, more)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: TAKEN });
      }
      expect([await state(holder), await state(later), await audits(later)]).toEqual(before);
    });

    it('is taken once the holder is removed, erased, or their number corrected', async () => {
      for (const settle of [
        (holder: Person) => m().removeMember({ subject: holder.sub }, APPROVER),
        (holder: Person) => m().eraseSignup({ requestId: holder.id }, ADMIN),
        (holder: Person) => m().correctMembershipNumber({ requestId: holder.id, membershipNumber: newNumber(), reason: CorrectionReason.TYPED_WRONG }, ADMIN),
      ]) {
        const { holder, later } = await heldAndLater();
        await settle(holder);
        expect((await card(later))?.numberTaken).toBe(false);
        expect(await code(approve(later))).toBe('ok');
      }
    });

    it.each(['earlier', 'later'] as const)('with another waiting, the %s one is approved only when the other is rejected with it, on a card that showed it', async (one) => {
      const number = newNumber();
      const [first, second] = [await signUp(number), await signUp(number)];
      await report(first);
      await report(second, { outcome: O.DUPLICATE_CLAIM, conflictingRequestId: first.id });
      const [taken, other] = one === 'earlier' ? [first, second] : [second, first];
      for (const more of [{}, { seen: '' }, { seen: '', rejectOtherClaims: true }]) expect(await code(approve(taken, more)), JSON.stringify(more)).toBe('FailedPrecondition');
      expect([await state(taken), await state(other)]).toEqual(['pending/pending', 'pending/pending']);
      // The box about the others stands for the one about the duplicate claim.
      expect(await code(approve(taken, { rejectOtherClaims: true, confirmedWarning: false }))).toBe('ok');
      expect([await state(taken), await state(other)]).toEqual(['approved/member', 'rejected/removed']);
      expect((await audits(other)).slice(-3)).toEqual(['reject', 'reject_same_number', 'reject']);
      expect((await m().getMyAccount({}, other.me)).account?.status).toBe(MemberStatus.REMOVED);
      // Rejected, not erased: the Admin or the Membership Officer may open it again.
      expect(await code(m().reopenSignup({ requestId: other.id }, ADMIN))).toBe('ok');
      const again = await m().submitSignup({ firstName: 'Ann', lastName: 'Again', membershipNumber: number }, other.me);
      expect((await card({ ...other, id: again.requestId }))?.numberTaken).toBe(true);
    });

    it('rejects every other claim, not only the one the check named; the box about them is no word on another warning', async () => {
      const number = newNumber();
      const people = [await signUp(number), await signUp(number), await signUp(`0${number}`)] as const;
      for (const p of people) await report(p, { outcome: O.NOT_FOUND });
      expect(await code(approve(people[1], { rejectOtherClaims: true, confirmedWarning: false }))).toBe('FailedPrecondition');
      expect(await code(approve(people[1], { rejectOtherClaims: true }))).toBe('ok');
      expect([await state(people[0]), await state(people[1]), await state(people[2])]).toEqual(['rejected/removed', 'approved/member', 'rejected/removed']);
    });

    it('rejects only the claims that were on the card: one that came after the page was opened stops it, and is on the next card', async () => {
      const number = newNumber();
      const [first, second] = [await signUp(number), await signUp(number)];
      for (const p of [first, second]) await report(p);
      const seen = await seenOf(api, first.id);
      const third = await signUp(`0${number}`);
      expect(await code(approve(first, { rejectOtherClaims: true, seen }))).toBe('Aborted');
      for (const p of [first, second, third]) expect([await state(p), (await audits(p)).includes('reject')]).toEqual(['pending/pending', false]);
      expect((await card(first))?.otherClaims.map((c) => c.displayName).sort()).toEqual([second.name, third.name].sort());
      expect(await code(approve(first, { rejectOtherClaims: true }))).toBe('ok');
      expect([await state(second), await state(third)]).toEqual(['rejected/removed', 'rejected/removed']);
    });

    it('the same when the new claim comes while the approval already runs', async () => {
      const number = newNumber();
      const [first, second] = [await signUp(number), await signUp(number)];
      for (const p of [first, second]) await report(p);
      const seen = await seenOf(api, first.id);
      const [answer, third] = await beside(async (client) => {
        await client.query('BEGIN');
        await client.query('SELECT 1 FROM signup_request WHERE id = $1 FOR UPDATE', [first.id]);
        const running = code(approve(first, { rejectOtherClaims: true, seen }));
        await untilItWaits();
        const late = await signUp(number);
        await client.query('COMMIT');
        return [await running, late] as const;
      });
      expect(answer).toBe('Aborted');
      for (const p of [first, second, third]) expect(await state(p)).toBe('pending/pending');
    });

    it('rejects nothing but open sign-ups on this number: not a decided one, not another number', async () => {
      const number = newNumber();
      const [gone, reopened, other] = [await signUp(number), await signUp(number), await signUp(`1${number}`)];
      for (const p of [gone, reopened]) await m().rejectSignup({ requestId: p.id }, APPROVER);
      await m().reopenSignup({ requestId: reopened.id }, ADMIN);
      const [one, waiting] = [await signUp(number), await signUp(number)];
      await report(one);
      const before = await Promise.all([gone, reopened, other].map(async (p) => [await state(p), await audits(p)]));
      expect(await code(approve(one, { rejectOtherClaims: true }))).toBe('ok');
      expect(await state(waiting)).toBe('rejected/removed');
      expect(await Promise.all([gone, reopened, other].map(async (p) => [await state(p), await audits(p)]))).toEqual(before);
    });

    it("the approver's own claim among the others stops the whole step", async () => {
      const number = newNumber();
      // With the officer check on, an approver whose own sign-up waits has no tools at all; off, this rule alone stops them.
      const mine = await signUp(number, ['nwfl-users', 'nwfl-membership-approvers']);
      const [one, other] = [await signUp(number), await signUp(number)];
      await report(one);
      const seen = await seenOf(api, one.id);
      const answer = await m().approveSignup({ requestId: one.id, seen, confirmedWarning: true, rejectOtherClaims: true }, mine.me).then(() => undefined, (error: unknown) => ConnectError.from(error));
      expect(answer?.code).toBe(Code.PermissionDenied);
      if (!officerVerify) expect(answer?.rawMessage).toBe('no one decides a claim on their own membership number');
      expect(await state(mine)).toBe('pending/pending');
      expect([await state(one), await state(other)]).toEqual(['pending/pending', 'pending/pending']);
    });

    it.runIf(officerVerify)('a member whose fresh check runs, or waits for an approver, is never rejected in that step; nor does settling theirs reject anyone', async () => {
      const number = newNumber();
      const holder = await signUp(number);
      await report(holder, { ...FULL, firstNameMatched: false });
      await approve(holder);
      const token = Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === holder.sub) as string;
      PEOPLE[token] = { ...(PEOPLE[token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
      const later = await signUp(number);
      await report(later);
      const refused = async (): Promise<void> => {
        await expect(approve(later, { rejectOtherClaims: true })).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: TAKEN });
        expect([await state(holder), await state(later)]).toEqual(['approved/member', 'pending/pending']);
      };
      await m().submitSignup({ firstName: 'Ann', lastName: 'Fresh' }, holder.me);
      await refused();
      await givenToChecker(api, holder.id);
      await report(holder, { outcome: O.EMAIL_MISMATCH, localGroup: CHAPTER, firstNameMatched: true });
      await refused();
      expect(await code(approve(holder, { rejectOtherClaims: true }))).toBe('ok');
      expect([await state(holder), await state(later)]).toEqual(['approved/member', 'pending/pending']);
    });

    it('nobody decides a claim on a number they claim or hold themselves', async () => {
      const number = newNumber();
      const mine = await signUp(number);
      await report(mine);
      await approve(mine);
      const token = Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === mine.sub) as string;
      PEOPLE[token] = { ...(PEOPLE[token] as VerifiedToken), groups: ['nwfl-members', 'nwfl-membership-approvers'] };
      const rival = await signUp(number);
      await report(rival);
      const seen = await seenOf(api, rival.id, mine.me);
      expect(await code(m().approveSignup({ requestId: rival.id, seen }, mine.me))).toBe('PermissionDenied');
      expect(await code(m().rejectSignup({ requestId: rival.id }, mine.me))).toBe('PermissionDenied');
      expect(await code(m().removeMember({ subject: rival.sub }, mine.me))).toBe('PermissionDenied');
      expect(await state(rival)).toBe('pending/pending');
      expect(await code(m().rejectSignup({ requestId: rival.id }, APPROVER))).toBe('ok');
    });
  });

  describe('OTHER WAYS', () => {
    it('a grant is refused while another holds the number, or claims it', async () => {
      const { later } = await heldAndLater();
      expect(await code(m().grantAffiliate({ subject: later.sub }, ADMIN))).toBe('FailedPrecondition');
      const number = newNumber();
      const [one, other] = [await signUp(number), await signUp(number)];
      await report(one, { outcome: O.VERIFIED_OTHER_GROUP, localGroup: 'Synthetic Coast Mensa' });
      expect(await code(m().grantAffiliate({ subject: one.sub }, ADMIN))).toBe('FailedPrecondition');
      await m().rejectSignup({ requestId: other.id }, APPROVER);
      expect(await code(m().grantAffiliate({ subject: one.sub }, ADMIN))).toBe('ok');
      expect(await state(one)).toBe('approved/affiliate');
    });

    it.runIf(officerVerify)('a full match of an invited person whose number is taken is kept, answered OK, and not approved; free again, it is an approver\'s', async () => {
      const { number, holder } = await heldAndLater();
      const invited = await signUp(number, ['nwfl-users', 'nwfl-invited']);
      const waiting = await signUp(newNumber(), ['nwfl-users', 'nwfl-invited']);
      for (let i = 0; i < 2; i += 1) expect(await code(report(invited))).toBe('ok');
      expect(await state(invited)).toBe('pending/pending');
      expect(await card(invited)).toMatchObject({ verification: Verification.VERIFIED_LOCAL, numberTaken: true });
      // They read what anyone whose check still runs reads.
      const answer = async (p: Person) => JSON.stringify(await m().getMyAccount({}, p.me), (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x));
      expect(await answer(invited)).toBe(await answer(waiting));
      await m().removeMember({ subject: holder.sub }, APPROVER);
      for (const p of await othersWaiting(invited)) await m().rejectSignup({ requestId: p }, APPROVER);
      expect(await code(approve(invited))).toBe('ok');
    });
    const othersWaiting = async (p: Person) =>
      (await api.pool.query<{ id: string }>(`SELECT c.id FROM signup_request c JOIN signup_request s ON s.id = $1 AND c.id <> s.id AND ltrim(c.membership_number, '0') = ltrim(s.membership_number, '0') WHERE c.decision = 'pending'`, [p.id])).rows.map((r) => r.id);

    it('a correction takes no number that is held or claimed, in any spelling', async () => {
      const { number } = await heldAndLater();
      const other = await signUp(newNumber());
      await report(other);
      await approve(other);
      expect(await code(m().correctMembershipNumber({ requestId: other.id, membershipNumber: `000${number}`, reason: CorrectionReason.TYPED_WRONG }, ADMIN))).toBe('AlreadyExists');
    });

    it.runIf(officerVerify)('a fresh check takes the number on file in any spelling, and keeps it as it was typed first', async () => {
      const number = newNumber();
      const p = await signUp(`0${number}`);
      await report(p, { ...FULL, firstNameMatched: false });
      await approve(p);
      const token = Object.keys(PEOPLE).find((t) => PEOPLE[t]?.subject === p.sub) as string;
      PEOPLE[token] = { ...(PEOPLE[token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
      const ask = (membershipNumber: string) => m().submitSignup({ firstName: 'Ann', lastName: 'Claim', membershipNumber }, p.me);
      expect(await code(ask(`1${number}`))).toBe('InvalidArgument');
      expect(await code(ask(number))).toBe('ok');
      expect((await api.pool.query<{ n: string }>(`SELECT membership_number AS n FROM signup_request WHERE id = $1`, [p.id])).rows).toEqual([{ n: `0${number}` }]);
    });

    it('a number is typed with digits, spaces and dashes only, and stored as its digits', async () => {
      for (const number of ['A1234567', '1234567B', '１２３４５６７']) expect(await code(signUp(number)), number).toBe('InvalidArgument');
      const number = newNumber();
      const spaced = await signUp(` ${number.slice(0, 3)} ${number.slice(3, 6)}-${number.slice(6)} `);
      expect((await card(spaced))?.membershipNumber).toBe(number);
    });
  });

  describe('AT ONCE', () => {
    it('a decision does not wait for a report that names the earlier claim: it needs that sign-up only to exist', async () => {
      const number = newNumber();
      const [earlier, later] = [await signUp(number), await signUp(number)];
      await report(earlier);
      await report(later);
      await beside(async (client) => {
        await client.query('BEGIN');
        // What the report's foreign key takes on the earlier sign-up.
        await client.query('SELECT 1 FROM signup_request WHERE id = $1 FOR KEY SHARE', [earlier.id]);
        const decided = code(approve(earlier, { rejectOtherClaims: true }));
        const first = await Promise.race([decided, new Promise((resolve) => setTimeout(() => resolve('waits'), 3000))]);
        await client.query('COMMIT');
        await decided;
        expect(first).toBe('ok');
      });
    });

    it.each(['approve the earlier', 'approve the later', 'reject the earlier'] as const)('%s, beside the report that the number was claimed before, 40 times: neither is told to try again for a lock', async (what) => {
      for (let i = 0; i < 40; i += 1) {
        const number = newNumber();
        const [earlier, later] = [await signUp(number), await signUp(number)];
        await report(earlier);
        await api.pool.query(`UPDATE signup_request SET created_at = created_at - interval '25 hours' WHERE id = $1`, [later.id]);
        const one = what === 'approve the later' ? later : earlier;
        const seen = await seenOf(api, one.id);
        const decide = () => (what === 'reject the earlier' ? m().rejectSignup({ requestId: one.id, seen }, APPROVER) : approve(one, { seen, rejectOtherClaims: true })).then(() => 'ok', (error: unknown) => ConnectError.from(error).rawMessage);
        const answer = () => report(later, { outcome: O.DUPLICATE_CLAIM, conflictingRequestId: earlier.id }).then(() => 'ok', (error: unknown) => ConnectError.from(error).rawMessage);
        const said = i % 2 === 0 ? await Promise.all([decide(), answer()]) : await Promise.all([answer(), decide()]);
        expect(said).not.toContain('conflict, try again');
        const { rows } = await api.pool.query<{ held: number }>(`SELECT count(*)::int AS held FROM signup_request WHERE decision = 'approved' AND membership_number = $1`, [number]);
        expect(rows[0]?.held).toBeLessThanOrEqual(1);
      }
    }, 120_000);

    it('a grant beside the reopening or the removal of the same person not approved before: no deadlock', async () => {
      for (let i = 0; i < 30; i += 1) {
        const p = await signUp(newNumber());
        await m().rejectSignup({ requestId: p.id }, APPROVER);
        const said = await Promise.all([m().grantAffiliate({ subject: p.sub }, ADMIN), i % 2 === 0 ? m().reopenSignup({ requestId: p.id }, ADMIN) : m().removeMember({ subject: p.sub }, APPROVER)].map((call) => (call as Promise<unknown>).then(() => 'ok', (error: unknown) => ConnectError.from(error).rawMessage)));
        expect(said).not.toContain('conflict, try again');
      }
    }, 60_000);

    // An approval this one cannot see when it looks, on a page from before the digest: the database refuses.
    it.each(['trigger', 'index'] as const)('refused by the %s, the words are those of the service', async (by) => {
      const number = newNumber();
      const one = await signUp(number);
      await report(one);
      const error = await beside(async (client) => {
        await client.query('BEGIN');
        if (by === 'trigger') await client.query('SELECT 1 FROM signup_request WHERE id = $1 FOR UPDATE', [one.id]);
        else await approvedBeside(client, number);
        const answer = approve(one, { seen: '' }).then(() => undefined, (error: unknown) => ConnectError.from(error));
        await untilItWaits();
        if (by === 'trigger') await approvedBeside(api.pool, number);
        await client.query('COMMIT');
        return answer;
      });
      expect([error?.code, error?.rawMessage]).toEqual([Code.FailedPrecondition, TAKEN]);
      expect(await state(one)).toBe('pending/pending');
    });

    it.runIf(officerVerify)("the check's report that would approve, beside an approval it cannot see: kept, answered OK, not approved", async () => {
      const number = newNumber();
      const invited = await signUp(number, ['nwfl-users', 'nwfl-invited']);
      const answer = await beside(async (client) => {
        await client.query('BEGIN');
        await approvedBeside(client, number);
        const running = code(report(invited));
        await untilItWaits();
        await client.query('COMMIT');
        return running;
      });
      expect(answer).toBe('ok');
      expect(await state(invited)).toBe('pending/pending');
      expect(await card(invited)).toMatchObject({ verification: Verification.VERIFIED_LOCAL, numberTaken: true });
    });

    it.each(['first to last', 'last to first'] as const)('100 claims on one number, all approved at once, %s: one member, 99 rejected, one answer to every loser', async (order) => {
      const number = newNumber();
      const people: Person[] = [];
      for (let i = 0; i < 100; i += 1) {
        const p = await signUp(`${'0'.repeat(i % 3)}${number}`);
        await report(p);
        people.push(p);
      }
      const seen = new Map((await m().listSignupRequests({}, APPROVER)).requests.map((r) => [r.requestId, r.seen]));
      if (order === 'last to first') people.reverse();
      const answers = await Promise.all(
        people.map((p) => m().approveSignup({ requestId: p.id, seen: seen.get(p.id) as string, confirmedWarning: true, rejectOtherClaims: true }, APPROVER).then(() => 'ok', (error: unknown) => ConnectError.from(error).message)),
      );
      expect(answers.filter((a) => a === 'ok')).toHaveLength(1);
      // The server turns away more calls at a time than it takes, before anything is looked at; the others all read the same.
      const refused = answers.filter((a) => a !== 'ok' && a !== '[resource_exhausted] resource exhausted');
      expect(refused.length).toBeGreaterThan(10);
      expect(new Set(refused)).toEqual(new Set(['[failed_precondition] this sign-up is already decided']));
      const states = await Promise.all(people.map(state));
      expect([states.filter((s) => s === 'approved/member').length, states.filter((s) => s === 'rejected/removed').length]).toEqual([1, 99]);
    }, 120_000);

    it('two approvers, a claim each, 40 times: one member, and the other rejected or refused', async () => {
      for (let i = 0; i < 40; i += 1) {
        const number = newNumber();
        const [a, b] = [await signUp(number), await signUp(number)];
        await report(a);
        await report(b);
        const [seenA, seenB] = [await seenOf(api, a.id), await seenOf(api, b.id)];
        const results = await Promise.all([
          code(m().approveSignup({ requestId: a.id, seen: seenA, rejectOtherClaims: true }, APPROVER)),
          code(m().approveSignup({ requestId: b.id, seen: seenB, rejectOtherClaims: true }, ADMIN)),
        ]);
        expect(results.filter((r) => r === 'ok')).toHaveLength(1);
        // The second finds its sign-up decided: rejected with the first's approval.
        expect(results).toContain('FailedPrecondition');
        expect([await state(a), await state(b)].sort()).toEqual(['approved/member', 'rejected/removed']);
      }
    }, 120_000);

    it('an approval beside a removal, a grant, a correction and a report: nothing waits for ever, and one number has one member', async () => {
      for (let i = 0; i < 25; i += 1) {
        const { number, holder, later } = await heldAndLater();
        const mover = await signUp(newNumber());
        await report(mover);
        await approve(mover);
        const invited = await signUp(number, ['nwfl-users', 'nwfl-invited']);
        const calls = [
          approve(later, { rejectOtherClaims: true }),
          m().removeMember({ subject: holder.sub }, ADMIN),
          m().grantAffiliate({ subject: later.sub }, ADMIN),
          m().correctMembershipNumber({ requestId: mover.id, membershipNumber: number, reason: CorrectionReason.TYPED_WRONG }, ADMIN),
          report(invited),
        ];
        const results = await Promise.all(calls.map(code));
        // A deadlock is Aborted (40P01), and so is a card that changed: only the approval may be that.
        expect(results.slice(1), results.join()).not.toContain('Aborted');
        for (const r of results) expect(['ok', 'FailedPrecondition', 'AlreadyExists', 'Aborted']).toContain(r);
        const { rows } = await api.pool.query<{ held: number }>(`SELECT count(*)::int AS held FROM signup_request WHERE decision = 'approved' AND ltrim(membership_number, '0') = $1`, [number]);
        expect(rows[0]?.held).toBeLessThanOrEqual(1);
      }
    }, 120_000);
  });
});
