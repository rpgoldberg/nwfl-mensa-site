// MEMBERS-PAGE (the API half): what the officers' members page reads and does.
//   - ListMembers: a name prefix (query) and a filter (everyone, due for the yearly check, guest members);
//     recheck_due_only still works. Each member carries an opaque id for the page's address (never the
//     number), whether an Admin granted them officer tools as a guest member, and (switched on) what their
//     reported local group makes them.
//   - GetMember: one member by that id, for every caller ListMembers admits; the profile (names, number,
//     local group) only for the Admin or the Membership Officer's seat, and each such read is audited by
//     ids alone. A missing, waiting or removed account is one NOT_FOUND.
//   - RemoveMember refuses the caller's own account; ConfirmMember and GrantAffiliate still do.
//   - RevokeAffiliate: the Admin alone, never on themselves, only a guest member an Admin granted officer
//     tools: back to a guest member, the grant cleared, audited. Anything else FAILED_PRECONDITION.
//   The role table: every caller kind x every call x the officer check on and off.
// Every name, subject and number here is made up.
import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier, VerifiedToken } from '../../src/auth/caller.js';
import { AccountRoute, LocalGroupStanding, MemberFilter, MemberStatus, MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MembershipVerifierService, VerificationOutcome } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { type Api, dump, startApi, givenToChecker } from '../helpers/api.js';
import { live } from '../helpers/pg.js';
import { accountId } from '../helpers/standing.js';

const CHAPTER = 'Northwest Florida Mensa';
const OTHER = 'Boston Mensa';
const person = (subject: string, groups: string[]): VerifiedToken => ({ client: 'site', subject, groups, scopes: [], name: `Sam ${subject}`, email: `${subject}@example.org` });
const STAFF = {
  admin: person(accountId('sub-mp-admin'), ['nwfl-members', 'nwfl-officers', 'nwfl-admin']),
  // The Membership Officer's seat, who also approves (as the seat does today).
  seat: person(accountId('sub-mp-seat'), ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers']),
  approver: person(accountId('sub-mp-approver'), ['nwfl-members', 'nwfl-membership-approvers']),
  // The seat without the approvers' group: not one ListMembers admits.
  seatonly: person(accountId('sub-mp-seatonly'), ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership']),
  officer: person(accountId('sub-mp-officer'), ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer']),
  webmaster: person(accountId('sub-mp-webmaster'), ['nwfl-members', 'nwfl-officers', 'nwfl-webmaster']),
  member: person(accountId('sub-mp-member'), ['nwfl-members']),
  guest: person(accountId('sub-mp-guest'), ['nwfl-members']),
} as const;
type Who = keyof typeof STAFF | 'anonymous' | 'machine';
const MACHINE: VerifiedToken = { client: 'verifier', subject: 'svc-nwfl-verifier', groups: [], scopes: ['membership.verify'] };
const verifier: TokenVerifier = {
  verify: (token) => {
    if (token === 'machine') return Promise.resolve(MACHINE);
    // joiner.<n> signs up plainly, invitee.<n> by an officer's invitation, officerx.<n> holds an officer power: a fresh person per test.
    const fresh = /^(joiner|invitee|officerx)\.(\d+)$/.exec(token);
    const groups = { joiner: ['nwfl-pending'], invitee: ['nwfl-users', 'nwfl-invited'], officerx: ['nwfl-members', 'nwfl-officers'] };
    if (fresh !== null) return Promise.resolve(person(accountId(`sub-mp-${token}`), groups[fresh[1] as keyof typeof groups]));
    const known = (STAFF as Record<string, VerifiedToken>)[token];
    return known === undefined ? Promise.reject(new Error('unknown token')) : Promise.resolve(known);
  },
};
const as = (who: Who | `joiner.${number}` | `invitee.${number}` | `officerx.${number}`): { headers: Record<string, string> } => (who === 'anonymous' ? { headers: {} } : { headers: { authorization: `Bearer ${who}` } });
const code = async (call: Promise<unknown>): Promise<string> =>
  call.then(
    () => 'ok',
    (error: unknown) => Code[ConnectError.from(error).code],
  );
/** The page's id for an account, as the API makes it: pinned here, so a change that breaks saved links fails. */
const idOf = (sub: string): string => createHash('sha256').update(`nwfl-member:${sub}`, 'utf8').digest('hex');

/** What a seeded account is. */
type Kind = 'rvc' | 'chapter' | 'guest' | 'unlisted' | 'granted' | 'invited_affiliate' | 'lapsed' | 'pending' | 'removed' | 'unchecked';

interface Seed {
  sub: string;
  id: string;
  number: string;
}

describe.skipIf(!live)('MEMBERS-PAGE: the API', () => {
  let on: Api;
  let off: Api;
  let n = 0;
  const next = (): number => (n += 1);

  /** A made-up account of the kind asked, its approved sign-up as the check left it; a number of its own. */
  const seed = async (api: Api, kind: Kind, options: { verifiedOn?: string | null; first?: string; last?: string; display?: string; sub?: string } = {}): Promise<Seed> => {
    const i = next();
    const sub = options.sub ?? accountId(`sub-mp-${kind}-${i}`);
    const number = String(81_000_000 + i);
    const verifiedOn = options.verifiedOn === undefined ? '2026-10-01' : options.verifiedOn;
    const status = { rvc: 'affiliate', chapter: 'member', guest: 'member', unlisted: 'member', granted: 'affiliate', invited_affiliate: 'affiliate', lapsed: 'lapsed', pending: 'pending', removed: 'removed', unchecked: 'member' }[kind];
    const approved = !['invited_affiliate', 'pending', 'rvc'].includes(kind);
    const granted = kind === 'granted' || kind === 'invited_affiliate' || kind === 'rvc';
    await api.pool.query(
      `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on, affiliate_granted_by_sub, affiliate_granted_at, removed_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, $5::date, $6, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END,
               CASE WHEN $2 = 'removed' THEN now() END)`,
      [sub, status, kind === 'invited_affiliate' ? 'invite' : kind === 'rvc' ? 'admin_grant' : 'signup', approved ? accountId('sub-mp-seat') : null, kind === 'pending' ? null : verifiedOn, granted ? accountId('sub-mp-admin') : null],
    );
    // An affiliated officer granted with no sign-up at all (the RVC): no profile.
    if (kind === 'rvc') return { sub, id: idOf(sub), number: '' };
    const verification = kind === 'chapter' || kind === 'lapsed' || kind === 'removed' ? 'verified_local' : kind === 'unchecked' ? 'unchecked' : 'verified_other_group';
    const groups: Partial<Record<Kind, string | null>> = { chapter: CHAPTER, lapsed: CHAPTER, removed: CHAPTER, unlisted: 'Madeup Lakes Mensa', unchecked: null };
    const localGroup = kind in groups ? groups[kind] : OTHER;
    const first = options.first ?? 'Pat';
    const last = options.last ?? `Madeup${i}`;
    await api.pool.query(
      `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number, verification, verified_on, local_group, first_name_matched,
         decision, decided_at, decided_by_sub)
       VALUES ($1, $2, $1 || '@example.org', $3, $4, $5, $6, CASE WHEN $6 <> 'unchecked' THEN '2026-10-01'::date END, $7, CASE WHEN $6 <> 'unchecked' THEN true END,
               $8, CASE WHEN $8 <> 'pending' THEN now() END, CASE WHEN $8 <> 'pending' THEN '${accountId('sub-mp-seat')}' END)`,
      [sub, options.display ?? `${first} ${last}`, first, last, number, verification, localGroup, kind === 'pending' ? 'pending' : 'approved'],
    );
    return { sub, id: idOf(sub), number };
  };

  const accountOf = async (api: Api, sub: string) =>
    (
      await api.pool.query<{ status: string; affiliate_granted_by_sub: string | null; affiliate_granted_at: Date | null; approved_by_sub: string | null; verified_on: string | null }>(
        `SELECT status, affiliate_granted_by_sub, affiliate_granted_at, approved_by_sub, verified_on::text AS verified_on FROM member_account WHERE sub = $1`,
        [sub],
      )
    ).rows[0];
  const audits = async (api: Api, sub: string, action: string) =>
    (
      await api.pool.query<{ actor_sub: string; subject_kind: string; subject_id: string; from_state: string | null; to_state: string | null }>(
        `SELECT actor_sub, subject_kind, subject_id, from_state, to_state FROM audit_event WHERE subject_id = $1 AND action = $2 ORDER BY at, id`,
        [sub, action],
      )
    ).rows;
  const m = (api: Api) => api.client(MembershipService);

  beforeAll(async () => {
    on = await startApi('nwfl_mp_on', { verifier, officerVerify: true });
    off = await startApi('nwfl_mp_off', { verifier });
    // The staff are verified chapter members (switched on, a power needs it); the guest is a guest member.
    for (const api of [on, off]) {
      for (const [who, token] of Object.entries(STAFF)) await seed(api, who === 'guest' ? 'guest' : 'chapter', { sub: token.subject, first: 'Sam', last: `Staff${who}` });
    }
  });

  afterAll(async () => {
    await on?.close();
    await off?.close();
  });

  describe('ListMembers', () => {
    it('gives each member an opaque id for the address, never the number nor the subject', async () => {
      const a = await seed(on, 'chapter');
      const listed = (await m(on).listMembers({}, as('approver'))).members.find((row) => row.subject === a.sub);
      expect(listed?.id).toBe(a.id);
      expect(listed?.id).toMatch(/^[0-9a-f]{64}$/);
      expect(listed?.id).not.toContain(a.number);
      expect(listed?.id).not.toContain(a.sub);
    });

    it('says what the reported local group makes each member (switched on), and nothing switched off', async () => {
      const chapter = await seed(on, 'chapter');
      const guest = await seed(on, 'guest');
      const unlisted = await seed(on, 'unlisted');
      const unchecked = await seed(on, 'unchecked');
      const rows = new Map((await m(on).listMembers({}, as('approver'))).members.map((row) => [row.subject, row]));
      expect(rows.get(chapter.sub)?.localGroupStanding).toBe(LocalGroupStanding.CHAPTER);
      expect(rows.get(guest.sub)?.localGroupStanding).toBe(LocalGroupStanding.GUEST);
      expect(rows.get(unlisted.sub)?.localGroupStanding).toBe(LocalGroupStanding.GUEST_UNLISTED);
      expect(rows.get(unchecked.sub)?.localGroupStanding).toBe(LocalGroupStanding.UNSPECIFIED);
      const offGuest = await seed(off, 'guest');
      const offRow = (await m(off).listMembers({}, as('approver'))).members.find((row) => row.subject === offGuest.sub);
      expect(offRow?.localGroupStanding).toBe(LocalGroupStanding.UNSPECIFIED);
    });

    it('says granted exactly where RevokeAffiliate would end the tools: a guest an Admin granted, approved first or straight from waiting', async () => {
      const granted = await seed(on, 'granted');
      const fromWaiting = await seed(on, 'invited_affiliate');
      const rvc = await seed(on, 'rvc');
      const guest = await seed(on, 'guest');
      const rows = new Map((await m(on).listMembers({}, as('approver'))).members.map((row) => [row.subject, row]));
      expect(rows.get(granted.sub)).toMatchObject({ granted: true, status: MemberStatus.AFFILIATE });
      expect(rows.get(fromWaiting.sub)).toMatchObject({ granted: true, status: MemberStatus.AFFILIATE });
      expect(rows.get(rvc.sub)).toMatchObject({ granted: false, status: MemberStatus.AFFILIATE });
      expect(rows.get(guest.sub)?.granted).toBe(false);
      // Switched off no guest is known, and RevokeAffiliate refuses: never granted.
      const offGranted = await seed(off, 'granted');
      expect((await m(off).listMembers({}, as('approver'))).members.find((row) => row.subject === offGranted.sub)?.granted).toBe(false);
    });

    it('finds by a name prefix: the first name, the last name or a word of the display name, any case, NFC', async () => {
      const zoe = await seed(on, 'chapter', { first: 'Zoë', last: 'Quillfeather', display: 'Zoë Quillfeather' });
      const other = await seed(on, 'chapter', { first: 'Pat', last: 'Quintwood', display: 'Pat Quintwood' });
      const subjects = async (query: string) => (await m(on).listMembers({ query }, as('approver'))).members.map((row) => row.subject);
      expect(await subjects('quillf')).toEqual([zoe.sub]);
      expect(await subjects('QUI')).toEqual(expect.arrayContaining([zoe.sub, other.sub]));
      // Decomposed (e + combining diaeresis) finds the composed name.
      expect(await subjects('Zoe\u0308')).toEqual([zoe.sub]);
      expect(await subjects('  zoë  ')).toEqual([zoe.sub]);
      // Never inside a word, never by the number.
      expect(await subjects('illfeather')).toEqual([]);
      expect(await subjects(zoe.number)).toEqual([]);
      expect(await subjects(zoe.number.slice(0, 4))).toEqual([]);
      // Empty is everyone.
      expect((await subjects('')).length).toBeGreaterThan(2);
    });

    it('refuses a query over 80 characters or with a hidden character, in words that never echo it', async () => {
      const long = 'q'.repeat(81);
      await expect(m(on).listMembers({ query: long }, as('approver'))).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'a name to find is at most 80 characters' });
      expect(await code(m(on).listMembers({ query: 'q'.repeat(80) }, as('approver')))).toBe('ok');
      await expect(m(on).listMembers({ query: 'Pat\u0000' }, as('approver'))).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'a name to find has a hidden character' });
      // Composed to NFC before it is counted: 80 decomposed letters are 80, not 160.
      expect(await code(m(on).listMembers({ query: 'e\u0308'.repeat(80) }, as('approver')))).toBe('ok');
    });

    it('RECHECK_DUE: verified more than 12 months ago (fixed clock 2026-10-22), the 13th month included, undated too', async () => {
      const edge = await seed(off, 'chapter', { verifiedOn: '2025-10-22' });
      const past = await seed(off, 'chapter', { verifiedOn: '2025-10-21' });
      const graceEnd = await seed(off, 'chapter', { verifiedOn: '2025-09-22' });
      const lapsed = await seed(off, 'chapter', { verifiedOn: '2025-09-21' });
      // A lapsed account with no date at all (a member always has one, 0005): due.
      const undated = await seed(off, 'lapsed', { verifiedOn: null });
      const due = async (request: object) => new Set((await m(off).listMembers(request, as('approver'))).members.map((row) => row.subject));
      for (const request of [{ filter: MemberFilter.RECHECK_DUE }, { recheckDueOnly: true }, { recheckDueOnly: true, filter: MemberFilter.ALL }]) {
        const got = await due(request);
        expect(got.has(edge.sub), JSON.stringify(request)).toBe(false);
        for (const seeded of [past, graceEnd, lapsed]) expect(got.has(seeded.sub), JSON.stringify(request)).toBe(true);
      }
      const rows = new Map((await m(off).listMembers({ filter: MemberFilter.ALL }, as('approver'))).members.map((row) => [row.subject, row]));
      expect(rows.get(edge.sub)?.recheckDue).toBe(false);
      expect(rows.get(past.sub)?.recheckDue).toBe(true);
      expect(rows.get(lapsed.sub)?.recheckDue).toBe(true);
      expect(rows.get(undated.sub)?.recheckDue).toBe(true);
    });

    it('GUESTS: guest standing, listed or not, granted or not; never the chapter, an unchecked or an invited affiliate', async () => {
      const guest = await seed(on, 'guest');
      const unlisted = await seed(on, 'unlisted');
      const granted = await seed(on, 'granted');
      const chapter = await seed(on, 'chapter');
      const unchecked = await seed(on, 'unchecked');
      const got = new Set((await m(on).listMembers({ filter: MemberFilter.GUESTS }, as('approver'))).members.map((row) => row.subject));
      for (const seeded of [guest, unlisted, granted]) expect(got.has(seeded.sub)).toBe(true);
      for (const seeded of [chapter, unchecked]) expect(got.has(seeded.sub)).toBe(false);
      expect(got.has(STAFF.guest.subject)).toBe(true);
      expect(got.has(STAFF.admin.subject)).toBe(false);
    });

    it('GUESTS needs the officer check: switched off, FAILED_PRECONDITION; an unknown filter is INVALID_ARGUMENT', async () => {
      await expect(m(off).listMembers({ filter: MemberFilter.GUESTS }, as('approver'))).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await code(m(on).listMembers({ filter: 99 as MemberFilter }, as('approver')))).toBe('InvalidArgument');
    });

    it('matches the typed first and last name only for the Admin and the Membership Officer; anyone else, the shown name alone', async () => {
      // Shown as one name, typed as another: the typed one is the profile's, which a plain approver never reads.
      const hidden = await seed(on, 'chapter', { first: 'Wilhelmina', last: 'Quennellby', display: 'Bobby Shown' });
      const found = async (who: 'admin' | 'seat' | 'approver', query: string) =>
        (await m(on).listMembers({ query }, as(who))).members.some((row) => row.subject === hidden.sub);
      for (const query of ['w', 'wil', 'Wilhelmina', 'q', 'quenn', 'Quennellby', 'Wilhelmina Quennellby', 'Wilhelmina Q']) {
        expect(await found('approver', query), query).toBe(false);
        for (const who of ['admin', 'seat'] as const) expect(await found(who, query), `${who} ${query}`).toBe(true);
      }
      // The shown name finds them for everyone.
      for (const who of ['admin', 'seat', 'approver'] as const) {
        expect(await found(who, 'bobby'), who).toBe(true);
        expect(await found(who, 'shown'), who).toBe(true);
        expect(await found(who, 'Bobby Shown'), who).toBe(true);
      }
    });

    it('finds by a full name, or its end, as people type it', async () => {
      const dorothea = await seed(on, 'chapter', { first: 'Dorothea', last: 'Van Der Kelm', display: 'Dorothea Van Der Kelm' });
      const subjects = async (query: string) => (await m(on).listMembers({ query }, as('approver'))).members.map((row) => row.subject);
      for (const query of ['Dorothea', 'Dorothea Van', 'Dorothea Van Der Kelm', 'dorothea van der k', 'Van Der Kelm', 'van der', 'der kelm', 'Kelm']) {
        expect(await subjects(query), query).toContain(dorothea.sub);
      }
      // Still the start of a word, never the inside of one.
      expect(await subjects('orothea')).not.toContain(dorothea.sub);
      expect(await subjects('Dorothea Kelm')).not.toContain(dorothea.sub);
    });

    it('counts the 80 characters as characters: 80 emoji are a name to find, 81 are not', async () => {
      expect(await code(m(on).listMembers({ query: '\u{1F600}'.repeat(80) }, as('approver')))).toBe('ok');
      expect(await code(m(on).listMembers({ query: '\u{1F600}'.repeat(81) }, as('approver')))).toBe('InvalidArgument');
    });

    it('lists by shown name, then by subject', async () => {
      const b = await seed(off, 'chapter', { display: 'Ordertest Bravo', sub: 'sub-mp-order-a' });
      const a = await seed(off, 'chapter', { display: 'Ordertest Alpha', sub: 'sub-mp-order-b' });
      const a2 = await seed(off, 'chapter', { display: 'Ordertest Alpha', sub: 'sub-mp-order-0' });
      expect((await m(off).listMembers({ query: 'ordertest' }, as('approver'))).members.map((row) => row.subject)).toEqual([a2.sub, a.sub, b.sub]);
    });

    it('combines the name and the filter', async () => {
      const a = await seed(on, 'guest', { first: 'Ximena', last: 'Vantwell', display: 'Ximena Vantwell' });
      await seed(on, 'chapter', { first: 'Ximena', last: 'Vantrow', display: 'Ximena Vantrow' });
      expect((await m(on).listMembers({ query: 'xim', filter: MemberFilter.GUESTS }, as('approver'))).members.map((row) => row.subject)).toEqual([a.sub]);
    });
  });

  describe('GetMember', () => {
    it('gives the member to every caller ListMembers admits, the profile only to the Admin and the seat', async () => {
      const target = await seed(on, 'guest', { first: 'Rowan', last: 'Testerly' });
      for (const who of ['admin', 'seat'] as const) {
        const got = await m(on).getMember({ id: target.id }, as(who));
        expect(got.member).toMatchObject({ subject: target.sub, id: target.id, status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP, localGroupStanding: LocalGroupStanding.GUEST });
        expect(got.profile).toMatchObject({ firstName: 'Rowan', lastName: 'Testerly', membershipNumber: target.number, localGroup: OTHER });
      }
      const plain = await m(on).getMember({ id: target.id }, as('approver'));
      expect(plain.member?.subject).toBe(target.sub);
      expect(plain.profile).toBeUndefined();
      expect(dump(plain)).not.toContain(target.number);
    });

    it('switched off, the profile carries no local group, and the member no standing', async () => {
      const target = await seed(off, 'guest');
      const got = await m(off).getMember({ id: target.id }, as('admin'));
      expect(got.profile).toMatchObject({ membershipNumber: target.number, localGroup: '' });
      expect(got.member?.localGroupStanding).toBe(LocalGroupStanding.UNSPECIFIED);
    });

    it('audits each profile read as member_viewed by ids alone; a member-only read is not audited', async () => {
      const target = await seed(on, 'chapter');
      await m(on).getMember({ id: target.id }, as('approver'));
      expect(await audits(on, target.sub, 'member_viewed')).toEqual([]);
      await m(on).getMember({ id: target.id }, as('admin'));
      await m(on).getMember({ id: target.id }, as('seat'));
      expect(await audits(on, target.sub, 'member_viewed')).toEqual([
        { actor_sub: STAFF.admin.subject, subject_kind: 'member_account', subject_id: target.sub, from_state: null, to_state: null },
        { actor_sub: STAFF.seat.subject, subject_kind: 'member_account', subject_id: target.sub, from_state: null, to_state: null },
      ]);
    });

    it('a member with no profile (never signed up): the member, no profile, no audit row', async () => {
      const sub = accountId(`sub-mp-nosignup-${next()}`);
      await on.pool.query(`INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'invite', '${accountId('sub-mp-seat')}', now(), '2026-10-01')`, [sub]);
      const got = await m(on).getMember({ id: idOf(sub) }, as('admin'));
      expect(got.member).toMatchObject({ subject: sub, displayName: '', email: '' });
      expect(got.profile).toBeUndefined();
      expect(await audits(on, sub, 'member_viewed')).toEqual([]);
    });

    it('a profile whose check reported no local group says none', async () => {
      const target = await seed(on, 'unchecked');
      const got = await m(on).getMember({ id: target.id }, as('seat'));
      expect(got.profile).toMatchObject({ membershipNumber: target.number, localGroup: '' });
      expect(got.member?.localGroupStanding).toBe(LocalGroupStanding.UNSPECIFIED);
    });

    it('NOT_FOUND alike for a missing, a waiting and a removed account; a malformed id is INVALID_ARGUMENT', async () => {
      const pending = await seed(on, 'pending');
      const removed = await seed(on, 'removed');
      const errors = [];
      for (const id of [idOf(accountId('sub-mp-nobody')), pending.id, removed.id]) {
        errors.push(await m(on).getMember({ id }, as('admin')).then(() => 'ok', (error: unknown) => {
          const e = ConnectError.from(error);
          return `${Code[e.code]}: ${e.rawMessage}`;
        }));
      }
      expect(new Set(errors)).toEqual(new Set(['NotFound: member not found']));
      for (const id of ['', 'x', idOf('a').toUpperCase(), `${idOf('a')}0`, removed.sub, removed.number]) {
        expect(await code(m(on).getMember({ id }, as('admin'))), id).toBe('InvalidArgument');
      }
      expect(await audits(on, removed.sub, 'member_viewed')).toEqual([]);
    });
  });

  describe('RemoveMember', () => {
    it('refuses the caller\'s own account, in words, and leaves it as it was', async () => {
      for (const who of ['seat', 'approver', 'admin'] as const) {
        await expect(m(on).removeMember({ subject: STAFF[who].subject }, as(who))).rejects.toMatchObject({ code: Code.PermissionDenied, rawMessage: 'no one removes their own account' });
        expect((await accountOf(on, STAFF[who].subject))?.status).toBe('member');
      }
    });

    it('a replay is refused: the second removal is FAILED_PRECONDITION', async () => {
      const target = await seed(on, 'chapter');
      expect(await code(m(on).removeMember({ subject: target.sub }, as('approver')))).toBe('ok');
      expect(await code(m(on).removeMember({ subject: target.sub }, as('approver')))).toBe('FailedPrecondition');
    });
  });

  describe('ConfirmMember and GrantAffiliate keep their own refusals', () => {
    it('no one confirms or grants themselves', async () => {
      expect(await code(m(on).confirmMember({ subject: STAFF.seat.subject }, as('seat')))).toBe('PermissionDenied');
      expect(await code(m(on).grantAffiliate({ subject: STAFF.admin.subject }, as('admin')))).toBe('PermissionDenied');
    });

    it('a grant on a chapter member, an already granted guest or an invited affiliate is FAILED_PRECONDITION', async () => {
      for (const kind of ['chapter', 'granted', 'invited_affiliate'] as const) {
        const target = await seed(on, kind);
        expect(await code(m(on).grantAffiliate({ subject: target.sub }, as('admin'))), kind).toBe('FailedPrecondition');
      }
    });
  });

  describe('RevokeAffiliate', () => {
    it('returns a granted guest member to a guest member: the grant cleared, audited, the 0005 CHECK held', async () => {
      const target = await seed(on, 'granted', { verifiedOn: '2026-09-15' });
      const approvedAt = async () => (await on.pool.query<{ approved_at: Date }>(`SELECT approved_at FROM member_account WHERE sub = $1`, [target.sub])).rows[0]!.approved_at;
      await on.pool.query(`UPDATE member_account SET approved_at = '2026-09-15T15:00:00Z' WHERE sub = $1`, [target.sub]);
      const { account } = await m(on).revokeAffiliate({ id: target.id }, as('admin'));
      // Approved before the grant: that approval stays, its time too.
      expect((await approvedAt()).toISOString()).toBe('2026-09-15T15:00:00.000Z');
      expect(account).toMatchObject({ status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP, verifiedOn: { year: 2026, month: 9, day: 15 }, localGroupStanding: LocalGroupStanding.GUEST });
      expect(await accountOf(on, target.sub)).toEqual({ status: 'member', affiliate_granted_by_sub: null, affiliate_granted_at: null, approved_by_sub: accountId('sub-mp-seat'), verified_on: '2026-09-15' });
      expect(await audits(on, target.sub, 'affiliate_revoked')).toEqual([
        { actor_sub: STAFF.admin.subject, subject_kind: 'member_account', subject_id: target.sub, from_state: 'affiliate', to_state: 'member' },
      ]);
      // The Admin may grant again: the guest path is open once more.
      expect(await code(m(on).grantAffiliate({ subject: target.sub }, as('admin')))).toBe('ok');
    });

    it('a replay is FAILED_PRECONDITION and changes nothing', async () => {
      const target = await seed(on, 'granted');
      expect(await code(m(on).revokeAffiliate({ id: target.id }, as('admin')))).toBe('ok');
      expect(await code(m(on).revokeAffiliate({ id: target.id }, as('admin')))).toBe('FailedPrecondition');
      expect(await audits(on, target.sub, 'affiliate_revoked')).toHaveLength(1);
    });

    it('refuses everyone but a granted guest: a chapter member, a plain guest, an affiliate with no sign-up, a lapsed account', async () => {
      for (const kind of ['chapter', 'guest', 'unlisted', 'rvc', 'lapsed', 'unchecked'] as const) {
        const target = await seed(on, kind);
        const before = await accountOf(on, target.sub);
        expect(await code(m(on).revokeAffiliate({ id: target.id }, as('admin'))), kind).toBe('FailedPrecondition');
        expect(await accountOf(on, target.sub), kind).toEqual(before);
      }
    });

    it('ends the tools of a guest granted straight from a waiting sign-up: the grant recorded as the approval, so the 0005 CHECK holds', async () => {
      const target = await seed(on, 'invited_affiliate');
      // The database refuses such an account as a member without an approval: the revoke must record one.
      await expect(on.pool.query(`UPDATE member_account SET status = 'member', affiliate_granted_by_sub = NULL, affiliate_granted_at = NULL WHERE sub = $1`, [target.sub])).rejects.toMatchObject({
        code: '23514',
      });
      const grantedAt = (await on.pool.query<{ at: Date }>(`SELECT affiliate_granted_at AS at FROM member_account WHERE sub = $1`, [target.sub])).rows[0]?.at;
      const { account } = await m(on).revokeAffiliate({ id: target.id }, as('admin'));
      expect(account).toMatchObject({ status: MemberStatus.MEMBER, route: AccountRoute.INVITE, localGroupStanding: LocalGroupStanding.GUEST });
      const row = (await on.pool.query<{ status: string; approved_by_sub: string; approved_at: Date; g: string | null }>(
        `SELECT status, approved_by_sub, approved_at, affiliate_granted_by_sub AS g FROM member_account WHERE sub = $1`,
        [target.sub],
      )).rows[0];
      // The Admin whose grant answered the sign-up, at the grant's time.
      expect(row).toEqual({ status: 'member', approved_by_sub: accountId('sub-mp-admin'), approved_at: grantedAt, g: null });
      expect(await audits(on, target.sub, 'affiliate_revoked')).toHaveLength(1);
    });

    it('the real path: a guest the Admin granted from waiting is granted, revoked, and a guest member after', async () => {
      const token = `joiner.${next()}` as const;
      const sub = accountId(`sub-mp-${token}`);
      const { requestId } = await m(on).submitSignup({ membershipNumber: String(82_000_000 + next()), lastName: 'Madeup', firstName: 'Pat' }, as(token));
      await on.client(MembershipVerifierService).reportVerification({ requestId, outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, firstNameMatched: true, localGroup: OTHER }, as('machine'));
      expect(await code(m(on).grantAffiliate({ subject: sub }, as('admin')))).toBe('ok');
      const listed = async () => (await m(on).listMembers({ filter: MemberFilter.GUESTS }, as('admin'))).members.find((row) => row.subject === sub);
      expect(await listed()).toMatchObject({ granted: true, status: MemberStatus.AFFILIATE });
      expect(await code(m(on).revokeAffiliate({ id: idOf(sub) }, as('admin')))).toBe('ok');
      expect(await listed()).toMatchObject({ granted: false, status: MemberStatus.MEMBER, localGroupStanding: LocalGroupStanding.GUEST });
      expect((await accountOf(on, sub))?.approved_by_sub).toBe(STAFF.admin.subject);
    });

    it('refuses one granted from waiting whom no approver could approve by hand: an invitation whose first name did not match', async () => {
      const token = `invitee.${next()}` as const;
      const sub = accountId(`sub-mp-${token}`);
      const { requestId } = await m(on).submitSignup({ membershipNumber: String(82_000_000 + next()), lastName: 'Madeup', firstName: 'Pat' }, as(token));
      await on.client(MembershipVerifierService).reportVerification({ requestId, outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, firstNameMatched: false, localGroup: OTHER }, as('machine'));
      expect(await code(m(on).grantAffiliate({ subject: sub }, as('admin')))).toBe('ok');
      expect((await m(on).getMember({ id: idOf(sub) }, as('admin'))).member?.granted).toBe(false);
      const before = await accountOf(on, sub);
      expect(await code(m(on).revokeAffiliate({ id: idOf(sub) }, as('admin')))).toBe('FailedPrecondition');
      expect(await accountOf(on, sub)).toEqual(before);
    });

    it('refuses one granted from waiting whom the check did not confirm (not found): no guest standing', async () => {
      const token = `joiner.${next()}` as const;
      const sub = accountId(`sub-mp-${token}`);
      const { requestId } = await m(on).submitSignup({ membershipNumber: String(82_000_000 + next()), lastName: 'Madeup', firstName: 'Pat' }, as(token));
      await on.client(MembershipVerifierService).reportVerification({ requestId, outcome: VerificationOutcome.NOT_FOUND }, as('machine'));
      expect(await code(m(on).grantAffiliate({ subject: sub }, as('admin')))).toBe('ok');
      expect((await m(on).getMember({ id: idOf(sub) }, as('admin'))).member?.granted).toBe(false);
      expect(await code(m(on).revokeAffiliate({ id: idOf(sub) }, as('admin')))).toBe('FailedPrecondition');
    });

    it('refuses a granted guest whose fresh check now names the chapter (not a guest any more), and says not granted', async () => {
      // Real calls: an officer confirmed in another group, but not in full (no first-name answer), approved as a guest and
      // granted; their fresh check then places them in the chapter's own group.
      const token = `officerx.${next()}` as const;
      const sub = accountId(`sub-mp-${token}`);
      const number = String(82_000_000 + next());
      const verify = on.client(MembershipVerifierService);
      const { requestId } = await m(on).submitSignup({ membershipNumber: number, lastName: 'Madeup', firstName: 'Pat' }, as(token));
      await verify.reportVerification({ requestId, outcome: VerificationOutcome.VERIFIED_OTHER_GROUP, localGroup: OTHER }, as('machine'));
      expect(await code(m(on).approveSignup({ requestId }, as('seat')))).toBe('ok');
      expect(await code(m(on).grantAffiliate({ subject: sub }, as('admin')))).toBe('ok');
      expect((await m(on).getMember({ id: idOf(sub) }, as('admin'))).member?.granted).toBe(true);
      expect(await code(m(on).submitSignup({ membershipNumber: number, lastName: 'Madeup', firstName: 'Pat' }, as(token)))).toBe('ok');
      await givenToChecker(on, requestId);
      expect(await code(verify.reportVerification({ requestId, outcome: VerificationOutcome.VERIFIED_LOCAL, firstNameMatched: true, localGroup: CHAPTER }, as('machine')))).toBe('ok');
      const got = (await m(on).getMember({ id: idOf(sub) }, as('admin'))).member;
      expect(got).toMatchObject({ granted: false, localGroupStanding: LocalGroupStanding.CHAPTER });
      const before = await accountOf(on, sub);
      expect(await code(m(on).revokeAffiliate({ id: idOf(sub) }, as('admin')))).toBe('FailedPrecondition');
      expect(await accountOf(on, sub)).toEqual(before);
    });

    it('eight revokes at once: exactly one ends the tools, with one audit row', async () => {
      for (let round = 0; round < 3; round += 1) {
        const target = await seed(on, round === 0 ? 'invited_affiliate' : 'granted');
        const answers = await Promise.all(Array.from({ length: 8 }, () => code(m(on).revokeAffiliate({ id: target.id }, as('admin')))));
        expect(answers.filter((answer) => answer === 'ok'), JSON.stringify(answers)).toHaveLength(1);
        expect(answers.filter((answer) => answer !== 'ok').every((answer) => answer === 'FailedPrecondition')).toBe(true);
        expect(await audits(on, target.sub, 'affiliate_revoked')).toHaveLength(1);
      }
    });

    it('refuses an affiliate on the grant\'s own route (admin_grant), whatever else it holds', async () => {
      const target = await seed(on, 'granted');
      await on.pool.query(`UPDATE member_account SET route = 'admin_grant' WHERE sub = $1`, [target.sub]);
      expect(await code(m(on).revokeAffiliate({ id: target.id }, as('admin')))).toBe('FailedPrecondition');
    });

    it('the Admin never revokes themselves; a missing or removed account is NOT_FOUND; a malformed id INVALID_ARGUMENT', async () => {
      await expect(m(on).revokeAffiliate({ id: idOf(STAFF.admin.subject) }, as('admin'))).rejects.toMatchObject({ code: Code.PermissionDenied, rawMessage: 'no one revokes their own officer tools' });
      const removed = await seed(on, 'removed');
      expect(await code(m(on).revokeAffiliate({ id: idOf(accountId('sub-mp-nobody')) }, as('admin')))).toBe('NotFound');
      expect(await code(m(on).revokeAffiliate({ id: removed.id }, as('admin')))).toBe('NotFound');
      expect(await code(m(on).revokeAffiliate({ id: removed.sub }, as('admin')))).toBe('InvalidArgument');
    });

    it('switched off: FAILED_PRECONDITION for the Admin (no guest is known), changing nothing', async () => {
      const target = await seed(off, 'granted');
      await expect(m(off).revokeAffiliate({ id: target.id }, as('admin'))).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect((await accountOf(off, target.sub))?.status).toBe('affiliate');
    });
  });

  describe('the role table: every caller x every call x the officer check on and off', () => {
    // What each call answers: 'ok' or the code. FailedPrecondition/NotFound mean the caller passed the role check.
    const ALLOWED_LIST = new Set<Who>(['admin', 'seat', 'approver']);
    const expected = (who: Who, call: string, switchedOn: boolean): string => {
      if (who === 'anonymous') return 'Unauthenticated';
      if (call === 'revoke') return who === 'admin' ? (switchedOn ? 'ok' : 'FailedPrecondition') : 'PermissionDenied';
      if (call === 'grant') return who === 'admin' || (!switchedOn && who === 'webmaster') ? 'ok' : 'PermissionDenied';
      return ALLOWED_LIST.has(who) ? 'ok' : 'PermissionDenied';
    };
    const WHO: Who[] = ['admin', 'seat', 'approver', 'seatonly', 'officer', 'webmaster', 'member', 'guest', 'anonymous', 'machine'];

    for (const switchedOn of [true, false]) {
      it(`switched ${switchedOn ? 'on' : 'off'}`, async () => {
        const api = switchedOn ? on : off;
        const table: Record<string, Record<string, string>> = {};
        const wrong: string[] = [];
        for (const who of WHO) {
          table[who] = {};
          const calls: Record<string, () => Promise<unknown>> = {
            list: async () => m(api).listMembers({}, as(who)),
            get: async () => m(api).getMember({ id: (await seed(api, 'chapter')).id }, as(who)),
            remove: async () => m(api).removeMember({ subject: (await seed(api, 'chapter')).sub }, as(who)),
            confirm: async () => m(api).confirmMember({ subject: (await seed(api, 'chapter', { verifiedOn: '2025-06-01' })).sub }, as(who)),
            grant: async () => m(api).grantAffiliate({ subject: (await seed(api, switchedOn ? 'guest' : 'lapsed')).sub }, as(who)),
            revoke: async () => m(api).revokeAffiliate({ id: (await seed(api, 'granted')).id }, as(who)),
          };
          for (const [name, run] of Object.entries(calls)) {
            const got = await code(run());
            table[who][name] = got;
            if (got !== expected(who, name, switchedOn)) wrong.push(`${who} ${name}: ${got}, expected ${expected(who, name, switchedOn)}`);
          }
        }
        expect(wrong, JSON.stringify(table)).toEqual([]);
      });
    }

    it('the profile: the Admin and the seat, on and off; never a plain approver', async () => {
      for (const api of [on, off]) {
        const target = await seed(api, 'chapter');
        for (const who of ['admin', 'seat', 'approver'] as const) {
          const got = await m(api).getMember({ id: target.id }, as(who));
          expect(got.profile !== undefined, who).toBe(who !== 'approver');
        }
      }
    });
  });

  describe('the number never leaks', () => {
    it('not to a plain approver, through the list, a search or a member read', async () => {
      const target = await seed(on, 'granted');
      const said = [
        await m(on).listMembers({}, as('approver')),
        await m(on).listMembers({ filter: MemberFilter.GUESTS }, as('approver')),
        await m(on).listMembers({ query: 'Pat' }, as('approver')),
        await m(on).getMember({ id: target.id }, as('approver')),
      ];
      for (const answer of said) expect(dump(answer)).not.toContain(target.number);
    });

    it('in no error message, audit row or log line, through every call above', async () => {
      const numbers = (await on.pool.query<{ membership_number: string }>(`SELECT membership_number FROM signup_request WHERE membership_number IS NOT NULL`)).rows.map((r) => r.membership_number);
      expect(numbers.length).toBeGreaterThan(20);
      for (const api of [on, off]) {
        const audit = JSON.stringify((await api.pool.query(`SELECT * FROM audit_event`)).rows);
        const logged = JSON.stringify(api.logs);
        for (const number of numbers) {
          expect(audit).not.toContain(number);
          expect(logged).not.toContain(number);
        }
      }
      // An id made of a number is refused in words that do not echo it.
      const error = await m(on).getMember({ id: numbers[0] as string }, as('admin')).catch((e: unknown) => ConnectError.from(e));
      expect((error as ConnectError).rawMessage).not.toContain(numbers[0]);
    });
  });
});
