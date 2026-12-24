// A decision on a sign-up rests on what the approver was shown. Each open sign-up carries `seen`, a digest of all of it;
// a decision sends it back, and the API compares it under the sign-up's lock, in the decision's own transaction:
//   CHANGED   anything the card showed has changed since: ABORTED, and nothing is written, for each decision.
//   SAME      nothing has: the decision is taken as ever.
//   NOT SENT  as before it was asked for, but an unanswered sign-up is never approved, nor granted.
//   AT ONCE   an approval and the check's answer together: one sees the other, whichever comes second.
// Every person is made up.
import { setTimeout } from 'node:timers/promises';
import { create, ScalarType } from '@bufbuild/protobuf';
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { HandApproval, MembershipService, SignupRequestSchema, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { withSeen } from '../../src/membership/seen-card.js';
import { type Api, PEOPLE, as, startApi, givenToChecker } from '../helpers/api.js';
import { live, url, withClient } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const ADMIN = as('admin-token');
const APPROVER = as('approver-token');
const VERIFIER = as('verifier-token');
interface Person {
  id: string;
  sub: string;
  token: string;
  me: ReturnType<typeof as>;
  last: string;
}

let n = 0;
function kitOf(api: () => Api) {
  const m = (): Client<typeof MembershipService> => api().client(MembershipService);
  const v = (): Client<typeof MembershipVerifierService> => api().client(MembershipVerifierService);
  const code = async (call: Promise<unknown>): Promise<string> => call.then(() => 'ok', (error: unknown) => Code[ConnectError.from(error).code]);
  const signUp = async (): Promise<Person> => {
    n += 1;
    const token = `ss-${n}-token`;
    const who: VerifiedToken = { client: 'site', subject: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, groups: ['nwfl-users'], scopes: [], name: `Seen Sample ${n}`, email: `seen${n}@example.org` };
    PEOPLE[token] = who;
    const { requestId: id } = await m().submitSignup({ firstName: 'Ann', lastName: `Seen${n}`, membershipNumber: String(550_000_000 + n) }, as(token));
    return { id, sub: who.subject, token, me: as(token), last: `Seen${n}` };
  };
  const aDayLater = (p: Person) => api().pool.query(`UPDATE signup_request SET created_at = created_at - interval '24 hours 1 minute' WHERE id = $1`, [p.id]);
  const report = async (p: Person, outcome: O, more: { localGroup?: string; firstNameMatched?: boolean; conflictingRequestId?: string } = {}) => {
    await givenToChecker(api(), p.id);
    return v().reportVerification({ requestId: p.id, outcome, ...more }, VERIFIER);
  };
  const card = async (p: Person, who = APPROVER) => (await m().listSignupRequests({}, who)).requests.find((r) => r.requestId === p.id);
  const seenOf = async (p: Person, who = APPROVER) => (await card(p, who))?.seen as string;
  /** Everything a decision could write. */
  const state = async (p: Person) =>
    (
      await api().pool.query(
        `SELECT to_jsonb(s) AS signup, (SELECT to_jsonb(a) FROM member_account a WHERE a.sub = s.sub) AS account,
           (SELECT count(*)::int FROM audit_event e WHERE e.subject_id IN (s.id::text, s.sub)) AS audits FROM signup_request s WHERE s.id = $1`,
        [p.id],
      )
    ).rows[0] as { signup: { decision: string; verification: string }; account: { status: string }; audits: number };
  const DECISIONS: [string, (p: Person, seen: string) => Promise<unknown>][] = [
    ['ApproveSignup', (p, seen) => m().approveSignup({ requestId: p.id, confirmedWarning: true, seen }, APPROVER)],
    ['RejectSignup', (p, seen) => m().rejectSignup({ requestId: p.id, seen }, APPROVER)],
    ['GrantAffiliate', (p, seen) => m().grantAffiliate({ subject: p.sub, seen }, ADMIN)],
  ];
  /** Each decision with a value from before: ABORTED, nothing written. */
  const allRefused = async (p: Person, seen: string, what: string, decisions = DECISIONS) => {
    const before = await state(p);
    for (const [name, decide] of decisions) expect(await code(decide(p, seen)), `${name}: ${what}`).toBe('Aborted');
    expect(await state(p), what).toEqual(before);
  };
  return { m, v, code, signUp, aDayLater, report, card, seenOf, state, allRefused, DECISIONS };
}

describe.skipIf(!live)('A decision on a sign-up holds for the sign-up as it was shown', () => {
  let on: Api;
  let off: Api;
  const { m, code, signUp, aDayLater, report, card, seenOf, state, allRefused, DECISIONS } = kitOf(() => on);
  const offKit = kitOf(() => off);

  beforeAll(async () => {
    on = await startApi('nwfl_seen_on', { officerVerify: true });
    off = await startApi('nwfl_seen_off');
    for (const sub of ['sub-admin', 'sub-approver']) await seedAccount(on.pool, { sub, check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith('ss-'))) delete PEOPLE[token];
    await on?.close();
    await off?.close();
  });

  it('`seen` is the same while nothing changes, whoever reads it, and another for another person', async () => {
    const [a, b] = [await signUp(), await signUp()];
    const seen = await seenOf(a);
    expect(seen).toMatch(/^[0-9a-f]{64}$/);
    expect(await seenOf(a)).toBe(seen);
    expect(await seenOf(a, ADMIN)).toBe(seen);
    expect(await seenOf(b)).not.toBe(seen);
  });

  // Which name the check confirmed is for the Admin and the Membership Officer alone: an approver's digest does not hold it either.
  it('holds nothing an approver is not shown: another confirmed name on file changes the Admin\'s value, never theirs', async () => {
    const [first, p] = [await signUp(), await signUp()];
    await report(first, O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER });
    await m().approveSignup({ requestId: first.id, seen: await seenOf(first) }, APPROVER);
    await m().updateMyProfile({ firstName: 'Anna', lastName: first.last }, first.me);
    await report(p, O.DUPLICATE_CLAIM, { conflictingRequestId: first.id });
    PEOPLE['ss-plain-token'] = { client: 'site', subject: 'sub-ss-plain', groups: ['nwfl-members', 'nwfl-membership-approvers'], scopes: [] };
    await seedAccount(on.pool, { sub: 'sub-ss-plain', check: { localGroup: CHAPTER } });
    const PLAIN = as('ss-plain-token');
    expect((await card(p, PLAIN))?.earlierClaim).toMatchObject({ nameChangedAfterCheck: true, confirmedFirstName: '' });
    expect((await card(p, ADMIN))?.earlierClaim).toMatchObject({ nameChangedAfterCheck: true, confirmedFirstName: 'Ann' });
    const before = [await seenOf(p, PLAIN), await seenOf(p, ADMIN)];
    // The history is the database's own: only its superuser rewrites it.
    const target = new URL(url as string);
    target.pathname = `/${on.db}`;
    await withClient(target.toString(), (root) => root.query(`UPDATE member_name_history SET first_name = 'Someoneelse' WHERE sub = $1`, [first.sub]));
    const after = [await seenOf(p, PLAIN), await seenOf(p, ADMIN)];
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
  });

  it('covers every field a card has, a later one too', () => {
    const values: Record<string, unknown> = { verifiedOn: { year: 2026, month: 10, day: 1 }, createdAt: { seconds: 1n }, earlierClaim: { displayName: 'Ann First' }, otherClaims: [{ displayName: 'Ann First' }], earlierAccount: { approved: true } };
    const of = (field: string | null) => {
      const about = SignupRequestSchema.fields.find((f) => f.localName === field);
      const value = field === null ? {} : { [field]: values[field] ?? (about?.fieldKind === 'enum' ? 2 : about?.scalar === ScalarType.BOOL ? true : about?.scalar === ScalarType.INT32 ? 7 : 'x') };
      return withSeen(create(SignupRequestSchema, value), []).seen;
    };
    const fields = SignupRequestSchema.fields.map((f) => f.localName).filter((name) => name !== 'seen');
    expect(new Set([of(null), ...fields.map(of)]).size).toBe(fields.length + 1);
    // Its own value, sent in, changes nothing.
    expect(of('seen')).toBe(of(null));
  });

  describe('CHANGED', () => {
    it.each<[string, O, object]>([
      ['not found', O.NOT_FOUND, {}],
      ['claimed already', O.DUPLICATE_CLAIM, {}],
      ['another email', O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER }],
      ['an error', O.ERROR, {}],
      ['another group', O.VERIFIED_OTHER_GROUP, { firstNameMatched: true, localGroup: 'Synthetic Coast Mensa' }],
      ['confirmed', O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER }],
    ])('the check answered after the page was opened (%s): the box ticked for no answer decides nothing', async (what, outcome, more) => {
      const p = await signUp();
      await aDayLater(p);
      const seen = await seenOf(p);
      await report(p, outcome, more);
      await allRefused(p, seen, what);
      // As it is now, it can be decided.
      expect(await code(m().approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(p) }, APPROVER))).toBe('ok');
    });

    // The names and the number of a waiting sign-up do not change (0028); the digest covers them all the same (below).
    it('any single thing on the card that can change', async () => {
      const p = await signUp();
      const [first, second] = [await signUp(), await signUp()];
      await report(p, O.DUPLICATE_CLAIM, { conflictingRequestId: first.id });
      const changes: [string, string, unknown[]?][] = [
        ['the shown name', `display_name = 'Seen Other'`],
        ['the email', `email = 'other@example.org'`],
        ['the day of the check', `verified_on = '2026-10-01'`],
        ['the earlier claim', `conflicting_request_id = $2`, [second.id]],
      ];
      for (const [what, set, values = []] of changes) {
        const seen = await seenOf(p);
        await on.pool.query(`UPDATE signup_request SET ${set} WHERE id = $1`, [p.id, ...values]);
        expect(await seenOf(p), what).not.toBe(seen);
        await allRefused(p, seen, what);
      }
    });

    it('the earlier claim it names was decided since', async () => {
      for (const decision of ['approveSignup', 'rejectSignup'] as const) {
        const [first, p] = [await signUp(), await signUp()];
        await report(first, O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER });
        await report(p, O.DUPLICATE_CLAIM, { conflictingRequestId: first.id });
        const seen = await seenOf(p);
        await m()[decision]({ requestId: first.id, seen: await seenOf(first) }, APPROVER);
        await allRefused(p, seen, decision);
      }
    });

    it('the account it opens has another state, though the card shows the same', async () => {
      const p = await signUp();
      await report(p, O.NOT_FOUND);
      const [seen, shown] = [await seenOf(p), await card(p)];
      await on.pool.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [p.sub]);
      expect({ ...(await card(p)), seen: '' }).toEqual({ ...shown, seen: '' });
      await allRefused(p, seen, 'the account was removed');
    });

    it('the first day ended: the page had no box to tick yet', async () => {
      const p = await signUp();
      const seen = await seenOf(p);
      await aDayLater(p);
      await allRefused(p, seen, 'a day later');
    });

    it('a value that is no digest, or another sign-up\'s', async () => {
      const [p, other] = [await signUp(), await signUp()];
      await report(p, O.VERIFIED_LOCAL, { firstNameMatched: true, localGroup: CHAPTER });
      for (const seen of ['x', '0'.repeat(64), `${await seenOf(p)} `, await seenOf(other)]) await allRefused(p, seen, 'not its own');
    });
  });

  it('SAME: each decision is taken', async () => {
    for (const [name, decide] of DECISIONS) {
      const p = await signUp();
      await aDayLater(p);
      expect(await code(decide(p, await seenOf(p))), name).toBe('ok');
    }
  });

  describe('NOT SENT', () => {
    it('an unanswered sign-up is not approved, nor granted, whatever is confirmed; it may be rejected', async () => {
      const p = await signUp();
      await aDayLater(p);
      const before = await state(p);
      expect(await code(m().approveSignup({ requestId: p.id, confirmedWarning: true }, APPROVER))).toBe('FailedPrecondition');
      expect(await code(m().grantAffiliate({ subject: p.sub }, ADMIN))).toBe('FailedPrecondition');
      expect(await state(p)).toEqual(before);
      expect(await code(m().rejectSignup({ requestId: p.id }, APPROVER))).toBe('ok');
    });

    it('an answered one is decided as before', async () => {
      const [a, b, c] = [await signUp(), await signUp(), await signUp()];
      for (const p of [a, b, c]) await report(p, O.NOT_FOUND);
      expect(await code(m().approveSignup({ requestId: a.id }, APPROVER))).toBe('FailedPrecondition');
      expect(await code(m().approveSignup({ requestId: a.id, confirmedWarning: true }, APPROVER))).toBe('ok');
      expect(await code(m().rejectSignup({ requestId: b.id }, APPROVER))).toBe('ok');
      expect(await code(m().grantAffiliate({ subject: c.sub }, ADMIN))).toBe('ok');
    });
  });

  describe('an approved member\'s fresh check', () => {
    const member = async () => {
      const p = await signUp();
      await report(p, O.VERIFIED_LOCAL, { firstNameMatched: false, localGroup: CHAPTER });
      await m().approveSignup({ requestId: p.id, seen: await seenOf(p) }, APPROVER);
      PEOPLE[p.token] = { ...(PEOPLE[p.token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
      return p;
    };
    const ask = (p: Person) => m().submitSignup({ firstName: 'Ann', lastName: p.last, membershipNumber: '' }, p.me);
    const fail = async (p: Person, times: number) => {
      for (let i = 0; i < times; i += 1) {
        await ask(p);
        await report(p, O.NOT_FOUND);
      }
    };
    const settle = DECISIONS.slice(0, 2);

    it('an email mismatch declined and found again since: neither confirmed nor declined by the old page', async () => {
      const p = await member();
      await ask(p);
      await report(p, O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER });
      const seen = await seenOf(p);
      expect((await card(p))?.freshCheck).toBe(true);
      await m().rejectSignup({ requestId: p.id, seen }, APPROVER);
      await ask(p);
      await report(p, O.EMAIL_MISMATCH, { firstNameMatched: true, localGroup: CHAPTER });
      await allRefused(p, seen, 'the next mismatch', settle);
      expect(await code(m().approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(p) }, APPROVER))).toBe('ok');
      expect((await state(p)).signup.verification).toBe('email_mismatch');
    });

    it('three checks used, given three more and used again since: the old page gives none; as it is now, it does', async () => {
      const p = await member();
      await fail(p, 3);
      expect((await card(p))?.handApproval).toBe(HandApproval.NEEDS_CHECK);
      const seen = await seenOf(p);
      await m().rejectSignup({ requestId: p.id, seen }, APPROVER);
      expect(await code(m().rejectSignup({ requestId: p.id, seen }, APPROVER))).toBe('FailedPrecondition');
      await fail(p, 3);
      await allRefused(p, seen, 'the next three', settle);
      const now = await seenOf(p);
      expect(await code(m().approveSignup({ requestId: p.id, confirmedWarning: true, seen: now }, APPROVER))).toBe('FailedPrecondition');
      expect(await code(m().rejectSignup({ requestId: p.id, seen: now }, APPROVER))).toBe('ok');
    });
  });

  it('AT ONCE: 100 approvals beside the check\'s refusal: never approved with a stored refusal nobody confirmed', async () => {
    const seen = { approvedFirst: 0, answeredFirst: 0 };
    for (let i = 0; i < 100; i += 1) {
      const p = await signUp();
      await aDayLater(p);
      const value = await seenOf(p);
      const approve = () => code(m().approveSignup({ requestId: p.id, confirmedWarning: true, seen: value }, APPROVER));
      const answer = () => code(report(p, O.NOT_FOUND));
      // Who starts first alternates; which one the row's lock lets through first is the database's.
      // An approval reads more before it takes the lock, so in every other round it has a start of 0 to 18 ms.
      const [approved, answered] = i % 2 === 0 ? await Promise.all([approve(), setTimeout(i % 20).then(answer)]) : (await Promise.all([answer(), approve()])).reverse();
      const { signup, account } = await state(p);
      const late = (await m().listSignupRequests({}, APPROVER)).lateChecks.find((r) => r.requestId === p.id);
      expect(answered).toBe('ok');
      if (approved === 'ok') {
        seen.approvedFirst += 1;
        expect([signup.decision, signup.verification, account.status, late?.verification]).toEqual(['approved', 'unchecked', 'member', Verification.NOT_FOUND]);
      } else {
        seen.answeredFirst += 1;
        expect([approved, signup.decision, signup.verification, account.status, late]).toEqual(['Aborted', 'pending', 'not_found', 'pending', undefined]);
      }
    }
    // Both orders were met, or the run proves nothing.
    expect(Math.min(seen.approvedFirst, seen.answeredFirst), JSON.stringify(seen)).toBeGreaterThan(0);
  }, 120_000);

  it('switched off: a changed sign-up is refused too, and without `seen` all is as before, an unanswered one approved at once', async () => {
    const [p, q] = [await offKit.signUp(), await offKit.signUp()];
    const seen = await offKit.seenOf(p);
    await offKit.report(p, O.NOT_FOUND);
    await offKit.allRefused(p, seen, 'answered since');
    expect(await offKit.code(offKit.m().approveSignup({ requestId: q.id }, APPROVER))).toBe('ok');
  });
});
