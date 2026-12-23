// Through the API: each question put to the membership check has its own id, and an answer belongs to the question it names.
//   OPEN      the open question's answer is recorded, as before. Listed again unanswered, a question keeps its id.
//   EARLIER   an answer to an earlier question is kept with that question; the open one waits for its own.
//   REPEAT    the same answer again changes nothing and is answered OK; another one is refused.
//   UNKNOWN   an id that was not given out for the sign-up is refused, and nothing is recorded.
//   RELEASES  an API and a membership verification service with ids and without, in every order; CHECK_ID_REQUIRED on and off.
//   ERASED    nothing said of the person stays with the questions.
// Every person is made up.
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VerifiedToken } from '../../src/auth/caller.js';
import { MembershipService, OfficerTools, Verification } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, type PendingVerification, VerificationOutcome as O } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, PEOPLE, as, dump, givenToChecker, seenOf, startApi } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { seedAccount } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const ADMIN = as('admin-token');
const APPROVER = as('approver-token');
const VERIFIER = as('verifier-token');
const FULL = { outcome: O.VERIFIED_LOCAL, localGroup: CHAPTER, firstNameMatched: true };
const MISMATCH = { ...FULL, outcome: O.EMAIL_MISMATCH };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Report = { outcome: O; localGroup?: string; firstNameMatched?: boolean; conflictingRequestId?: string };
type Row = Record<string, unknown>;

describe.skipIf(!live)('A question to the membership check has its own id', () => {
  /** CHECK_ID_REQUIRED off and on, and OFFICER_VERIFY off, over one database. */
  let loose: Api;
  let strict: Api;
  let plain: Api;
  let n = 0;

  const m = (api: Api): Client<typeof MembershipService> => api.client(MembershipService);
  const v = (api: Api): Client<typeof MembershipVerifierService> => api.client(MembershipVerifierService);
  const code = async (call: Promise<unknown>): Promise<string> => call.then(() => 'ok', (error: unknown) => Code[ConnectError.from(error).code]);

  const signUp = async (groups = ['nwfl-users']) => {
    n += 1;
    const token = `ci-${n}-token`;
    const who: VerifiedToken = { client: 'site', subject: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, groups, scopes: [], name: `Ident Sample ${n}`, email: `ident${n}@example.org` };
    PEOPLE[token] = who;
    const { requestId: id } = await m(loose).submitSignup({ firstName: 'Ann', lastName: `Ident${n}`, membershipNumber: String(770_000_000 + n) }, as(token));
    return { id, sub: who.subject, me: as(token), token, last: `Ident${n}`, number: String(770_000_000 + n), email: `ident${n}@example.org` };
  };
  type Person = Awaited<ReturnType<typeof signUp>>;
  /** The service's list, all of it: the others waiting are answered, so that this one is reached. */
  const given = async (p: Pick<Person, 'id'>, api = loose): Promise<PendingVerification> => {
    for (;;) {
      const { pending } = await v(api).listPendingVerifications({}, VERIFIER);
      const mine = pending.find((r) => r.requestId === p.id);
      if (mine !== undefined) return mine;
      expect(pending.length).toBeGreaterThan(0);
      for (const r of pending) await v(api).reportVerification({ requestId: r.requestId, checkId: r.checkId, outcome: O.ERROR }, VERIFIER);
    }
  };
  const answer = (p: Pick<Person, 'id'>, checkId: string, report: Report = FULL, api = loose) => code(v(api).reportVerification({ requestId: p.id, checkId, ...report }, VERIFIER));
  const approve = async (p: Person) => {
    await loose.pool.query(`UPDATE signup_request SET created_at = created_at - interval '24 hours 1 minute' WHERE id = $1`, [p.id]);
    await m(loose).approveSignup({ requestId: p.id, confirmedWarning: true, seen: await seenOf(loose, p.id) }, APPROVER);
    PEOPLE[p.token] = { ...(PEOPLE[p.token] as VerifiedToken), groups: ['nwfl-users', 'nwfl-officers'] };
  };
  /** An officer approved by hand while the first question was unanswered, and that question's id. */
  const unanswered = async () => {
    const p = await signUp();
    const first = (await given(p)).checkId;
    await approve(p);
    return { ...p, first };
  };
  const ask = (p: Person, firstName: string, api = loose) => code(m(api).submitSignup({ firstName, lastName: p.last, membershipNumber: '' }, p.me));
  const signup = async (p: Pick<Person, 'id'>) => (await loose.pool.query<{ row: Row }>(`SELECT to_jsonb(s) AS row FROM signup_request s WHERE id = $1`, [p.id])).rows[0]?.row as Row;
  const questions = async (p: Pick<Person, 'id'>) => (await loose.pool.query<{ row: Row }>(`SELECT to_jsonb(c) AS row FROM signup_check c WHERE request_id = $1 ORDER BY given_at, id`, [p.id])).rows.map((r) => r.row);
  const everything = async (p: Person) => ({
    signup: await signup(p),
    questions: await questions(p),
    account: (await loose.pool.query(`SELECT * FROM member_account WHERE sub = $1`, [p.sub])).rows,
    late: (await loose.pool.query(`SELECT * FROM signup_late_check WHERE request_id = $1`, [p.id])).rows,
    audit: (await loose.pool.query(`SELECT action, to_state FROM audit_event WHERE subject_id = $1 AND action <> 'verification_listed' ORDER BY id`, [p.id])).rows,
  });
  /** Whether the officer tools are open, and whether the name on file counts as confirmed. */
  const standing = async (p: Person) => [(await m(loose).getMyAccount({}, p.me)).officerTools, (await signup(p))['names_confirmed']];
  const SHUT = [OfficerTools.AWAITING_CHECK, false];
  const OPENED = [OfficerTools.OPEN, true];

  beforeAll(async () => {
    loose = await startApi('nwfl_check_id', { officerVerify: true });
    strict = await startApi('', { officerVerify: true, checkIdRequired: true, beside: loose });
    plain = await startApi('', { beside: loose });
    for (const sub of ['sub-admin', 'sub-approver']) await seedAccount(loose.pool, { sub, check: { localGroup: CHAPTER } });
  });
  afterAll(async () => {
    for (const token of Object.keys(PEOPLE).filter((t) => t.startsWith('ci-'))) delete PEOPLE[token];
    await strict?.close();
    await plain?.close();
    await loose?.close();
  });

  describe.each([['not required', () => loose], ['required', () => strict]] as const)('with an id %s', (_what, api) => {
    it('an answer belongs to the question it names: the member asked under another name since, and each question has its own answer', async () => {
      const p = await unanswered();
      expect(await answer(p, p.first, FULL, api())).toBe('ok');
      expect(await ask(p, 'Zed', api())).toBe('ok');
      const second = (await given(p, api())).checkId;
      expect(second).not.toBe(p.first);
      const before = await everything(p);
      for (let i = 0; i < 2; i += 1) expect(await answer(p, p.first, FULL, api())).toBe('ok');
      expect(await everything(p)).toEqual(before);
      expect(await standing(p)).toEqual(SHUT);
      // Its own answer does (the control).
      expect(await answer(p, second, FULL, api())).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('an email mismatch belongs to the question it names: the approvers see the one about the new name once it is answered', async () => {
      const p = await unanswered();
      expect(await answer(p, p.first, MISMATCH, api())).toBe('ok');
      expect(await ask(p, 'Zed', api())).toBe('ok');
      const second = (await given(p, api())).checkId;
      expect(await answer(p, p.first, MISMATCH, api())).toBe('ok');
      expect((await signup(p))['recheck_outcome']).toBeNull();
      expect(await seenOf(loose, p.id)).toBe('');
      expect(await answer(p, second, MISMATCH, api())).toBe('ok');
      expect((await signup(p))['recheck_outcome']).toBe('email_mismatch');
      expect(await seenOf(loose, p.id)).not.toBe('');
    });

    it('between two fresh checks: the same answer to the first one again is OK, another answer to it is refused', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann', api())).toBe('ok');
      const second = (await given(p, api())).checkId;
      expect(await answer(p, second, { outcome: O.NOT_FOUND }, api())).toBe('ok');
      expect(await ask(p, 'Zed', api())).toBe('ok');
      const third = (await given(p, api())).checkId;
      expect(new Set([p.first, second, third]).size).toBe(3);
      const before = await everything(p);
      expect(await answer(p, second, { outcome: O.NOT_FOUND }, api())).toBe('ok');
      expect(await answer(p, second, FULL, api())).toBe('FailedPrecondition');
      expect(await everything(p)).toEqual(before);
      expect(await standing(p)).toEqual(SHUT);
      expect(await answer(p, third, FULL, api())).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });
  });

  it('an invited sign-up with its answer under its id is approved by it, as before', async () => {
    const p = await signUp(['nwfl-users', 'nwfl-invited']);
    const { checkId } = await given(p, strict);
    expect(await answer(p, checkId, FULL, strict)).toBe('ok');
    expect((await signup(p))['decision']).toBe('approved');
    expect((await questions(p)).map((q) => [q['id'], q['outcome'], q['digest']])).toEqual([[checkId, 'verified_local', null]]);
  });

  describe('OPEN', () => {
    it('listed again, a question keeps its id until it is answered; each sign-up has its own', async () => {
      const [p, other] = [await signUp(), await signUp()];
      const first = await given(p);
      expect(first.checkId).toMatch(UUID);
      for (const api of [loose, strict, loose]) expect((await given(p, api)).checkId).toBe(first.checkId);
      expect((await given(other)).checkId).not.toBe(first.checkId);
      expect(await questions(p)).toHaveLength(1);
    });

    it('many lists at once give it one id', async () => {
      for (let i = 0; i < 10; i += 1) {
        const p = await signUp();
        const lists = await Promise.all([loose, strict, loose, strict].map((api) => v(api).listPendingVerifications({}, VERIFIER)));
        const seen = lists.flatMap((l) => l.pending.filter((r) => r.requestId === p.id).map((r) => r.checkId));
        expect(seen.length).toBeGreaterThan(0);
        expect(new Set(seen).size).toBe(1);
        expect(await questions(p)).toHaveLength(1);
        await answer(p, (await given(p)).checkId, { outcome: O.ERROR });
      }
    });

    it.each([
      ['first name', `UPDATE signup_request SET first_name = 'Zed' WHERE id = $1`],
      ['last name', `UPDATE signup_request SET last_name = 'Zero' WHERE id = $1`],
      ['email', `UPDATE signup_request SET email = 'other-ident@example.org' WHERE id = $1`],
    ])('another %s since it was listed: the answer is a late one, and the sign-up is listed again under a new id', async (_what, change) => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const old = (await given(p)).checkId;
      await loose.pool.query(change, [p.id]);
      const before = await signup(p);
      expect(await answer(p, old)).toBe('ok');
      expect(await signup(p)).toEqual(before);
      expect(await standing(p)).toEqual(SHUT);
      // No answer to the sign-up's first question, so none for the approvers.
      expect((await everything(p)).late).toEqual([]);
      const next = (await given(p)).checkId;
      expect(next).not.toBe(old);
      expect(await answer(p, next)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('listed again with other details before the first answer comes: a new id, and that answer is a late one', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const old = (await given(p)).checkId;
      await loose.pool.query(`UPDATE signup_request SET first_name = 'Zed' WHERE id = $1`, [p.id]);
      const next = (await given(p)).checkId;
      expect(next).not.toBe(old);
      expect(await answer(p, old)).toBe('ok');
      expect(await standing(p)).toEqual(SHUT);
      expect(await answer(p, next)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('another number since, corrected by the Admin: the same', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const old = (await given(p)).checkId;
      await loose.pool.query(`SELECT signup_request_correct_number($1, $2, 'typed_wrong', 'sub-admin', $3, NULL)`, [p.id, String(780_000_000 + n), ['nwfl-admin']]);
      expect(await answer(p, old)).toBe('ok');
      expect(await standing(p)).toEqual(SHUT);
      const next = await given(p);
      expect([next.checkId === old, next.membershipNumber]).toEqual([false, String(780_000_000 + n)]);
      expect(await answer(p, next.checkId)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('details that change at the moment the answer comes: it waits for the change, and is then a late one', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const old = (await given(p)).checkId;
      const other = await loose.pool.connect();
      let sent: Promise<string>;
      try {
        await other.query('BEGIN');
        await other.query(`UPDATE signup_request SET first_name = 'Zed' WHERE id = $1`, [p.id]);
        sent = answer(p, old);
        for (let waits = 0; waits === 0; ) waits = (await other.query(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rowCount ?? 0;
        await other.query('COMMIT');
      } finally {
        other.release();
      }
      expect(await sent).toBe('ok');
      expect((await signup(p))['recheck_requested_at']).not.toBeNull();
      expect(await standing(p)).toEqual(SHUT);
      expect((await given(p)).checkId).not.toBe(old);
    });

    it('an answer closes the question it names and no other: the one before it takes its own later', async () => {
      const p = await signUp();
      const first = (await given(p)).checkId;
      await loose.pool.query(`UPDATE signup_request SET email = 'closes-one@example.org' WHERE id = $1`, [p.id]);
      const second = (await given(p)).checkId;
      expect(await answer(p, second)).toBe('ok');
      expect(Object.fromEntries((await questions(p)).map((q) => [q['id'], q['outcome']]))).toEqual({ [first]: null, [second]: 'verified_local' });
      expect(await answer(p, first, { outcome: O.NOT_FOUND })).toBe('ok');
      expect((await signup(p))['verification']).toBe('verified_local');
    });

    it('a waiting sign-up whose details changed: it goes on waiting, and is listed under a new id', async () => {
      const p = await signUp(['nwfl-users', 'nwfl-invited']);
      const old = (await given(p)).checkId;
      await loose.pool.query(`UPDATE signup_request SET email = 'other-waiting@example.org' WHERE id = $1`, [p.id]);
      expect(await answer(p, old)).toBe('ok');
      expect(await signup(p)).toMatchObject({ verification: 'unchecked', decision: 'pending' });
      expect((await given(p)).checkId).not.toBe(old);
    });
  });

  describe('EARLIER', () => {
    it('the answer to the first question of a sign-up approved without it is shown to the approvers, once, as before', async () => {
      const p = await unanswered();
      expect(await answer(p, p.first)).toBe('ok');
      const shown = (await m(loose).listSignupRequests({}, APPROVER)).lateChecks.filter((r) => r.requestId === p.id);
      expect(shown).toMatchObject([{ verification: Verification.VERIFIED_LOCAL, firstName: 'Ann' }]);
      expect((await everything(p)).audit.at(-1)).toEqual({ action: 'verification_report_late', to_state: 'verified_local' });
    });

    it('it comes only after the fresh question was given: late all the same, and the fresh question still waits for its own', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const second = (await given(p)).checkId;
      expect(await answer(p, p.first)).toBe('ok');
      expect((await everything(p)).late).toHaveLength(1);
      expect(await standing(p)).toEqual(SHUT);
      expect((await given(p)).checkId).toBe(second);
      expect(await answer(p, second)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('it comes after the fresh one was answered: kept with its question, and nothing else changes', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      expect(await answer(p, (await given(p)).checkId)).toBe('ok');
      const before = await everything(p);
      expect(await answer(p, p.first, { outcome: O.NOT_FOUND })).toBe('ok');
      const after = await everything(p);
      expect([after.signup, after.account, after.late]).toEqual([before.signup, before.account, before.late]);
      expect(after.questions.find((q) => q['id'] === p.first)?.['outcome']).toBe('not_found');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('with an id required, another name may be asked about while the first question is open; its answer is the late one', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Zed', loose)).toBe('FailedPrecondition');
      expect(await ask(p, 'Zed', strict)).toBe('ok');
      const second = (await given(p, strict)).checkId;
      expect(await answer(p, p.first, FULL, strict)).toBe('ok');
      expect(await standing(p)).toEqual(SHUT);
      expect(await answer(p, second, FULL, strict)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('a first name on file with a hidden character: the same name without it may be asked about, another may not', async () => {
      n += 1;
      const p: Person = { id: '', sub: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, me: as(`ci-${n}-token`), token: `ci-${n}-token`, last: `Ident${n}`, number: String(770_000_000 + n), email: `ident${n}@example.org` };
      PEOPLE[p.token] = { client: 'site', subject: p.sub, groups: ['nwfl-users'], scopes: [], name: `Ident Sample ${n}`, email: p.email };
      const { rows } = await loose.pool.query<{ id: string }>(
        `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, 'Ident Sample', $2, $3, $4, $5) RETURNING id`,
        [p.sub, p.email, 'A\u200bnn', p.last, p.number],
      );
      p.id = rows[0]?.id as string;
      await loose.pool.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`, [p.sub]);
      await given(p);
      await approve(p);
      expect(await ask(p, 'A\u200bnn')).toBe('InvalidArgument');
      expect(await ask(p, 'Zed')).toBe('FailedPrecondition');
      expect(await ask(p, 'Ann')).toBe('ok');
    });
  });

  describe('REPEAT', () => {
    it.each([
      ['a match', FULL, { ...FULL, firstNameMatched: false }],
      ['an email mismatch', MISMATCH, { ...MISMATCH, localGroup: 'Synthetic Coast Mensa' }],
      ['not found', { outcome: O.NOT_FOUND }, FULL],
      ['an error', { outcome: O.ERROR }, { outcome: O.NOT_FOUND }],
    ])('%s again is OK and changes nothing, decided since or not; another answer is refused', async (_what, report, other) => {
      const p = await signUp();
      const { checkId } = await given(p);
      expect(await answer(p, checkId, report)).toBe('ok');
      for (const decided of [false, true]) {
        if (decided) await m(loose).rejectSignup({ requestId: p.id, seen: await seenOf(loose, p.id) }, APPROVER);
        const before = await everything(p);
        expect(await answer(p, checkId, report)).toBe('ok');
        expect(await answer(p, checkId, other)).toBe('FailedPrecondition');
        expect(await everything(p)).toEqual(before);
      }
    });

    it('a duplicate claim is the same only with the same earlier sign-up', async () => {
      const [p, a, b] = [await signUp(), await signUp(), await signUp()];
      const { checkId } = await given(p);
      const claim = (id: string) => ({ outcome: O.DUPLICATE_CLAIM, conflictingRequestId: id });
      expect(await answer(p, checkId, claim(a.id))).toBe('ok');
      expect(await answer(p, checkId, claim(a.id))).toBe('ok');
      expect(await answer(p, checkId, claim(b.id))).toBe('FailedPrecondition');
      expect(await answer(p, checkId, { outcome: O.DUPLICATE_CLAIM })).toBe('FailedPrecondition');
    });

    it('sent twice at once, it is recorded once', async () => {
      for (let i = 0; i < 10; i += 1) {
        const p = await signUp();
        const { checkId } = await given(p);
        expect(await Promise.all([answer(p, checkId), answer(p, checkId)])).toEqual(['ok', 'ok']);
        expect((await everything(p)).audit.filter((e: Row) => e['action'] === 'verification_report')).toHaveLength(1);
      }
    });
  });

  describe('UNKNOWN', () => {
    it('an id never given out, or given out for another sign-up, is refused with one line in the log; nothing is recorded', async () => {
      const [p, other] = [await signUp(), await signUp()];
      const [mine, theirs] = [(await given(p)).checkId, (await given(other)).checkId];
      const before = [await everything(p), await everything(other)];
      for (const checkId of ['00000000-0000-4000-8000-00000000abcd', theirs]) {
        const from = loose.logs.length;
        expect(await answer(p, checkId)).toBe('InvalidArgument');
        const said = loose.logs.slice(from).filter((l) => dump(l).includes(checkId));
        expect(said).toHaveLength(1);
        expect(said[0]).toMatchObject({ request_id: p.id, check_id: checkId });
        for (const secret of [p.number, p.last, p.email, other.number, other.last, other.email]) expect(dump(loose.logs.slice(from))).not.toContain(secret);
      }
      expect([await everything(p), await everything(other)]).toEqual(before);
      expect(await answer(p, mine)).toBe('ok');
    });

    it('text that is no id is refused, and is not repeated', async () => {
      const p = await signUp();
      const from = loose.logs.length;
      expect(await answer(p, 'not-an-id')).toBe('InvalidArgument');
      expect(dump(loose.logs.slice(from))).not.toContain('not-an-id');
      expect((await signup(p))['verification']).toBe('unchecked');
    });
  });

  describe('DECIDED', () => {
    it('rejected, removed or erased before its answer: refused as the contract says, with an id or without', async () => {
      const ends: [string, (p: Person) => Promise<unknown>][] = [
        ['rejected', (p) => m(loose).rejectSignup({ requestId: p.id }, APPROVER)],
        ['removed', async (p) => { await approve(p); await loose.pool.query(`UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`, [p.sub]); }],
        ['erased', async (p) => { await approve(p); await loose.pool.query(`SELECT * FROM signup_request_erase($1, 'sub-admin', $2, NULL)`, [p.id, ['nwfl-admin']]); }],
      ];
      for (const [what, end] of ends) {
        const p = await signUp();
        const { checkId } = await given(p);
        await end(p);
        const before = await everything(p);
        for (const id of [checkId, '']) expect(await answer(p, id), `${what}, ${id === '' ? 'no id' : 'id'}`).toBe('FailedPrecondition');
        expect(await everything(p), what).toEqual(before);
      }
    });

    it('a sign-up that gave no first name and is still there: a first-name answer is refused as before', async () => {
      const p = await signUp();
      const { rows } = await loose.pool.query<{ id: string }>(
        `INSERT INTO signup_request (sub, display_name, email, last_name, membership_number) VALUES ($1, 'Pat Sample', 'pat-ident@example.org', 'Sample', $2) RETURNING id`,
        [`sub-ident-none-${p.number}`, `7${p.number}`],
      );
      const none = { id: rows[0]?.id as string };
      expect(await answer(none, (await given(none)).checkId)).toBe('InvalidArgument');
      expect(await answer(none, '')).toBe('InvalidArgument');
    });
  });

  describe('RELEASES', () => {
    /** A service from before the ids reads none and sends none; so does one that was given its list by an API from before them. */
    const without = '';
    /** Lists on one API, answers on another: the release goes out between the two. */
    const walk = async (listed: () => Api, answered: () => Api, sends: boolean) => {
      const p = await signUp();
      const first = await given(p, listed());
      const one = await answer(p, sends ? first.checkId : without, FULL, answered());
      if (one !== 'ok') return { p, codes: [one] };
      await approve(p).catch(() => undefined);
      // The same again, as a service that did not hear the answer sends it.
      return { p, first: first.checkId, codes: [one, await answer(p, sends ? first.checkId : without, FULL, answered())] };
    };

    it.each([
      ['an API and a service from before the ids', () => loose, () => loose, false],
      ['an API with ids, a service without', () => loose, () => loose, false],
      ['both with ids, none required', () => loose, () => loose, true],
      ['both with ids, one required', () => strict, () => strict, true],
      ['listed, then the API that requires an id starts, then answered', () => loose, () => strict, true],
      ['listed with an id required, then the API goes back, then answered with it', () => strict, () => loose, true],
      ['listed with an id required, then both go back, then answered without', () => strict, () => loose, false],
    ] as const)('%s: recorded once, and the repeat is OK', async (_what, listed, answered, sends) => {
      const { p, codes } = await walk(listed, answered, sends);
      expect(codes).toEqual(['ok', 'ok']);
      expect(await signup(p)).toMatchObject({ verification: 'verified_local', names_confirmed: true });
      expect((await questions(p)).map((q) => [q['outcome'], q['digest']])).toEqual([['verified_local', null]]);
    });

    it('an id required and none sent: refused, one counted line with the sign-up\'s id only, still listed under its id', async () => {
      const p = await signUp();
      const { checkId } = await given(p, strict);
      const before = await everything(p);
      const counts: unknown[] = [];
      for (let i = 0; i < 2; i += 1) {
        const from = strict.logs.length;
        expect(await answer(p, without, FULL, strict)).toBe('InvalidArgument');
        const lines = strict.logs.slice(from).filter((l) => l['refused_without_id'] !== undefined);
        expect(lines).toHaveLength(1);
        expect(lines[0]?.['request_id']).toBe(p.id);
        counts.push(lines[0]?.['refused_without_id']);
        expect(dump(strict.logs.slice(from))).not.toContain(p.last);
      }
      expect(Number(counts[1])).toBe(Number(counts[0]) + 1);
      expect(await everything(p)).toEqual(before);
      expect((await given(p, strict)).checkId).toBe(checkId);
    });

    it('a fresh check, too: asked, listed, the other API starts, answered', async () => {
      for (const [listed, answered] of [[loose, strict], [strict, loose]] as const) {
        const p = await unanswered();
        expect(await ask(p, 'Ann', listed)).toBe('ok');
        const { checkId } = await given(p, listed);
        expect(await answer(p, checkId, FULL, answered)).toBe('ok');
        expect(await answer(p, checkId, FULL, listed)).toBe('ok');
        expect(await standing(p)).toEqual(OPENED);
      }
    });

    it('answered without an id, then the same answer comes again with it: OK, and nothing changes', async () => {
      const p = await signUp();
      const { checkId } = await given(p);
      expect(await answer(p, without)).toBe('ok');
      const before = await everything(p);
      expect(await answer(p, checkId)).toBe('ok');
      expect(await answer(p, checkId, { outcome: O.NOT_FOUND })).toBe('FailedPrecondition');
      expect(await everything(p)).toEqual(before);
    });

    it('answered through an API from before the ids, then rejected, then the same answer comes again with its id: OK', async () => {
      const p = await signUp();
      const { checkId } = await given(p);
      // As that API writes it: the sign-up, and nothing of the question.
      await loose.pool.query(`UPDATE signup_request SET verification = 'not_found', verified_on = '2026-10-22' WHERE id = $1`, [p.id]);
      await m(loose).rejectSignup({ requestId: p.id, seen: await seenOf(loose, p.id) }, APPROVER);
      const before = await signup(p);
      expect(await answer(p, checkId, { outcome: O.NOT_FOUND })).toBe('ok');
      expect(await answer(p, checkId, { outcome: O.ERROR })).toBe('FailedPrecondition');
      expect(await signup(p)).toEqual(before);
    });

    it('the fresh question given by an API from before the ids: the first one\'s answer is still the late one', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      await givenToChecker(loose, p.id);
      expect(await answer(p, p.first)).toBe('ok');
      expect((await everything(p)).late).toHaveLength(1);
      expect(await standing(p)).toEqual(SHUT);
      // Its own answer, from a service that was given no id.
      expect(await answer(p, without)).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('a fresh answer without an id leaves the first question open for its own', async () => {
      const p = await unanswered();
      expect(await ask(p, 'Ann')).toBe('ok');
      const { checkId } = await given(p);
      expect(await answer(p, without)).toBe('ok');
      expect(Object.fromEntries((await questions(p)).map((q) => [q['id'], q['outcome']]))).toEqual({ [p.first]: null, [checkId]: 'verified_local' });
      expect(await answer(p, p.first, { outcome: O.NOT_FOUND })).toBe('ok');
      expect(await standing(p)).toEqual(OPENED);
    });

    it('a late answer and a fresh one without ids close their own questions', async () => {
      const p = await unanswered();
      expect(await answer(p, without, { outcome: O.NOT_FOUND })).toBe('ok');
      expect(await ask(p, 'Zed')).toBe('ok');
      const { checkId } = await given(p);
      expect(await answer(p, without)).toBe('ok');
      expect(Object.fromEntries((await questions(p)).map((q) => [q['id'], q['outcome']]))).toEqual({ [p.first]: 'not_found', [checkId]: 'verified_local' });
    });

    it('with OFFICER_VERIFY off the ids are given and taken too, no first name goes out, and an approved sign-up takes no answer', async () => {
      const [p, late] = [await signUp(), await signUp()];
      const listed = await given(p, plain);
      expect(listed).toMatchObject({ firstName: '', checkId: expect.stringMatching(UUID) as string });
      expect(await answer(p, listed.checkId, FULL, plain)).toBe('ok');
      expect(await answer(p, listed.checkId, FULL, plain)).toBe('ok');
      expect((await signup(p))['verification']).toBe('verified_local');
      const old = (await given(late, plain)).checkId;
      await m(plain).approveSignup({ requestId: late.id }, APPROVER);
      expect(await answer(late, old, FULL, plain)).toBe('FailedPrecondition');
    });
  });

  describe('ERASED', () => {
    const left = (rows: Row[]) => rows.map((q) => [q['digest'], q['local_group'], q['first_name_matched'], q['conflicting_request_id']]);

    it('an open question and an answered one keep nothing said of the person', async () => {
      const p = await unanswered();
      expect(await answer(p, p.first)).toBe('ok');
      expect(await ask(p, 'Zed')).toBe('ok');
      await given(p);
      expect(left(await questions(p)).flat().filter((x) => x !== null)).toHaveLength(3);
      await m(loose).eraseSignup({ requestId: p.id }, ADMIN);
      expect(left(await questions(p))).toEqual([[null, null, null, null], [null, null, null, null]]);
    });

    it('an answer or a list, and an erasure, at the same moment: nothing stays', async () => {
      for (let i = 0; i < 24; i += 1) {
        const p = await signUp();
        const q = i % 2 === 0 ? (await given(p)).checkId : '';
        await approve(p);
        if (i % 2 === 1) expect(await ask(p, 'Zed')).toBe('ok');
        const other = () => (i % 2 === 0 ? answer(p, q) : code(v(loose).listPendingVerifications({}, VERIFIER)));
        const erase = () => code(m(loose).eraseSignup({ requestId: p.id }, ADMIN));
        const [a, b] = await Promise.all(i % 4 < 2 ? [other(), erase()] : [erase(), other()]);
        expect(i % 4 < 2 ? b : a).toBe('ok');
        expect(left(await questions(p)).flat().every((x) => x === null)).toBe(true);
      }
    }, 120_000);

    it('the digest differs for each question, and is in no log, audit row or answer', async () => {
      const p = await unanswered();
      const digest = (await questions(p))[0]?.['digest'] as string;
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(await ask(p, 'Ann')).toBe('ok');
      const item = await given(p);
      const next = (await questions(p)).find((q) => q['id'] === item.checkId)?.['digest'] as string;
      // The very same details under another id.
      expect(next).not.toBe(digest);
      const { rows } = await loose.pool.query(`SELECT to_jsonb(e)::text AS t FROM audit_event e`);
      for (const secret of [digest, next]) expect(dump([loose.logs, strict.logs, item, rows])).not.toContain(secret);
    });
  });
});
