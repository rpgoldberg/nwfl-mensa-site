// W-SIGNUP: the words and checks of the first-sign-in page (/account) and the approvers' queue
// (/officer-area/sign-ups), checked here on the server (both pages work with no script).
import { describe, expect, it } from 'vitest';
import { newSession } from '../../server/session.mjs';
import { TokenStore } from '../../server/token-store.mjs';
import { ApiUnavailable } from './api/client';
import { type MembershipApi, type MyAccount, type MyStanding, MembershipSignInAgain, type PendingSignup } from './api/membership';
import type { Tokens } from './auth/oidc';
import {
  ACCOUNT_PATH,
  CHECK_TEXT,
  DECISION_REFUSED,
  NOT_AN_APPROVER,
  REJECTED_LISTED_MAX,
  REOPEN_REFUSED,
  ROUTE_TEXT,
  NUMBER_LOCKED,
  PROFILE_REFUSED,
  PROFILE_SAVED,
  REJECTED_CONTACT,
  SIGNUP_REFUSED,
  STANDING_TEXT,
  WAITING,
  GUEST_APPROVAL,
  GUEST_TEXT,
  INVITE_UNCONFIRMED,
  FRESH_CHECK_ASKED,
  checksLeftText,
  CHECKS_USED_QUEUED,
  CHECKS_USED_REJECT,
  FRESH_CHECK_QUEUED,
  FRESH_CHECK_REJECT,
  freshCheckOf,
  FRESH_CHECK_REFUSED,
  OFFICER_CHECK_CONTACT,
  OFFICER_CHECK_NOTICE,
  OFFICER_CHECK_TEXT,
  freshCheckErrorSummary,
  mayAskFreshCheck,
  officerCheckNotice,
  approvableByHand,
  approvalNote,
  OTHER_GROUP_TEXT,
  bannerShown,
  checkFacts,
  accountView,
  donePath,
  maySignUp,
  standingText,
  adminContactHref,
  errorSummary,
  checkText,
  checkWarning,
  confirmText,
  decisionRefusal,
  doneFromQuery,
  doneText,
  firstStop,
  formatDay,
  formatMoment,
  isMembershipApprover,
  isSignupReopener,
  refusedText,
  rejectedShownNote,
  parseDecisionForm,
  signUpsLink,
  signUpsTitle,
  parseProfileForm,
  parseSignupForm,
  pendingFacts,
  prefillFirstName,
  profileErrorSummary,
  rejectedFacts,
  typedFacts,
} from './signup';

const form = (values: Record<string, string>) => (name: string) => values[name];
// Obviously fake: never a real membership number.
const FAKE_NUMBER = '000012345';
const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const NOW = 1_800_000_000;
const session = (groups: string[]) => newSession({ sub: '0f8e2c4a-1b3d-4e5f-8a9b-0c1d2e3f4a5b', groups }, NOW - 60);

describe('parseSignupForm (D1: both fields, for everyone; PROFILE-ID: and the first name)', () => {
  /** A form with a first name, as the page prefills it. */
  const signup = (values: Record<string, string>) => form({ firstName: 'Jordan', ...values });

  it('PROFILE-ID: needs a first name of up to 80 characters with no hidden character, trimmed, and gives it back on a problem', () => {
    expect(parseSignupForm(form({ firstName: ' Jordan ', lastName: 'Fakename', membershipNumber: '7' }))).toEqual({ ok: true, value: { firstName: 'Jordan', lastName: 'Fakename', membershipNumber: '7' } });
    expect(parseSignupForm(form({ lastName: 'Fakename', membershipNumber: '7' }))).toEqual({ ok: false, errors: { firstName: 'Enter your first name.' }, values: { firstName: '', lastName: 'Fakename' } });
    expect(parseSignupForm(form({ firstName: 'F'.repeat(81), lastName: 'Fakename', membershipNumber: '7' }))).toMatchObject({ ok: false, errors: { firstName: 'Keep your first name to 80 characters or fewer.' } });
    expect(parseSignupForm(form({ firstName: 'Jor\u001bdan', lastName: 'Fakename', membershipNumber: `${FAKE_NUMBER}x` }))).toEqual({
      ok: false,
      errors: { firstName: 'Type your first name again: it has a hidden character that cannot be kept.', membershipNumber: 'Enter your membership number using digits only, up to 12 of them.' },
      values: { firstName: 'Jor\u001bdan', lastName: 'Fakename' },
    });
  });

  it('takes a last name and a number of digits, trimmed', () => {
    expect(parseSignupForm(signup({ lastName: '  Fakename ', membershipNumber: ` ${FAKE_NUMBER} ` }))).toEqual({ ok: true, value: { firstName: 'Jordan', lastName: 'Fakename', membershipNumber: FAKE_NUMBER } });
    expect(parseSignupForm(signup({ lastName: 'Ó Fakeáin-Smythe', membershipNumber: '7' }))).toMatchObject({ ok: true });
    expect(parseSignupForm(signup({ lastName: 'L'.repeat(80), membershipNumber: '1'.repeat(12) }))).toMatchObject({ ok: true });
  });

  it('VET fix 1: takes a number typed with spaces and dashes inside it, keeping only the digits', () => {
    for (const typed of ['000-012-345', '000 012 345', ' 000 012-345 ', '000\u00a0012\u2013345', '0-0-0-0-1-2-3-4-5']) {
      expect(parseSignupForm(signup({ lastName: 'Fakename', membershipNumber: typed })), typed).toEqual({ ok: true, value: { firstName: 'Jordan', lastName: 'Fakename', membershipNumber: FAKE_NUMBER } });
    }
    expect(parseSignupForm(signup({ lastName: 'Fakename', membershipNumber: '1234-5678-9012' }))).toMatchObject({ ok: true, value: { membershipNumber: '123456789012' } });
  });

  it('VET fix 1: still refuses a letter, any other mark, more than 12 digits or no digit, never giving the number back', () => {
    for (const typed of ['000-012-34x', '0OO 012 345', '000.012.345', '000/012/345', '1234-5678-90123', '- -', '+000012345']) {
      const refused = parseSignupForm(signup({ lastName: 'Fakename', membershipNumber: typed }));
      expect(refused, typed).toEqual({ ok: false, errors: { membershipNumber: 'Enter your membership number using digits only, up to 12 of them.' }, values: { firstName: 'Jordan', lastName: 'Fakename' } });
      expect(JSON.stringify(refused)).not.toContain('012');
    }
  });

  it('says what is missing, by field, and gives back the last name but never the number', () => {
    expect(parseSignupForm(signup({}))).toEqual({ ok: false, errors: { lastName: 'Enter your last name.', membershipNumber: 'Enter your membership number.' }, values: { firstName: 'Jordan', lastName: '' } });
    expect(parseSignupForm(signup({ lastName: '   ', membershipNumber: '  ' }))).toMatchObject({ ok: false, errors: { lastName: 'Enter your last name.', membershipNumber: 'Enter your membership number.' } });
    const refused = parseSignupForm(signup({ lastName: 'Fakename', membershipNumber: `${FAKE_NUMBER}x` }));
    expect(refused).toEqual({ ok: false, errors: { membershipNumber: 'Enter your membership number using digits only, up to 12 of them.' }, values: { firstName: 'Jordan', lastName: 'Fakename' } });
    expect(JSON.stringify(refused)).not.toContain(FAKE_NUMBER);
  });

  it.each([
    ['13 digits', '1234567890123'],
    // VET fix 1: a dash or a space inside is now typing noise, dropped (above); 13 digits with them still is not.
    ['13 digits with dashes', '1234-5678-9012-3'],
    ['a full-width digit', '０００１'],
    ['a sign', '+12345'],
  ])('refuses a number with %s', (_label, number) => {
    expect(parseSignupForm(signup({ lastName: 'Fakename', membershipNumber: number }))).toMatchObject({ ok: false, errors: { membershipNumber: 'Enter your membership number using digits only, up to 12 of them.' } });
  });

  it('refuses a last name over 80 characters, counted as letters, or with a hidden character', () => {
    expect(parseSignupForm(signup({ lastName: 'L'.repeat(81), membershipNumber: '7' }))).toMatchObject({ ok: false, errors: { lastName: 'Keep your last name to 80 characters or fewer.' } });
    expect(parseSignupForm(signup({ lastName: '\u{1F600}'.repeat(80), membershipNumber: '7' }))).toMatchObject({ ok: true });
    expect(parseSignupForm(signup({ lastName: 'Fake\u0000name', membershipNumber: '7' }))).toMatchObject({
      ok: false,
      errors: { lastName: 'Type your last name again: it has a hidden character that cannot be kept.' },
    });
  });
});

describe('accountView (D3)', () => {
  const account = (status: MyAccount['status']): MyAccount => ({ status, route: 'signup', verifiedOn: '2026-10-20' });

  it('gives an enrolee with no account the form, and one with a pending account the waiting line', () => {
    expect(accountView(session(['nwfl-users']), undefined)).toBe('form');
    expect(accountView(session(['nwfl-users', 'nwfl-members', 'nwfl-invited']), undefined)).toBe('form');
    expect(accountView(session(['nwfl-users']), account('pending'))).toBe('waiting');
    expect(WAITING).toBe('Your sign-up is waiting for an officer to approve it.');
  });

  it('gives a member, an affiliate, a lapsed and a removed account their standing, officers too', () => {
    for (const status of ['member', 'affiliate', 'lapsed', 'removed'] as const) {
      expect(accountView(session(['nwfl-users']), account(status))).toBe(status);
      expect(accountView(session(['nwfl-members', 'nwfl-officers']), account(status))).toBe(status);
    }
  });

  it('fix 1 (SHOULD-1): tells a rejected sign-up (removed, never checked) it was not approved, never that it waits', () => {
    const rejected: MyAccount = { status: 'removed', route: 'signup' };
    expect(accountView(session(['nwfl-users']), rejected)).toBe('rejected');
    expect(accountView(session(['nwfl-users', 'nwfl-members', 'nwfl-invited']), { status: 'removed', route: 'invite' })).toBe('rejected');
    expect(STANDING_TEXT.rejected).toBe('Your sign-up was not approved.');
    expect(REJECTED_CONTACT).toBe("If you think this is a mistake, please contact the club's Membership Officer.");
    expect(STANDING_TEXT.rejected).not.toContain('waiting');
    // A member removed later was checked once, so their words stay "no longer has member access".
    expect(accountView(session(['nwfl-users']), account('removed'))).toBe('removed');
  });

  // Fix round 1 (BLOCKER-2): develop's view, decided by the API's officer tools, never by groups. Open (always so
  // with the switch off): an officer or the Admin with no account is told the officer area needs none.
  it('fix 1 (NOTE-8): tells an officer or the Admin with no account that the officer area needs none, with no form', () => {
    for (const groups of [['nwfl-officers'], ['nwfl-members', 'nwfl-officers'], ['nwfl-admin'], ['nwfl-users', 'nwfl-admin']]) {
      expect(accountView(session(groups), undefined), groups.join()).toBe('officer');
      expect(accountView(session(groups), undefined, 'open'), groups.join()).toBe('officer');
    }
    expect(STANDING_TEXT.officer).toBe('You need no member account to use the officer area.');
    expect(accountView(session(['nwfl-members', 'nwfl-officers']), account('member'))).toBe('member');
    expect(accountView(session(['nwfl-members', 'nwfl-officers']), account('pending'))).toBe('waiting');
  });

  it('gives no form to an account that is not the group\'s (no enrolee group, not an officer, not the Admin), only a plain line', () => {
    expect(accountView(session([]), undefined)).toBe('not-club');
    expect(accountView(session(['nwfl-webmaster']), undefined)).toBe('not-club');
    expect(accountView(session(['nwfl-webmaster']), undefined, 'open')).toBe('not-club');
    expect(accountView(session(['mensa-nwfl-admin']), undefined)).toBe('not-club');
    expect(accountView(session(['nwfl-affiliates', 'nwfl-role-rvc']), undefined)).toBe('not-club');
  });

  it('OFFICER-VERIFY: gives anyone whose officer tools wait for the check, with no account, the form', () => {
    for (const groups of [['nwfl-officers'], ['nwfl-members', 'nwfl-officers'], ['nwfl-admin'], ['nwfl-users', 'nwfl-admin'], ['nwfl-webmaster'], ['nwfl-membership-approvers'], ['nwfl-office-treasurer']]) {
      expect(accountView(session(groups), undefined, 'awaiting_check'), groups.join()).toBe('form');
      expect(maySignUp(session(groups), 'awaiting_check'), groups.join()).toBe(true);
    }
    expect(accountView(session(['nwfl-members', 'nwfl-officers']), account('member'), 'awaiting_check')).toBe('member');
    expect(accountView(session(['nwfl-members', 'nwfl-officers']), account('pending'), 'awaiting_check')).toBe('waiting');
    expect(OFFICER_CHECK_NOTICE).toBe('Your officer tools open once your membership is confirmed. Until then you see what the public sees.');
  });

  // Fix round 3 (no dead ends): an approved account whose officer tools wait is told what opens them.
  describe('OFFICER-VERIFY: what waiting officer tools wait for', () => {
    it('says nothing unless the tools wait', () => {
      for (const tools of ['none', 'open'] as const) {
        expect(officerCheckNotice(tools, undefined, undefined)).toBeUndefined();
        expect(officerCheckNotice(tools, 'confirm_details', account('member'))).toBeUndefined();
        expect(mayAskFreshCheck(tools, 'confirm_details')).toBe(false);
      }
    });

    it('keeps the first notice for one with no account yet, or a sign-up still waiting', () => {
      expect(officerCheckNotice('awaiting_check', undefined, undefined)).toBe(OFFICER_CHECK_NOTICE);
      expect(officerCheckNotice('awaiting_check', undefined, account('pending'))).toBe(OFFICER_CHECK_NOTICE);
    });

    it('says each state in plain words', () => {
      expect(OFFICER_CHECK_TEXT).toEqual({
        confirm_details:
          'Your officer tools are waiting. They open when the membership check confirms your membership number, your last name and your first name, and that you belong to this chapter. It has not confirmed all of these yet. Check your names below, then ask for a new check.',
        not_confirmed:
          'Your officer tools are still waiting: the last membership check did not confirm your details. Check that your names below are as they are on your Mensa membership, then ask for a new check. If they are right, please contact the Membership Officer.',
        running:
          'A new membership check has been asked for. Your officer tools open when it confirms your membership number, your last name and your first name, and that you belong to this chapter. You do not need to do anything now.',
        needs_grant:
          'Your membership is confirmed, with another local group. Your officer tools open when the Admin gives your account affiliate access. Please ask the Admin.',
        awaiting_approver:
          'Your new membership check needs an officer. The Membership Officer or another approver will look at it, and may contact you. You do not need to do anything now.',
        held: 'You are a member again. Your officer tools are off until the Admin turns them on.',
        no_checks_left:
          'Your officer tools are still waiting. You have used your three new checks, and the membership check could not confirm your details. The Membership Officer or another approver will look at it. You can also contact the Membership Officer.',
      });
      for (const check of ['confirm_details', 'not_confirmed', 'running', 'needs_grant', 'awaiting_approver', 'no_checks_left', 'held'] as const) {
        expect(officerCheckNotice('awaiting_check', check, account('member'))).toBe(OFFICER_CHECK_TEXT[check]);
      }
    });

    it('sends an approved account with nothing to check again to an officer, and does not say they read as the public', () => {
      for (const status of ['member', 'affiliate', 'lapsed', 'removed'] as const) {
        expect(officerCheckNotice('awaiting_check', undefined, account(status)), status).toBe(OFFICER_CHECK_CONTACT);
      }
      expect(OFFICER_CHECK_CONTACT).toBe('Your officer tools are waiting for your membership to be confirmed. Please contact the Membership Officer.');
    });

    it('offers the fresh check only when the details are theirs to confirm', () => {
      expect(mayAskFreshCheck('awaiting_check', 'confirm_details')).toBe(true);
      expect(mayAskFreshCheck('awaiting_check', 'not_confirmed')).toBe(true);
      expect(mayAskFreshCheck('awaiting_check', 'running')).toBe(false);
      expect(mayAskFreshCheck('awaiting_check', 'needs_grant')).toBe(false);
      expect(mayAskFreshCheck('awaiting_check', 'awaiting_approver')).toBe(false);
      expect(mayAskFreshCheck('awaiting_check', 'no_checks_left')).toBe(false);
      expect([checksLeftText(1), checksLeftText(3)]).toEqual(['You can ask for 1 more check.', 'You can ask for 3 more checks.']);
      expect(mayAskFreshCheck('awaiting_check', undefined)).toBe(false);
    });

    it('names the fresh check form\'s fields for its error summary, and says each refusal', () => {
      expect(freshCheckErrorSummary({ firstName: 'Enter your first name.', lastName: 'Enter your last name.' })).toEqual([
        { field: 'recheck-firstName', text: 'Enter your first name.' },
        { field: 'recheck-lastName', text: 'Enter your last name.' },
      ]);
      expect(freshCheckErrorSummary({ lastName: 'Enter your last name.' })).toEqual([{ field: 'recheck-lastName', text: 'Enter your last name.' }]);
      expect(freshCheckErrorSummary({})).toEqual([]);
      expect(FRESH_CHECK_REFUSED).toEqual({
        invalid: 'The new check was not asked for. Check your names, and try again.',
        on_file: 'A new check could not be asked for: one is already under way, or none is needed. Nothing was changed.',
        profile: "The new check was not asked for. Your name is being checked, so you cannot change it just now. You can ask now with the names you signed up with. If they are wrong, please ask the club's Membership Officer.",
        too_many: 'The new check was not asked for. You have already changed your name 5 times today. You can ask again with the name shown below, or change it tomorrow.',
      });
      expect(FRESH_CHECK_ASKED).toBe('Thank you. A new membership check has been asked for.');
    });
  });

  it('lets an enrolee send a sign-up, and anyone else only while their officer tools wait for the check', () => {
    expect(maySignUp(session(['nwfl-users']), 'none')).toBe(true);
    expect(maySignUp(session(['nwfl-users', 'nwfl-officers']), 'open')).toBe(true);
    for (const groups of [['nwfl-webmaster'], ['nwfl-officers'], ['nwfl-invited'], []]) {
      expect(maySignUp(session(groups), 'open'), groups.join()).toBe(false);
      expect(maySignUp(session(groups), 'none'), groups.join()).toBe(false);
    }
  });

  it('says a guest member\'s standing in their own words, and names the local group', () => {
    expect(standingText('member', { status: 'member', route: 'signup', localGroup: 'guest' })).toBe(GUEST_TEXT);
    expect(standingText('member', { status: 'member', route: 'signup', localGroup: 'guest_unlisted' })).toBe(GUEST_TEXT);
    expect(standingText('member', { status: 'member', route: 'signup', localGroup: 'chapter' })).toBe(STANDING_TEXT.member);
    expect(standingText('member', { status: 'member', route: 'signup' })).toBe(STANDING_TEXT.member);
    expect(standingText('waiting', { status: 'pending', route: 'invite' })).toBe(WAITING);
    expect(GUEST_TEXT).toBe('Your account has guest member access: you can read everything our own members read.');
  });
});

describe('errorSummary (fix 1, NOTE-6: the summary at the top of a form with problems)', () => {
  it('lists each problem in the form\'s order, each pointing at its field', () => {
    expect(errorSummary({ membershipNumber: 'Enter your membership number.', lastName: 'Enter your last name.' })).toEqual([
      { field: 'lastName', text: 'Enter your last name.' },
      { field: 'membershipNumber', text: 'Enter your membership number.' },
    ]);
    expect(errorSummary({ membershipNumber: 'Enter your membership number.' })).toEqual([{ field: 'membershipNumber', text: 'Enter your membership number.' }]);
    expect(errorSummary({})).toEqual([]);
  });
});

describe('VET: the queue\'s warnings before approving', () => {
  it('asks the approver to confirm with the member, from their own mailbox, when the service did not confirm the email', () => {
    expect(checkWarning({ verification: 'email_mismatch' })).toBe(
      'The membership verification service did not confirm this email. Confirm with the member that this sign-up is theirs, from your own mailbox, before approving.',
    );
  });

  it('names the earlier claim of a duplicate by its display name and day, with nobody else on the number now, and asks to confirm with the member', () => {
    // 03:00 UTC on September 16 is still September 15 by the Central calendar.
    expect(checkWarning({ verification: 'duplicate_claim', earlierClaim: { displayName: 'Lee Firstclaim', signedUpAt: new Date('2026-09-16T03:00:00Z') } })).toBe(
      'Another account claimed this number before (Lee Firstclaim, September 15, 2026). Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.',
    );
    expect(checkWarning({ verification: 'duplicate_claim', earlierClaim: { displayName: 'Lee Firstclaim' } })).toBe(
      'Another account claimed this number before (Lee Firstclaim). Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.',
    );
    expect(checkWarning({ verification: 'duplicate_claim' })).toBe('Another account claimed this number before. Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.');
  });

  it('fix 1 (N2): names an earlier claim since closed only as closed, with its day, never by a name', () => {
    expect(checkWarning({ verification: 'duplicate_claim', earlierClaim: { displayName: '', closed: true, signedUpAt: new Date('2026-09-16T03:00:00Z') } })).toBe(
      'Another account claimed this number before: an earlier claim (since closed), September 15, 2026. Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.',
    );
    expect(checkWarning({ verification: 'duplicate_claim', earlierClaim: { displayName: 'Stale Name', closed: true } })).toBe(
      'Another account claimed this number before: an earlier claim (since closed). Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.',
    );
  });

  it('fix 1: words the confirmation an approval of either warning needs, for each outcome, and none for the others', () => {
    expect(confirmText('email_mismatch')).toBe('I confirmed with the member that this sign-up is theirs.');
    expect(confirmText('duplicate_claim')).toBe('I confirmed with the member that this number is theirs.');
    expect(confirmText('error')).toBe('The check could not be completed, so I confirmed the membership another way.');
    expect(confirmText('not_found')).toBe('The service did not confirm this person, so I confirmed the membership another way.');
    for (const verification of ['unchecked', 'verified_local', 'verified_other_group'] as const) expect(confirmText(verification)).toBeUndefined();
  });

  it('fix 1: says an approval refused for want of the confirmation as that, and every other refusal as before', () => {
    const queue = [
      { requestId: 'a1000000-0000-4000-8000-000000000001', verification: 'email_mismatch' as const },
      { requestId: 'a1000000-0000-4000-8000-000000000002', verification: 'unchecked' as const },
    ];
    const approve = (requestId: string, confirmed = false) => ({ decision: 'approve' as const, requestId, confirmed });
    expect(decisionRefusal('closed', approve('a1000000-0000-4000-8000-000000000001'), queue)).toBe('unconfirmed');
    // Confirmed, gone from the queue, no warning, a rejection, the approver's own, or no queue to read: as the API said.
    expect(decisionRefusal('closed', approve('a1000000-0000-4000-8000-000000000001', true), queue)).toBe('closed');
    expect(decisionRefusal('closed', approve('a1000000-0000-4000-8000-000000000003'), queue)).toBe('closed');
    expect(decisionRefusal('closed', approve('a1000000-0000-4000-8000-000000000002'), queue)).toBe('closed');
    expect(decisionRefusal('closed', { decision: 'reject', requestId: 'a1000000-0000-4000-8000-000000000001', confirmed: true }, queue)).toBe('closed');
    expect(decisionRefusal('own', approve('a1000000-0000-4000-8000-000000000001'), queue)).toBe('own');
    expect(decisionRefusal('closed', approve('a1000000-0000-4000-8000-000000000001'), undefined)).toBe('closed');
    expect(refusedText({ reason: 'unconfirmed', reopen: false }, true)).toBe(
      'Nothing was changed: tick the box by the warning to say you confirmed it, then approve. The list below is as it is now.',
    );
  });

  it.each([
    ['error', 'The membership check could not be completed. Confirm the membership another way before approving.'],
    ['not_found', 'The membership verification service did not confirm this person. Confirm the membership another way before approving.'],
  ] as const)('SITE-ERROR-CONFIRM: asks for another way when the check ended as %s, where the sign-up can be approved by hand', (verification, warning) => {
    // The check switched off says nothing of approving by hand; switched on, a plain sign-up is open to it.
    expect(checkWarning({ verification })).toBe(warning);
    expect(checkWarning({ verification, handApproval: 'open' })).toBe(warning);
    // An invited one cannot be approved at all (INVITE_UNCONFIRMED), so nothing asks to confirm it first.
    expect(checkWarning({ verification, handApproval: 'needs_check' })).toBeUndefined();
  });

  it('SITE-ERROR-CONFIRM: the other warnings never depend on approving by hand', () => {
    for (const verification of ['email_mismatch', 'duplicate_claim'] as const) expect(checkWarning({ verification, handApproval: 'needs_check' })).toBe(checkWarning({ verification }));
  });

  it.each(['email_mismatch', 'duplicate_claim', 'error', 'not_found'] as const)('SITE-ERROR-CONFIRM: points an unconfirmed approval at the box only where the card has one (%s)', (verification) => {
    const form = { decision: 'approve' as const, requestId: ID, confirmed: false };
    for (const extra of [{}, { handApproval: 'open' as const }]) expect(decisionRefusal('closed', form, [{ requestId: ID, verification, ...extra }])).toBe('unconfirmed');
    expect(decisionRefusal('closed', form, [{ requestId: ID, verification, handApproval: 'needs_check' }])).toBe('closed');
  });

  it('warns about nothing else', () => {
    for (const verification of ['unchecked', 'verified_local', 'verified_other_group'] as const) expect(checkWarning({ verification })).toBeUndefined();
  });
});

describe('the queue\'s words (D4)', () => {
  it('names how each person came, never by colour alone', () => {
    expect(ROUTE_TEXT).toEqual({ invite: 'Invited by an officer', signup: 'Signed up on the site', admin_grant: 'Granted by the Admin or the Webmaster' });
  });

  it('says the check\'s outcome in words, with its day when there is one', () => {
    expect(Object.keys(CHECK_TEXT).sort()).toEqual(['duplicate_claim', 'email_mismatch', 'error', 'not_found', 'unchecked', 'verified_local', 'verified_other_group']);
    expect(CHECK_TEXT).toEqual({
      unchecked: 'Not checked yet',
      verified_local: 'Confirmed by the membership verification service',
      verified_other_group: 'Confirmed by the membership verification service as a member of another local group',
      not_found: 'Not confirmed by the membership verification service',
      error: 'The membership verification service could not complete the check',
      email_mismatch: 'Number and last name confirmed by the membership verification service, but the email differs',
      duplicate_claim: 'This membership number was already claimed by another account',
    });
    expect(checkText('verified_local', '2026-11-02')).toBe(`${CHECK_TEXT.verified_local}, on November 2, 2026`);
    expect(checkText('unchecked', undefined)).toBe(CHECK_TEXT.unchecked);
    expect(formatDay('2026-01-31')).toBe('January 31, 2026');
    // A sign-up's moment by the Central calendar: 03:00 UTC on November 2 is still November 1 there.
    expect(formatMoment(new Date('2026-11-02T03:00:00Z'))).toBe('November 1, 2026');
  });

  // SIGNOUT (B): the site names the verifier only as an external membership verification service,
  // never who runs it, where, or how it checks: no list, roster or directory in what anyone reads.
  it('never says how the check is made, in any outcome or warning', () => {
    const words = [...Object.values(CHECK_TEXT), ...(['email_mismatch', 'duplicate_claim', 'error', 'not_found'] as const).flatMap((verification) => [checkWarning({ verification }) ?? '', confirmText(verification) ?? ''])];
    for (const text of words) expect(text).not.toMatch(/\blist\b|roster|directory|home|offline/i);
  });

  it('is for the membership approvers and the Admin only', () => {
    expect(isMembershipApprover(session(['nwfl-members', 'nwfl-officers', 'nwfl-membership-approvers']))).toBe(true);
    expect(isMembershipApprover(session(['nwfl-admin']))).toBe(true);
    expect(isMembershipApprover(session(['nwfl-members', 'nwfl-officers', 'nwfl-webmaster']))).toBe(false);
    expect(isMembershipApprover(session(['mensa-nwfl-membership-approvers']))).toBe(false);
    expect(isMembershipApprover(undefined)).toBe(false);
  });

  it('reads a decision: approve at once, reject only once confirmed, by a request id', () => {
    expect(parseDecisionForm(form({ decision: 'approve', request: ID }))).toEqual({ ok: true, value: { decision: 'approve', requestId: ID, confirmed: false } });
    expect(parseDecisionForm(form({ decision: 'reject', request: ID }))).toEqual({ ok: true, value: { decision: 'reject', requestId: ID, confirmed: false } });
    expect(parseDecisionForm(form({ decision: 'reject', request: ID, confirmed: 'yes' }))).toEqual({ ok: true, value: { decision: 'reject', requestId: ID, confirmed: true } });
    for (const values of [{}, { decision: 'approve' }, { decision: 'grant', request: ID }, { decision: 'approve', request: 'nope' }, { decision: 'approve', request: ID.toUpperCase() }]) {
      expect(parseDecisionForm(form(values)), JSON.stringify(values)).toEqual({ ok: false });
    }
  });

  it('fix 1 (NOTE-2): confirms a rejection only by the exact word, and takes no id with anything around it', () => {
    for (const confirmed of ['no', '1', 'true', 'Yes', 'yes ', '']) {
      expect(parseDecisionForm(form({ decision: 'reject', request: ID, confirmed })), confirmed).toEqual({ ok: true, value: { decision: 'reject', requestId: ID, confirmed: false } });
    }
    for (const request of [`${ID}x`, `${ID}\n`, ` ${ID}`, `x${ID}`, `${ID}/../${ID}`]) {
      expect(parseDecisionForm(form({ decision: 'approve', request })), JSON.stringify(request)).toEqual({ ok: false });
    }
  });

  it('names the outcome the page lands on after a decision, with the sign-up it names', () => {
    expect(doneFromQuery(new URLSearchParams(`done=approved&request=${ID}`))).toEqual({ done: 'approved', requestId: ID });
    expect(doneFromQuery(new URLSearchParams(`done=rejected&request=${ID}`))).toEqual({ done: 'rejected', requestId: ID });
    expect(doneFromQuery(new URLSearchParams(`done=granted&request=${ID}`))).toBeUndefined();
    expect(doneFromQuery(new URLSearchParams(''))).toBeUndefined();
    // WEB-SMALL-1: no id, a malformed one, or two: no banner to check.
    expect(doneFromQuery(new URLSearchParams('done=approved'))).toBeUndefined();
    expect(doneFromQuery(new URLSearchParams('done=approved&request=approved'))).toBeUndefined();
    expect(doneFromQuery(new URLSearchParams(`done=approved&request=${ID}&request=${ID}`))).toBeUndefined();
    expect(donePath('/officer-area/sign-ups', 'approved', ID)).toBe(`/officer-area/sign-ups?done=approved&request=${ID}`);
    expect(doneText('approved')).toBe('Approved. The account now has member access.');
    expect(doneText('rejected')).toBe('Rejected. The sign-up has been removed from the queue.');
  });

  it('REOPEN: lets only the Admin and the Membership Officer\'s seat reopen, as the API does', () => {
    expect(isSignupReopener(session(['nwfl-admin']))).toBe(true);
    expect(isSignupReopener(session(['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers']))).toBe(true);
    expect(isSignupReopener(session(['nwfl-officers', 'nwfl-office-membership']))).toBe(true);
    for (const groups of [['nwfl-users', 'nwfl-membership-approvers'], ['nwfl-members', 'nwfl-officers', 'nwfl-webmaster'], ['nwfl-office-treasurer'], ['mensa-nwfl-office-membership'], ['nwfl-office-membershipx']]) {
      expect(isSignupReopener(session(groups)), groups.join(' ')).toBe(false);
    }
    expect(isSignupReopener(undefined)).toBe(false);
  });

  it('REOPEN: names the officer area\'s link to the sign-ups page by what the person may do there', () => {
    expect(signUpsLink(session(['nwfl-users', 'nwfl-membership-approvers']))).toBe('Sign-ups to approve');
    expect(signUpsLink(session(['nwfl-admin']))).toBe('Sign-ups to approve');
    expect(signUpsLink(session(['nwfl-officers', 'nwfl-office-membership', 'nwfl-membership-approvers']))).toBe('Sign-ups to approve');
    expect(signUpsLink(session(['nwfl-officers', 'nwfl-office-membership']))).toBe('Rejected sign-ups to reopen');
    expect(signUpsLink(session(['nwfl-officers', 'nwfl-office-treasurer']))).toBeUndefined();
    expect(signUpsLink(undefined)).toBeUndefined();
  });

  it('REOPEN: reads a reopening, applied only once confirmed by the exact word', () => {
    expect(parseDecisionForm(form({ decision: 'reopen', request: ID }))).toEqual({ ok: true, value: { decision: 'reopen', requestId: ID, confirmed: false } });
    expect(parseDecisionForm(form({ decision: 'reopen', request: ID, confirmed: 'yes' }))).toEqual({ ok: true, value: { decision: 'reopen', requestId: ID, confirmed: true } });
    expect(parseDecisionForm(form({ decision: 'reopen', request: ID, confirmed: 'Yes' }))).toEqual({ ok: true, value: { decision: 'reopen', requestId: ID, confirmed: false } });
    expect(parseDecisionForm(form({ decision: 'reopen', request: 'nope' }))).toEqual({ ok: false });
    expect(parseDecisionForm(form({ decision: 'Reopen', request: ID }))).toEqual({ ok: false });
  });

  it('REOPEN: names the outcome, and says each refusal in plain words', () => {
    expect(doneFromQuery(new URLSearchParams(`done=reopened&request=${ID}`))).toEqual({ done: 'reopened', requestId: ID });
    expect(doneText('reopened')).toBe('Reopened. The person can now send the sign-up form again from their account page.');
    expect(Object.keys(REOPEN_REFUSED).sort()).toEqual(['closed', 'own']);
    expect(REOPEN_REFUSED.own).toBe('Nothing was changed: only the Admin or the Membership Officer reopens a sign-up, and never their own.');
    expect(REOPEN_REFUSED.closed).toBe('Nothing was changed: this sign-up can no longer be reopened. The list below is as it is now.');
  });

  it('NOTE-1: tells someone who is not an approver that approving is the approvers\' job, not that the sign-up is their own', () => {
    expect(NOT_AN_APPROVER).toBe('Nothing was changed: only the sign-up approvers can approve or reject a sign-up.');
    expect(refusedText({ reason: 'own', reopen: false }, false)).toBe(NOT_AN_APPROVER);
    expect(refusedText({ reason: 'own', reopen: false }, true)).toBe(DECISION_REFUSED.own);
    expect(refusedText({ reason: 'closed', reopen: false }, false)).toBe(DECISION_REFUSED.closed);
    expect(refusedText({ reason: 'closed', reopen: false }, true)).toBe(DECISION_REFUSED.closed);
    expect(refusedText({ reason: 'own', reopen: true }, false)).toBe(REOPEN_REFUSED.own);
    expect(refusedText({ reason: 'own', reopen: true }, true)).toBe(REOPEN_REFUSED.own);
    expect(refusedText({ reason: 'closed', reopen: true }, true)).toBe(REOPEN_REFUSED.closed);
  });

  it('NOTE-1: names the page by what the person may do there, as the officer area\'s link does', () => {
    expect(signUpsTitle(session(['nwfl-users', 'nwfl-membership-approvers']))).toBe('Sign-ups to approve');
    expect(signUpsTitle(session(['nwfl-admin']))).toBe('Sign-ups to approve');
    expect(signUpsTitle(session(['nwfl-officers', 'nwfl-office-membership']))).toBe('Rejected sign-ups to reopen');
    expect(signUpsTitle(session(['nwfl-officers', 'nwfl-office-treasurer']))).toBe('Sign-ups to approve');
  });

  it('NOTE-4: says when the list of rejections is at its cap of 50, so none is hidden without a word', () => {
    expect(REJECTED_LISTED_MAX).toBe(50);
    expect(rejectedShownNote(0)).toBeUndefined();
    expect(rejectedShownNote(49)).toBeUndefined();
    expect(rejectedShownNote(50)).toBe('Showing the latest 50 rejected sign-ups. Any older ones are not shown here.');
  });

  it('says each refusal in plain words', () => {
    expect(Object.keys(SIGNUP_REFUSED).sort()).toEqual(['invalid', 'on_file', 'profile']);
    expect(Object.keys(DECISION_REFUSED).sort()).toEqual(['awaiting', 'changed', 'closed', 'own', 'taken', 'unconfirmed']);
    expect(DECISION_REFUSED.own).toBe('Nothing was changed: no one decides on their own sign-up, or on another with their own membership number.');
  });
});

describe('firstStop (D3: the callback sends a person with no account to /account)', () => {
  const signedIn = (groups: string[], tokens: Tokens | undefined = { access_token: 'tok.en', expires_at: NOW + 3600 }) => {
    const store = new TokenStore<Tokens>();
    const s = session(groups);
    if (tokens) store.put(s.sid, tokens, s.exp);
    return { session: s, deps: { tokens: store, now: () => NOW } };
  };
  const api = (answer: () => Promise<MyAccount | undefined>, seen: string[] = []): MembershipApi =>
    ({
      getMyAccount: (as) => {
        seen.push(as.bearer);
        return answer();
      },
    }) as MembershipApi;
  /** OFFICER-VERIFY: an API that answers GetMyAccount with the account and the officer tools. */
  const standing = (answer: () => Promise<MyStanding>, seen: string[] = []): MembershipApi =>
    ({
      getMyStanding: (as) => {
        seen.push(as.bearer);
        return answer();
      },
    }) as MembershipApi;

  it('sends an enrolee with no account to /account, whatever the return', async () => {
    const { session: s, deps } = signedIn(['nwfl-users']);
    const seen: string[] = [];
    expect(await firstStop(s, '/news', api(() => Promise.resolve(undefined), seen), deps)).toBe(ACCOUNT_PATH);
    expect(ACCOUNT_PATH).toBe('/account');
    expect(seen).toEqual(['tok.en']);
  });

  it('honours the return for anyone with an account, pending included', async () => {
    const { session: s, deps } = signedIn(['nwfl-users']);
    expect(await firstStop(s, '/news', api(() => Promise.resolve({ status: 'pending', route: 'signup' })), deps)).toBe('/news');
    expect(await firstStop(s, '/about', api(() => Promise.resolve({ status: 'member', route: 'invite' })), deps)).toBe('/about');
  });

  it('honours the return without asking for an account that is not the group\'s, with no API, or with no live token', async () => {
    const seen: string[] = [];
    const ask = api(() => Promise.resolve(undefined), seen);
    const outsider = signedIn(['nwfl-affiliates']);
    expect(await firstStop(outsider.session, '/news', ask, outsider.deps)).toBe('/news');
    const lapsed = signedIn(['nwfl-users'], { access_token: 'tok.en', expires_at: NOW + 10 });
    expect(await firstStop(lapsed.session, '/news', ask, lapsed.deps)).toBe('/news');
    const enrolee = signedIn(['nwfl-users']);
    expect(await firstStop(enrolee.session, '/news', undefined, enrolee.deps)).toBe('/news');
    expect(seen).toEqual([]);
  });

  // Fix round 1 (BLOCKER-2): the API's officer tools decide, never the groups. Open (always so with the switch
  // off): develop's routing, back where they were. The API is asked once, for the tools.
  it('fix 1 (SHOULD-2): honours the return for officers and the Admin whose officer tools are open: they need no account', async () => {
    const seen: string[] = [];
    const ask = standing(() => Promise.resolve({ officerTools: 'open' }), seen);
    for (const groups of [['nwfl-members', 'nwfl-officers'], ['nwfl-users', 'nwfl-officers'], ['nwfl-users', 'nwfl-admin'], ['nwfl-members', 'nwfl-officers', 'nwfl-membership-approvers'], ['nwfl-webmaster']]) {
      const { session: s, deps } = signedIn(groups);
      expect(await firstStop(s, '/officer-area', ask, deps), groups.join()).toBe('/officer-area');
    }
    expect(seen).toHaveLength(5);
  });

  it('sends an enrolee office holder with no account to /account, tools open or not, as develop', async () => {
    const { session: s, deps } = signedIn(['nwfl-users', 'nwfl-office-treasurer']);
    expect(await firstStop(s, '/news', standing(() => Promise.resolve({ officerTools: 'open' })), deps)).toBe(ACCOUNT_PATH);
  });

  it('OFFICER-VERIFY: sends anyone whose officer tools wait for the check, with no account, to /account', async () => {
    const ask = standing(() => Promise.resolve({ officerTools: 'awaiting_check' }));
    for (const groups of [['nwfl-members', 'nwfl-officers'], ['nwfl-officers'], ['nwfl-users', 'nwfl-admin'], ['nwfl-webmaster'], ['nwfl-users', 'nwfl-membership-approvers']]) {
      const { session: s, deps } = signedIn(groups);
      expect(await firstStop(s, '/officer-area', ask, deps), groups.join()).toBe(ACCOUNT_PATH);
    }
    const waiting = signedIn(['nwfl-members', 'nwfl-officers']);
    const pending = standing(() => Promise.resolve({ account: { status: 'pending', route: 'invite' }, officerTools: 'awaiting_check' }));
    expect(await firstStop(waiting.session, '/news', pending, waiting.deps)).toBe('/news');
  });

  it('honours an officer\'s return when the API cannot say', async () => {
    const { session: s, deps } = signedIn(['nwfl-members', 'nwfl-officers']);
    expect(await firstStop(s, '/officer-area', standing(() => Promise.reject(new ApiUnavailable('GetMyAccount'))), deps)).toBe('/officer-area');
  });

  it('honours the return when the API cannot say: signing in never fails for this', async () => {
    const { session: s, deps } = signedIn(['nwfl-users']);
    for (const error of [new ApiUnavailable('GetMyAccount'), new MembershipSignInAgain('GetMyAccount'), new Error('a bug')]) {
      expect(await firstStop(s, '/news', api(() => Promise.reject(error)), deps)).toBe('/news');
    }
  });
});

// PROFILE-ID: the member's own profile on /account, and the one line by the number on the sign-up form.
describe('the profile and the number line (PROFILE-ID)', () => {
  it('parses a change of profile: both names needed, up to 80 characters each, no hidden character, given back on a problem', () => {
    expect(parseProfileForm(form({ firstName: ' Jordan ', lastName: ' Fakename ' }))).toEqual({ ok: true, value: { firstName: 'Jordan', lastName: 'Fakename' } });
    expect(parseProfileForm(form({ membershipNumber: FAKE_NUMBER }))).toEqual({
      ok: false,
      errors: { firstName: 'Enter your first name.', lastName: 'Enter your last name.' },
      values: { firstName: '', lastName: '' },
    });
    expect(parseProfileForm(form({ firstName: 'F'.repeat(81), lastName: 'Fake\u0000name' }))).toMatchObject({
      ok: false,
      errors: { firstName: 'Keep your first name to 80 characters or fewer.', lastName: 'Type your last name again: it has a hidden character that cannot be kept.' },
    });
    // A number posted with it is never read, nor given back.
    expect(JSON.stringify(parseProfileForm(form({ firstName: 'Jordan', lastName: 'Fakename', membershipNumber: FAKE_NUMBER })))).not.toContain(FAKE_NUMBER);
  });

  it('summarises each form\'s problems in its own order, the first name first', () => {
    expect(errorSummary({ membershipNumber: 'n', firstName: 'f', lastName: 'l' }).map((p) => p.field)).toEqual(['firstName', 'lastName', 'membershipNumber']);
    expect(profileErrorSummary({ lastName: 'l', firstName: 'f' })).toEqual([
      { field: 'profile-firstName', text: 'f' },
      { field: 'profile-lastName', text: 'l' },
    ]);
  });

  it('links the site administrator from SITE_ADMIN_CONTACT when it is an address, and the officers page otherwise', () => {
    expect(adminContactHref({ SITE_ADMIN_CONTACT: ' admin@example.org ' })).toBe('mailto:admin@example.org');
    expect(adminContactHref({ SITE_ADMIN_CONTACT: 'not an address' })).toBe('/officers');
    expect(adminContactHref({ SITE_ADMIN_CONTACT: 'a@b?subject=x' })).toBe('/officers');
    expect(adminContactHref({})).toBe('/officers');
    expect(adminContactHref({ SITE_ADMIN_CONTACT: '' })).toBe('/officers');
    expect(adminContactHref({ SITE_ADMIN_CONTACT: 'mailto:admin@example.org' })).toBe('/officers');
  });

  it('says once, by the number, that it cannot be changed after sending except through the site administrator', () => {
    expect(NUMBER_LOCKED).toEqual({ before: 'Once you send it, your number can’t be changed. If it needs correcting, contact the ', link: 'site administrator', after: '.' });
    expect(PROFILE_SAVED).toBe('Your profile has been saved.');
    expect(PROFILE_REFUSED).toEqual({
      invalid: 'Your profile was not saved. Check your first and last name, and save it again.',
      not_member: 'Your profile can only be changed once your account has member access.',
      too_many: 'Your name was not changed. You have already changed it 5 times today. You can change it again tomorrow.',
    });
  });

  it('prefills the first name from the sign-in\'s given name, if there is one', () => {
    expect(prefillFirstName(newSession({ sub: 's', groups: [], given_name: ' Jordan ' }, NOW))).toBe('Jordan');
    expect(prefillFirstName(newSession({ sub: 's', groups: [], name: 'Jordan Example' }, NOW))).toBe('');
    // A session from before the given name was kept.
    expect(prefillFirstName({})).toBe('');
  });
});

describe('typedFacts (PROFILE-ID: what a sign-up typed, as the queue lists it)', () => {
  it('labels the first name, last name and membership number in that order, leaving out any not held', () => {
    expect(typedFacts({ membershipNumber: FAKE_NUMBER, lastName: 'Fakename', firstName: 'Jordan' })).toEqual([
      ['First name', 'Jordan'],
      ['Last name', 'Fakename'],
      ['Membership number', FAKE_NUMBER],
    ]);
    expect(typedFacts({ lastName: 'Fakename' })).toEqual([['Last name', 'Fakename']]);
    expect(typedFacts({})).toEqual([]);
  });
});

describe('pendingFacts and rejectedFacts (QUEUE-C: the label and value pairs of a card\'s grid)', () => {
  // 03:00 UTC on November 2 is still November 1 by the Central calendar, as formatMoment reads it.
  const AT = new Date('2026-11-02T03:00:00Z');
  const typed = { firstName: 'Jordan', lastName: 'Fakename', membershipNumber: FAKE_NUMBER };

  it('lists a pending sign-up\'s typed details, how they came, then the day they signed up, in reading order', () => {
    expect(pendingFacts({ ...typed, route: 'invite', createdAt: AT })).toEqual([
      ['First name', 'Jordan'],
      ['Last name', 'Fakename'],
      ['Membership number', FAKE_NUMBER],
      ['How they came', 'Invited by an officer'],
      ['Signed up', 'November 1, 2026'],
    ]);
  });

  it('leaves out a day the API did not send, and a name not held, and says that no number is on file', () => {
    expect(pendingFacts({ lastName: 'Fakename', route: 'signup' })).toEqual([
      ['Last name', 'Fakename'],
      ['Membership number', 'No number on file'],
      ['How they came', 'Signed up on the site'],
    ]);
  });

  it('lists a rejected sign-up\'s typed details, then the day it was rejected', () => {
    expect(rejectedFacts({ ...typed, rejectedAt: AT })).toEqual([
      ['First name', 'Jordan'],
      ['Last name', 'Fakename'],
      ['Membership number', FAKE_NUMBER],
      ['Rejected on', 'November 1, 2026'],
    ]);
    expect(rejectedFacts({})).toEqual([]);
  });

  it('never shortens a value: each is given whole, however long', () => {
    const long = 'A'.repeat(80);
    expect(pendingFacts({ firstName: long, route: 'admin_grant' })).toEqual([
      ['First name', long],
      ['Membership number', 'No number on file'],
      ['How they came', 'Granted by the Admin or the Webmaster'],
    ]);
  });
});

// The approvers' queue with the officer check on: what the check said of the first name and the local group, and
// which invited sign-ups an approver may not approve by hand (an officer has to pass the
// check too). The banner after a decision only when true.
describe('the queue after OFFICER-VERIFY', () => {
  const pending = (extra: Partial<PendingSignup>): PendingSignup => ({ requestId: ID, displayName: 'Jesse Example', email: 'jesse@example.org', route: 'invite', verification: 'verified_local', handApproval: 'open', ...extra });

  it('adds the first-name check and the local group, in words, after how they came', () => {
    expect(checkFacts(pending({ firstNameMatched: true, localGroup: 'Northwest Florida Mensa', localGroupStanding: 'chapter' }))).toEqual([
      ['First name check', 'Confirmed'],
      ['Local group', 'Northwest Florida Mensa (this chapter)'],
    ]);
    expect(checkFacts(pending({ firstNameMatched: false, localGroup: 'Boston Mensa', localGroupStanding: 'guest' }))).toEqual([
      ['First name check', 'Did not match'],
      ['Local group', 'Boston Mensa (guest member)'],
    ]);
    expect(checkFacts(pending({ localGroup: 'Atlantis Mensa', localGroupStanding: 'guest_unlisted' }))).toEqual([
      ['Local group', 'Atlantis Mensa (guest member; not a known local group name: check it)'],
    ]);
    expect(checkFacts(pending({}))).toEqual([]);
  });

  // Fix round 1 (BLOCKER-3): the API decides which sign-ups an approver may approve by hand, and why not
  // (handApproval: the same rule it enforces); the page only says so. Switched off, it is develop's rule.
  it.each<[string, NonNullable<PendingSignup['handApproval']>, boolean, string | undefined]>([
    ['open', 'open', true, undefined],
    ['as a guest (switched on)', 'as_guest', true, GUEST_APPROVAL],
    ['waiting for the check (switched on)', 'needs_check', false, INVITE_UNCONFIRMED],
  ])('a sign-up the API calls %s (%s): approvable by hand %s, with its note', (_why, handApproval, may, note) => {
    expect(approvableByHand(pending({ handApproval }))).toBe(may);
    expect(approvalNote(pending({ handApproval }))).toBe(note);
  });

  it('with no answer from the API (switched off, or an older API), keeps develop\'s rule: an other-group match is not approved as a member', () => {
    const unsaid = (verification: PendingSignup['verification']): PendingSignup => ({ requestId: ID, displayName: 'Jesse Example', email: 'jesse@example.org', route: 'invite', verification });
    expect(approvableByHand(unsaid('verified_other_group'))).toBe(false);
    expect(approvalNote(unsaid('verified_other_group'))).toBe(OTHER_GROUP_TEXT);
    for (const verification of ['unchecked', 'not_found', 'error', 'verified_local', 'email_mismatch', 'duplicate_claim'] as const) {
      expect(approvableByHand(unsaid(verification)), verification).toBe(true);
      expect(approvalNote(unsaid(verification)), verification).toBeUndefined();
    }
  });

  it('keeps the words of each note', () => {
    expect(INVITE_UNCONFIRMED).toBe(
      'An invited sign-up can be approved only once the membership check has confirmed the membership number and names. This one has not been, so it cannot be approved here: reject it, and it can then be reopened for a new check.',
    );
    expect(GUEST_APPROVAL).toBe('This person is a member of another local group, or of none. If you approve, they can read everything our own members read. That includes older newsletters with members’ printed names, phone numbers and home addresses.');
    // develop's words, unchanged.
    expect(OTHER_GROUP_TEXT).toBe(
      'This person is a member of another local group, so the sign-up cannot be approved as a member here. Reject it, or ask the Admin or the Webmaster about affiliate access.',
    );
  });

  // A fresh check held for an approver says what it is, and what approving and rejecting it do.
  it('says a fresh check is one, and that deciding it never changes the account', () => {
    expect(freshCheckOf(pending({ verification: 'email_mismatch', freshCheck: true }))).toEqual({ note: FRESH_CHECK_QUEUED, reject: FRESH_CHECK_REJECT, usedUp: false });
    expect(freshCheckOf(pending({ verification: 'email_mismatch' }))).toBeUndefined();
    // A member whose three new checks are used: nothing to approve, and three more to give.
    const used = freshCheckOf(pending({ verification: 'not_found', freshCheck: true, handApproval: 'needs_check' }));
    expect(used).toEqual({ note: CHECKS_USED_QUEUED, reject: CHECKS_USED_REJECT, usedUp: true });
    expect(approvalNote(pending({ verification: 'not_found', freshCheck: true, handApproval: 'needs_check' }))).toBeUndefined();
    expect(checkWarning(pending({ verification: 'duplicate_claim', freshCheck: true, handApproval: 'needs_check' }))).toBeUndefined();
    for (const words of [CHECKS_USED_QUEUED, CHECKS_USED_REJECT]) expect(words).toContain('three');
    expect(FRESH_CHECK_QUEUED).toBe(
      'Already a member: this is a new membership check they asked for, so that their officer tools can open. Approving confirms the check; rejecting leaves things as they were. Neither changes their account.',
    );
    expect(FRESH_CHECK_REJECT).toBe('Their account stays as it is, and the officer tools stay closed. They can ask for a new check again from their account page.');
  });

  it('shows the banner only when the named sign-up really is in that state', () => {
    expect(bannerShown('approved', 'approved')).toBe(true);
    expect(bannerShown('rejected', 'rejected')).toBe(true);
    expect(bannerShown('reopened', 'reopened')).toBe(true);
    expect(bannerShown('approved', 'pending')).toBe(false);
    expect(bannerShown('approved', 'rejected')).toBe(false);
    expect(bannerShown('rejected', 'reopened')).toBe(false);
    expect(bannerShown('approved', undefined)).toBe(false);
  });
});
