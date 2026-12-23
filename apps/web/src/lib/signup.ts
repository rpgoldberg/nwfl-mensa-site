// The words and checks of the first-sign-in page (/account) and the approvers' queue
// (/officer-area/sign-ups), checked here on the server: both pages work with no script.
//
// Every sign-up gives a last name and a Mensa membership number, invited or not, and
// a first name, prefilled from the sign-in's given name; the API checks them again and refuses
// anything else. The number is digits only, as the API and the schema take it, and it is never given
// back in a form after a problem, nor in a log line. An approved member's /account
// shows their profile, the two names editable and the number shown only; one line by the sign-up's
// number field says it cannot be changed once sent, except through the site administrator. An enrolee with no account gets
// the form; a pending account the waiting line; a rejected sign-up says it was not approved; anyone
// else their standing. Officers and the Admin need no account: no form and no stop after
// signing in. With the officer check switched on in the API, anyone whose officer tools wait for the
// membership check (an officer has to pass it too) gets the form and the
// stop after signing in, and a notice (OFFICER_CHECK_NOTICE). The API's officer_tools decides, never the
// groups: while the API is switched off it says the tools are open, and all is as before. A guest member
// (another local group, or none) is told their standing in their own words (GUEST_TEXT). An
// approved account whose officer tools wait is told what opens them (officerCheckNotice)
// and, when the check has not confirmed their details, sends its names again for a fresh check. The queue is for the membership approvers and the Admin only, in plain words,
// never by colour alone. The Admin and the Membership Officer also see the rejections that
// can be reopened, and reopen one after a confirmation step; the person's /account then offers the
// form again (the API removes the account the rejection closed).
import { nameProblem as nameRule } from '../../server/names.mjs';
import type { Session } from '../../server/session.mjs';
import { isAdmin } from './approval-rules';
import type { Check, Decision, EarlierAccount, EarlierClaim, HandApprovalState, LateCheck, MembershipApi, MyAccount, NameLockState, OfficerCheckState, OfficerToolsState, PendingSignup, ProfileRefused, RejectedSignup, Route, SignupTryInfo, Typed } from './api/membership';
import { type SessionReaderDeps, sessionReader } from './api/membership';
import { ZONE } from './calendar';

export const ACCOUNT_PATH = '/account';
/** The API's own limits (apps/api/src/membership/service.ts). */
export const MAX_LAST_NAME = 80;
/** PROFILE-ID: as the API's (0028). */
export const MAX_FIRST_NAME = 80;
export const MAX_NUMBER_DIGITS = 12;

export const WAITING = 'Your sign-up is waiting for an officer to approve it.';

/**
 * SIGNUP-RETRY: what the check of a waiting sign-up came to. One line whatever was wrong: never which detail, and
 * never that a number is already claimed, which would tell a stranger about someone else's sign-up.
 */
export const NOT_CONFIRMED = 'We could not confirm the details you sent.';
export const NO_TRIES_LEFT = 'We could not confirm the details you sent, and you have no tries left.';
export const CHECK_INCOMPLETE = 'We could not finish checking your details. There is nothing you need to do: an officer will look at your sign-up.';
const TRY_TEXT: Record<SignupTryInfo['state'], string> = { not_confirmed: NOT_CONFIRMED, no_tries_left: NO_TRIES_LEFT, could_not_complete: CHECK_INCOMPLETE };
export const triesLeftText = (left: number): string => (left === 1 ? 'You have 1 try left.' : `You have ${left} tries left.`);

/** SIGNUP-RETRY: details sent again that the API would not take. None of them uses a try. */
export const RETRY_REFUSED: Record<'invalid' | 'on_file' | 'profile', string> = {
  invalid: 'Your details were not sent, and no try was used. Check your names and membership number, and send them again.',
  // Sent twice, sent from two places, or decided by an officer meanwhile; an API from before the retry says it too.
  on_file: 'This form was not sent, and no try was used. Your sign-up has changed since you opened the page: you may have sent it already.',
  profile: 'Your sign-in account has no name or email address yet, so your details could not be sent. No try was used. Please contact an officer for help.',
};

/** SIGNUP-RETRY: the API failed while details were sent again. It may have taken them or not, so nothing is said of a try. The page adds what to do. */
export const RETRY_UNKNOWN = 'Something went wrong, and we cannot tell whether your details were sent.';

/**
 * NAME-LOCK: why a member's names are shown and not asked for, and whom to ask. The page links the officer's title.
 * NAME-FREE: held is only an API of an earlier release that still keeps confirmed names; it says whom to ask, no more.
 */
export const NAME_LOCK_TEXT: Record<NameLockState, string> = {
  held: "If your name is wrong, please ask the club's Membership Officer.",
  being_checked: "Your name is being checked, so you cannot change it just now. If it is wrong, please ask the club's Membership Officer.",
};
/** NAME-LOCK: after a change the API refused. */
export const nameKept = (lock: NameLockState): string => `Your name was not changed. ${lock === 'held' ? "Please ask the club's Membership Officer." : 'It is being checked just now.'}`;

export interface SignupForm {
  firstName: string;
  lastName: string;
  membershipNumber: string;
}

export type SignupErrors = Partial<Record<keyof SignupForm, string>>;

/** On a problem, the names come back to the form; the number never does (D6). */
export type ParsedSignup = { ok: true; value: SignupForm } | { ok: false; errors: SignupErrors; values: { firstName: string; lastName: string } };

/** PROFILE-ID: the member's own two names. */
export interface ProfileForm {
  firstName: string;
  lastName: string;
}

export type ProfileErrors = Partial<Record<keyof ProfileForm, string>>;

export type ParsedProfile = { ok: true; value: ProfileForm } | { ok: false; errors: ProfileErrors; values: ProfileForm };

const DIGITS = new RegExp(`^[0-9]{1,${MAX_NUMBER_DIGITS}}$`);
/**
 * VET fix 1: typing noise in a number, dropped before the digit rule, as the API drops it: any space
 * (a no-break space too) and any dash or minus. Letters and every other mark are still refused.
 */
const NUMBER_NOISE = /[\p{Zs}\p{Pd}\u2212]/gu;
/** The most the number's field takes as typed: the digits with a space or a dash between each. */
export const MAX_NUMBER_TYPED = 2 * MAX_NUMBER_DIGITS;
/** A name's problem in words, or none: needed, at most 80 characters, no hidden character (server/names.mjs, the API's own rule). */
function nameProblem(name: string, which: 'first' | 'last', max: number): string | undefined {
  const problem = nameRule(name);
  if (problem === 'blank') return `Enter your ${which} name.`;
  if ([...name].length > max) return `Keep your ${which} name to ${max} characters or fewer.`;
  if (problem === 'hidden') return `Type your ${which} name again: it has a hidden character that cannot be kept.`;
  return undefined;
}

/** The two names of a form, trimmed, with their problems by field. */
function namesOf(field: (name: string) => string | undefined): { names: ProfileForm; errors: ProfileErrors } {
  const names = { firstName: (field('firstName') ?? '').trim(), lastName: (field('lastName') ?? '').trim() };
  const errors: ProfileErrors = {};
  const first = nameProblem(names.firstName, 'first', MAX_FIRST_NAME);
  const last = nameProblem(names.lastName, 'last', MAX_LAST_NAME);
  if (first !== undefined) errors.firstName = first;
  if (last !== undefined) errors.lastName = last;
  return { names, errors };
}

/**
 * A membership number as typed: its digits, typing noise dropped, or none when it is not 1 to 12
 * digits. The one check for the sign-up form and for the Admin's correction (PROFILE-ERASE).
 */
export function digitsOf(typed: string): string | undefined {
  const digits = typed.trim().replace(NUMBER_NOISE, '');
  return DIGITS.test(digits) ? digits : undefined;
}

/** The sign-up form's three fields, checked; each problem is said in words, by field. */
export function parseSignupForm(field: (name: string) => string | undefined): ParsedSignup {
  const { names, errors: nameErrors } = namesOf(field);
  const membershipNumber = digitsOf(field('membershipNumber') ?? '');
  const errors: SignupErrors = { ...nameErrors };
  if ((field('membershipNumber') ?? '').trim() === '') errors.membershipNumber = 'Enter your membership number.';
  else if (membershipNumber === undefined) errors.membershipNumber = `Enter your membership number using digits only, up to ${MAX_NUMBER_DIGITS} of them.`;
  if (membershipNumber === undefined || Object.keys(errors).length > 0) return { ok: false, errors, values: names };
  return { ok: true, value: { ...names, membershipNumber } };
}

/** SIGNUP-RETRY: the sign-up the form replaces, by the id the API gave the page; none when it is not one. */
export function retryOfForm(field: (name: string) => string | undefined): string | undefined {
  const id = field('retryOf') ?? '';
  return REQUEST_ID.test(id) ? id : undefined;
}

/** PROFILE-ID: the profile form's two names, checked as the sign-up's. A number posted with them is never read. */
export function parseProfileForm(field: (name: string) => string | undefined): ParsedProfile {
  const { names, errors } = namesOf(field);
  return Object.keys(errors).length > 0 ? { ok: false, errors, values: names } : { ok: true, value: names };
}

/** The order of the form's fields, which its error summary follows. */
const FIELDS: readonly (keyof SignupForm)[] = ['firstName', 'lastName', 'membershipNumber'];

/** Fix 1 (NOTE-6): the summary at the top of the form, one entry per problem, each linking to its field. */
export function errorSummary(errors: SignupErrors): Array<{ field: keyof SignupForm; text: string }> {
  return FIELDS.flatMap((field) => (errors[field] === undefined ? [] : [{ field, text: errors[field] }]));
}

/** PROFILE-ID: the profile form's summary; its fields' ids carry a "profile-" prefix. */
export function profileErrorSummary(errors: ProfileErrors): Array<{ field: string; text: string }> {
  return (['firstName', 'lastName'] as const).flatMap((field) => (errors[field] === undefined ? [] : [{ field: `profile-${field}`, text: errors[field] }]));
}

/** Fix round 3: the fresh check form's summary; its fields' ids carry a "recheck-" prefix. */
export function freshCheckErrorSummary(errors: ProfileErrors): Array<{ field: string; text: string }> {
  return (['firstName', 'lastName'] as const).flatMap((field) => (errors[field] === undefined ? [] : [{ field: `recheck-${field}`, text: errors[field] }]));
}

/** PROFILE-ID: the sign-up's first name, prefilled from the sign-in's given name when there is one. */
export function prefillFirstName(session: Pick<Session, 'givenName'>): string {
  return (session.givenName ?? '').trim();
}

/** PROFILE-ID: one plain address, as an Admin role mailbox is: no spaces, no query, no second @. */
const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

/**
 * PROFILE-ID: where to contact the site administrator: a mailto of the Admin role's address from
 * configuration (SITE_ADMIN_CONTACT), else, unset or not one plain address, the officers page, which
 * lists every office's contact. Never an empty or a broken link.
 */
export function adminContactHref(env: Record<string, string | undefined>): string {
  const address = (env['SITE_ADMIN_CONTACT'] ?? '').trim();
  return ADDRESS.test(address) ? `mailto:${address}` : '/officers';
}

/** PROFILE-ID (the editor): the one line by the number field. The page links the middle words. */
export const NUMBER_LOCKED = { before: 'Once you send it, your number can’t be changed. If it needs correcting, contact the ', link: 'site administrator', after: '.' } as const;

/** PROFILE-ID: what a sign-up typed, labelled, in the form's order, leaving out any value not held. */
export function typedFacts(typed: Typed): Array<[string, string]> {
  const facts: Array<[string, string | undefined]> = [
    ['First name', typed.firstName],
    ['Last name', typed.lastName],
    ['Membership number', typed.membershipNumber],
  ];
  return facts.filter((fact): fact is [string, string] => fact[1] !== undefined && fact[1] !== '');
}

/**
 * QUEUE-C: a pending sign-up's label and value pairs for its card's grid, in reading order: what it
 * typed, how the person came, and the day they signed up when the API sent it. The membership check
 * follows as its own pair across the card (checkText), so its sentence is never squeezed into a cell.
 */
/** How somebody came: never "invited" of one who came back, whose route is read from their sign-in's groups. */
function cameText({ route, earlierAccount: was }: Pick<PendingSignup, 'route' | 'earlierAccount'>): string {
  if (was === undefined) return ROUTE_TEXT[route];
  if (!was.approved) return 'Signed up again';
  const until = was.endedAt?.toLocaleDateString('en-US', { timeZone: ZONE, month: 'long', year: 'numeric' });
  return until === undefined ? 'Came back: had an account before' : `Came back: had an account until ${until}`;
}

/** One number, one member holds for numbers on file: said where a person has none. */
export const NO_NUMBER = 'No number on file';

export function pendingFacts(signup: Pick<PendingSignup, 'firstName' | 'lastName' | 'membershipNumber' | 'route' | 'createdAt' | 'tryNumber' | 'triesAllowed' | 'earlierAccount'>): Array<[string, string]> {
  const facts: Array<[string, string]> = [...typedFacts(signup), ...(signup.membershipNumber === undefined ? [['Membership number', NO_NUMBER] as [string, string]] : []), ['How they came', cameText(signup)]];
  if (signup.createdAt) facts.push(['Signed up', formatMoment(signup.createdAt)]);
  if (signup.tryNumber !== undefined) facts.push(['Try', `${signup.tryNumber} of ${signup.triesAllowed}`]);
  return facts;
}

/** QUEUE-C: a rejected sign-up's pairs, in reading order: what it typed, then the day it was rejected when the API sent it. */
export function rejectedFacts(signup: Pick<RejectedSignup, 'firstName' | 'lastName' | 'membershipNumber' | 'rejectedAt'>): Array<[string, string]> {
  const facts = typedFacts(signup);
  if (signup.rejectedAt) facts.push(['Rejected on', formatMoment(signup.rejectedAt)]);
  return facts;
}

export const PROFILE_SAVED = 'Your profile has been saved.';

export const PROFILE_REFUSED: Record<ProfileRefused['reason'], string> = {
  invalid: 'Your profile was not saved. Check your first and last name, and save it again.',
  not_member: 'Your profile can only be changed once your account has member access.',
  // NAME-HISTORY: the API's MAX_NAME_CHANGES, by the group's own calendar day.
  too_many: 'Your name was not changed. You have already changed it 5 times today. You can change it again tomorrow.',
};

/** What /account shows. */
export type AccountView = 'form' | 'waiting' | 'member' | 'affiliate' | 'lapsed' | 'removed' | 'rejected' | 'officer' | 'not-club';

/** Fix 1 (SHOULD-2): officers and the Admin use the officer area with no member account. */
export function needsNoAccount(session: Session): boolean {
  return session.officer || isAdmin(session);
}

/** OFFICER-VERIFY: the groups that may carry an officer power (the API's groups.ts isPowerGroup), by internal name. */
const POWER_GROUPS = new Set(['nwfl-officers', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers']);
const OFFICE_GROUP = 'nwfl-office-';

/** OFFICER-VERIFY: whether to ask the API about officer tools at all (it alone says whether they wait). */
function mayHoldOfficerTools(session: Pick<Session, 'groups'>): boolean {
  return session.groups.some((g) => POWER_GROUPS.has(g) || (g.startsWith(OFFICE_GROUP) && g.length > OFFICE_GROUP.length));
}

/** Who may send a sign-up: one of the group's enrolees, or (OFFICER-VERIFY) anyone whose officer tools wait for the check. */
export function maySignUp(session: Pick<Session, 'enrolee'>, officerTools: OfficerToolsState): boolean {
  return session.enrolee || officerTools === 'awaiting_check';
}

/** OFFICER-VERIFY: on /account while the person's officer tools wait for the membership check. */
export const OFFICER_CHECK_NOTICE = 'Your officer tools open once your membership is confirmed. Until then you see what the public sees.';

/**
 * OFFICER-VERIFY fix round 3: what an approved account's waiting officer tools wait for, in plain words
 * (the API's officer_check). The tools need a check that confirmed the number, both names and the
 * chapter's own group, or the Admin's grant for a member of another group.
 */
export const OFFICER_CHECK_TEXT: Record<OfficerCheckState, string> = {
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
  // They came back after their account ended.
  held: 'You are a member again. Your officer tools are off until the Admin turns them on.',
  // The approvers' queue has it.
  no_checks_left:
    'Your officer tools are still waiting. You have used your three new checks, and the membership check could not confirm your details. The Membership Officer or another approver will look at it. You can also contact the Membership Officer.',
};

/** The same for somebody who came back and still waits: the tools stay off after the approval too. */
export const OFFICER_TOOLS_HELD_WAITING = 'You had an account here before. Your officer tools are off until the Admin turns them on, also after your sign-up is approved.';

/** How many more new checks a member may ask for. */
export const checksLeftText = (left: number): string => (left === 1 ? 'You can ask for 1 more check.' : `You can ask for ${left} more checks.`);

/** Fix round 3: an approved account whose tools wait with nothing to check again here (lapsed, removed, no number on file). */
export const OFFICER_CHECK_CONTACT = 'Your officer tools are waiting for your membership to be confirmed. Please contact the Membership Officer.';

/** OFFICER-VERIFY: the notice on /account while the person's officer tools wait; none when they do not. */
export function officerCheckNotice(officerTools: OfficerToolsState, officerCheck: OfficerCheckState | undefined, account: MyAccount | undefined): string | undefined {
  if (officerTools !== 'awaiting_check') return undefined;
  if (officerCheck === 'held' && account?.status === 'pending') return OFFICER_TOOLS_HELD_WAITING;
  if (officerCheck !== undefined) return OFFICER_CHECK_TEXT[officerCheck];
  return account === undefined || account.status === 'pending' ? OFFICER_CHECK_NOTICE : OFFICER_CHECK_CONTACT;
}

/** Fix round 3: whether /account offers the fresh check: the tools wait, and the details are theirs to confirm. */
export function mayAskFreshCheck(officerTools: OfficerToolsState, officerCheck: OfficerCheckState | undefined): boolean {
  return officerTools === 'awaiting_check' && (officerCheck === 'confirm_details' || officerCheck === 'not_confirmed');
}

/** On the queue, a fresh check an approved member asked for that found an email mismatch. */
export const FRESH_CHECK_QUEUED =
  'Already a member: this is a new membership check they asked for, so that their officer tools can open. Approving confirms the check; rejecting leaves things as they were. Neither changes their account.';
/** What rejecting such a fresh check does, said where the approver confirms the rejection. */
export const FRESH_CHECK_REJECT = 'Their account stays as it is, and the officer tools stay closed. They can ask for a new check again from their account page.';

/** On the queue, a member whose three new checks are used and did not open their officer tools. */
export const CHECKS_USED_QUEUED =
  'Already a member: they asked for three new membership checks, so that their officer tools can open, and none did. There is nothing to approve. Contact them to find out what is wrong. Then you can let them ask three more times.';
/** What giving them more checks does. */
export const CHECKS_USED_REJECT = 'They can ask for three more checks from their account page. Their account stays as it is, and the officer tools stay closed until a check confirms them.';

/** The queue's words for an approved member's fresh check; none for a first sign-up. */
export function freshCheckOf(signup: Pick<PendingSignup, 'freshCheck' | 'handApproval'>): { note: string; reject: string; usedUp: boolean } | undefined {
  if (!signup.freshCheck) return undefined;
  const usedUp = signup.handApproval === 'needs_check';
  return usedUp ? { note: CHECKS_USED_QUEUED, reject: CHECKS_USED_REJECT, usedUp } : { note: FRESH_CHECK_QUEUED, reject: FRESH_CHECK_REJECT, usedUp };
}

export const FRESH_CHECK_ASKED = 'Thank you. A new membership check has been asked for.';

/** Fix round 3: the fresh check the API would not take, by the sign-up's own refusals. */
export const FRESH_CHECK_REFUSED: Record<'invalid' | 'on_file' | 'profile' | 'too_many', string> = {
  invalid: 'The new check was not asked for. Check your names, and try again.',
  on_file: 'A new check could not be asked for: one is already under way, or none is needed. Nothing was changed.',
  // The first check may still answer, and it is about the names of the sign-up (the API refuses any others meanwhile).
  profile: "The new check was not asked for. Your name is being checked, so you cannot change it just now. You can ask now with the names you signed up with. If they are wrong, please ask the club's Membership Officer.",
  too_many: 'The new check was not asked for. You have already changed your name 5 times today. You can ask again with the name shown below, or change it tomorrow.',
};

/** A guest member's standing: they read what members read. */
export const GUEST_TEXT = 'Your account has guest member access: you can read everything our own members read.';

/**
 * D3: the form only for one of the group's enrolees with no account yet who is neither an officer nor
 * the Admin (they get a plain line instead); a standing for any account. OFFICER-VERIFY: the form for
 * anyone with no account whose officer tools wait for the check (the API's answer). A removed account
 * that was never checked is a sign-up an approver rejected (the API removes it with the rejection, fix
 * 1); a member removed later was checked when approved, so the two read differently.
 */
export function accountView(session: Session, account: MyAccount | undefined, officerTools: OfficerToolsState = 'none', maySignUpAgain = false): AccountView {
  if (maySignUpAgain && maySignUp(session, officerTools)) return 'form';
  if (account === undefined) return officerTools === 'awaiting_check' ? 'form' : needsNoAccount(session) ? 'officer' : session.enrolee ? 'form' : 'not-club';
  if (account.status === 'pending') return 'waiting';
  return account.status === 'removed' && account.verifiedOn === undefined ? 'rejected' : account.status;
}

export const STANDING_TEXT: Record<Exclude<AccountView, 'form'>, string> = {
  waiting: WAITING,
  member: 'Your account has member access.',
  affiliate: 'Your account has member access as an affiliated officer.',
  lapsed: 'Your member access is paused until an officer completes the yearly membership check.',
  removed: 'Your member access has ended.',
  rejected: 'Your sign-up was not approved.',
  officer: 'You need no member account to use the officer area.',
  'not-club': 'This sign-in is not one of the group’s accounts, so there is nothing to sign up for here.',
};

/** Above the form of a person whose account ended, or whose earlier sign-up was not approved and erased since. */
export function signUpAgainText(account: MyAccount | undefined): string | undefined {
  if (account?.status !== 'removed') return undefined;
  const why = account.verifiedOn === undefined ? 'Your earlier sign-up was not approved, and its details were erased.' : STANDING_TEXT.removed;
  return `${why} You can sign up again here. An officer decides, as for a new member.`;
}

/** The standing line for a view: a guest member's in their own words, a waiting sign-up's by its check. */
export function standingText(view: Exclude<AccountView, 'form'>, account: MyAccount | undefined, signupTry?: SignupTryInfo): string {
  if (view === 'waiting' && signupTry !== undefined) return TRY_TEXT[signupTry.state];
  if (view === 'member' && (account?.localGroup === 'guest' || account?.localGroup === 'guest_unlisted')) return GUEST_TEXT;
  return STANDING_TEXT[view];
}

/** Fix 1 (SHOULD-1): after "Your sign-up was not approved." The page links the officer's title to /officers. */
export const REJECTED_CONTACT = "If you think this is a mistake, please contact the club's Membership Officer.";

export const SIGNUP_REFUSED: Record<'invalid' | 'on_file' | 'profile', string> = {
  invalid: 'Your sign-up was not accepted. Check your names and membership number, and send it again.',
  on_file: 'A sign-up is already on file for this account. An officer will look at it.',
  profile: 'Your sign-in account has no name or email address yet, so the sign-up could not be sent. Please contact an officer for help.',
};

/** An old form from someone whose sign-up is decided: no officer looks at it. The page says where they stand. */
export const SIGNUP_NOT_SENT = 'Your sign-up was not sent: this account already has one on file.';

export const ROUTE_TEXT: Record<Route, string> = {
  invite: 'Invited by an officer',
  signup: 'Signed up on the site',
  admin_grant: 'Granted by the Admin or the Webmaster',
};

/** A sign-up the check has not answered, in its first day: no approving it yet. */
export const CHECK_AWAITED = 'The membership check has not answered yet. It usually takes a few minutes.';

export const CHECK_TEXT: Record<Check, string> = {
  unchecked: 'Not checked yet',
  verified_local: 'Confirmed by the membership verification service',
  verified_other_group: 'Confirmed by the membership verification service as a member of another local group',
  not_found: 'Not confirmed by the membership verification service',
  error: 'The membership verification service could not complete the check',
  email_mismatch: 'Number and last name confirmed by the membership verification service, but the email differs',
  duplicate_claim: 'This membership number was already claimed by another account',
};

const DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });
const MOMENT = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, year: 'numeric', month: 'long', day: 'numeric' });

/** A calendar day (YYYY-MM-DD) as people read it: "October 20, 2026". */
export function formatDay(iso: string): string {
  return DAY.format(new Date(`${iso}T00:00:00Z`));
}

/** A moment as people read it, by the Central calendar. */
export function formatMoment(at: Date): string {
  return MOMENT.format(at);
}

/** The check's outcome, with its day when there is one. */
export function checkText(verification: Check, verifiedOn: string | undefined): string {
  return verifiedOn === undefined ? CHECK_TEXT[verification] : `${CHECK_TEXT[verification]}, on ${formatDay(verifiedOn)}`;
}

/**
 * VET: what the approver must do before approving, in words, for the outcomes that need a confirmation;
 * none for the others. An email the membership verification service did not confirm
 * is confirmed with the member, from the approver's own mailbox (the site never mails anyone about
 * it); a duplicate claim waits for an officer, naming the earlier claim by its display name and day
 * when the verifier named it. SITE-ERROR-CONFIRM: after a check that could not be completed, or did not
 * confirm the person, the membership is confirmed another way, unless the sign-up cannot be approved by
 * hand at all (an invited one, INVITE_UNCONFIRMED).
 */
export function checkWarning(signup: Pick<PendingSignup, 'verification' | 'earlierClaim' | 'otherClaims' | 'membershipNumber' | 'numberTaken' | 'handApproval' | 'awaitingCheck' | 'freshCheck'>): string | undefined {
  // Nothing to approve, so nothing to do before it.
  if (freshCheckOf(signup)?.usedUp) return undefined;
  // Still unanswered after its first day. The API says "by hand" only while the officer check is on.
  if (signup.verification === 'unchecked' && signup.handApproval !== undefined && approvableByHand(signup)) {
    return 'The membership check has still not answered. Approve this sign-up only if you know this person is a member.';
  }
  if (signup.verification === 'email_mismatch') {
    return 'The membership verification service did not confirm this email. Confirm with the member that this sign-up is theirs, from your own mailbox, before approving.';
  }
  if (signup.verification === 'error' && approvableByHand(signup)) return 'The membership check could not be completed. Confirm the membership another way before approving.';
  if (signup.verification === 'not_found' && approvableByHand(signup)) {
    return 'The membership verification service did not confirm this person. Confirm the membership another way before approving.';
  }
  // An open claim on the number is settled with this one (sharedNumber), and says more.
  if (signup.verification !== 'duplicate_claim' || sharedNumber(signup) !== undefined) return undefined;
  const earlier = signup.earlierClaim;
  const when = earlier?.signedUpAt === undefined ? '' : `, ${formatMoment(earlier.signedUpAt)}`;
  // Fix 1 (N2): a claim since closed is never named.
  const which = earlier === undefined ? '' : earlier.closed ? `: an earlier claim (since closed)${when}` : ` (${named(earlier)}${when})`;
  return `Another account claimed this number before${which}. Nobody else waits or is approved with it here now. Confirm with the member that the number is theirs before approving.`;
}

/** Before a record is erased, or a number corrected, for somebody with a new sign-in: the only way to know it is the member who asks. */
export const ASK_THE_MEMBER = 'ask the member first, at the email address on the old record and not at a new one: somebody else could be asking.';

/** On every such card: what approving gives (0051). */
const TOOLS_STAY_OFF = 'If this person was an officer before: approving makes them a member. The officer tools stay off until the Admin gives them back.';

/** What an approver is told of the account a sign-in had before, and what approving gives. */
export function earlierAccountText(was: EarlierAccount | undefined): string | undefined {
  return was && `${earlierDates(was)} ${TOOLS_STAY_OFF}`;
}

function earlierDates(was: EarlierAccount): string {
  const on = (at: Date | undefined): string => (at === undefined ? '' : ` on ${formatMoment(at)}`);
  const refused = `was not approved${was.notApprovedAt ? `,${on(was.notApprovedAt)}` : ''}.`;
  if (!was.approved) return `An earlier sign-up from this sign-in ${refused} Its details were erased.`;
  const ended = was.endedAt === undefined ? 'The site does not keep the reason why it ended.' : `It ${was.decidedAt ? `was approved${on(was.decidedAt)} and ` : ''}ended${on(was.endedAt)}. The site does not keep the reason.`;
  return `This sign-in had an account here before. ${ended}${was.notApprovedAt ? ` A sign-up after that ${refused}` : ''}`;
}

/** Who a claim is, never by the name alone: a person chooses it. */
const named = (claim: EarlierClaim): string => [claim.displayName, claim.email].filter(Boolean).join(', ');
const digits = (number: string | undefined): string => (number ?? '').replace(/^0+/, '');

/**
 * One number, one member: the other open claims on this sign-up's number, in words. Taken: a member holds it, so this
 * one is not approved until that is settled. Waiting: only one of them can have it, so approving this one rejects the
 * others, which the approver says in a box of its own (reject_other_claims). None when nobody else claims the number.
 */
export function sharedNumber(
  signup: Pick<PendingSignup, 'earlierClaim' | 'otherClaims' | 'membershipNumber' | 'numberTaken'>,
): { taken: string } | { waiting: string; box: string } | undefined {
  // The check's earlier claim may be on another number by now (corrected).
  const claims = [signup.earlierClaim, ...(signup.otherClaims ?? [])].filter((claim) => claim !== undefined && !claim.closed && claim.membershipNumber !== undefined && digits(claim.membershipNumber) === digits(signup.membershipNumber)) as EarlierClaim[];
  if (signup.numberTaken) {
    const holder = claims.find((claim) => claim.approved);
    return { taken: `Another member already has this membership number${holder ? `: ${named(holder)}` : ''}. Only one person can have it. The Admin can correct that member’s number or erase their record, on the Member records page. After that this sign-up can be approved. If this may be the same person with a new sign-in, ${ASK_THE_MEMBER}` };
  }
  // Which claims wait is known only from an API that says what the check answered on each.
  const waiting = claims.filter((claim) => claim.verification !== undefined);
  if (waiting.length === 0) return undefined;
  const one = waiting.length === 1;
  const who = waiting.map((claim) => `${claim.displayName} (${claim.email ?? 'no email'})`).join('; ');
  return {
    waiting: `${one ? 'Someone else is' : `${waiting.length} other people are`} also waiting with this membership number: ${who}. Only one person can have it. Approving this sign-up rejects the other${one ? '' : 's'}.`,
    box: `This number belongs to this person. Reject the sign-up${one ? '' : 's'} of ${who} too.`,
  };
}

/** Where a claim beside this one stands, and what the check said of it. */
export function claimFacts(claim: EarlierClaim): Array<[string, string]> {
  if (claim.verification === undefined) return [];
  return [['Where it stands', claim.approved ? 'Approved member' : 'Waiting for approval'], ['Membership check', checkText(claim.verification, claim.verifiedOn)]];
}

/** NAME-HISTORY: an earlier claim whose name was changed after the check confirmed another; none for any other. */
export function nameChangedText(claim: Pick<EarlierClaim, 'nameChanged'>): string | undefined {
  if (claim.nameChanged === undefined) return undefined;
  const { confirmedName } = claim.nameChanged;
  const which = confirmedName === undefined ? 'The Admin and the Membership Officer can see which name it confirmed.' : `The check confirmed the name ${confirmedName}.`;
  return `The name was changed after the membership check. ${which}`;
}

/**
 * VET fix 1: the label of the box an approver ticks to approve a warning outcome, in words for
 * each; none for the others. The API refuses the approval without it (confirmed_warning).
 */
export function confirmText(verification: Check, handApproval?: HandApprovalState): string | undefined {
  if (verification === 'unchecked' && handApproval !== undefined) return 'I know this person is a member.';
  if (verification === 'email_mismatch') return 'I confirmed with the member that this sign-up is theirs.';
  if (verification === 'duplicate_claim') return 'I confirmed with the member that this number is theirs.';
  if (verification === 'error') return 'The check could not be completed, so I confirmed the membership another way.';
  if (verification === 'not_found') return 'The service did not confirm this person, so I confirmed the membership another way.';
  return undefined;
}

/**
 * VET fix 1: the API refuses an unconfirmed approval of a warning outcome as it refuses a closed one
 * (FAILED_PRECONDITION). Told apart by the queue as it is now: still waiting, with a box on its
 * card (approvable by hand, and confirmText has words for it) that was not ticked, it was the
 * confirmation that was missing.
 */
export function decisionRefusal(
  reason: 'own' | 'closed' | 'changed',
  form: DecisionForm,
  queue: ReadonlyArray<Pick<PendingSignup, 'requestId' | 'verification' | 'handApproval' | 'awaitingCheck' | 'earlierClaim' | 'otherClaims' | 'membershipNumber' | 'numberTaken'>> | undefined,
): Refused {
  if (reason !== 'closed' || form.decision !== 'approve') return reason;
  const waiting = queue?.find((r) => r.requestId === form.requestId);
  if (waiting?.awaitingCheck) return 'awaiting';
  if (waiting?.numberTaken) return 'taken';
  if (waiting !== undefined && !form.others && sharedNumber(waiting) !== undefined && approvableByHand(waiting)) return 'unconfirmed';
  // Confirmed on a page that did not say what it showed: an unanswered sign-up is not approved by it.
  if (form.confirmed) return form.shown === undefined && waiting?.verification === 'unchecked' && waiting.handApproval === 'open' ? 'changed' : reason;
  return waiting !== undefined && approvableByHand(waiting) && confirmText(waiting.verification, waiting.handApproval) !== undefined ? 'unconfirmed' : reason;
}

/** D4: the membership approvers and the Admin, by the internal groups the session carries (server/groups.mjs). */
export function isMembershipApprover(session: { groups: readonly string[] } | undefined): boolean {
  return session !== undefined && (session.groups.includes('nwfl-membership-approvers') || session.groups.includes('nwfl-admin'));
}

/**
 * REOPEN: the Admin and the Membership Officer's seat (nwfl-office-membership), as the API's
 * requireSignupReopener: not every membership approver.
 */
export function isSignupReopener(session: { groups: readonly string[] } | undefined): boolean {
  return session !== undefined && (session.groups.includes('nwfl-admin') || session.groups.includes('nwfl-office-membership'));
}

/**
 * The officer area's link to the sign-ups page, named by what the person may do there: the queue for
 * the membership approvers and the Admin; for the Membership Officer's seat without the approvers
 * group (REOPEN), the rejections alone. None for anyone else.
 */
export function signUpsLink(session: { groups: readonly string[] } | undefined): string | undefined {
  if (isMembershipApprover(session)) return 'Sign-ups to approve';
  return isSignupReopener(session) ? 'Rejected sign-ups to reopen' : undefined;
}

/**
 * NOTE-1: the sign-ups page's title and heading, by what the person may do there, the same words as
 * the officer area's link: the Membership Officer's seat without the approvers group sees the
 * rejections alone.
 */
export function signUpsTitle(session: { groups: readonly string[] } | undefined): string {
  return signUpsLink(session) ?? 'Sign-ups to approve';
}

export interface DecisionForm {
  decision: 'approve' | 'reject' | 'reopen' | 'seen';
  requestId: string;
  /**
   * A rejection or a reopening is applied only once confirmed; an approval at once. VET fix 1: an
   * approval of a warning outcome sends it as confirmed_warning (its box), which the API needs.
   */
  confirmed: boolean;
  /** The box about the others on the number: they are rejected with this approval. */
  others?: true;
  /** What the card showed (PendingSignup seen), which the decision is on; absent from a page or an API before it. */
  shown?: string;
}

/** The API's `seen`: a digest. */
const SHOWN = /^[0-9a-f]{64}$/;
/** The API's request ids, lower-case. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseDecisionForm(field: (name: string) => string | undefined): { ok: true; value: DecisionForm } | { ok: false } {
  const decision = field('decision');
  const requestId = field('request') ?? '';
  if ((decision !== 'approve' && decision !== 'reject' && decision !== 'reopen' && decision !== 'seen') || !REQUEST_ID.test(requestId)) return { ok: false };
  const shown = field('shown') ?? '';
  if (shown !== '' && !SHOWN.test(shown)) return { ok: false };
  return { ok: true, value: { decision, requestId, confirmed: field('confirmed') === 'yes', ...(field('others') === 'yes' ? { others: true as const } : {}), ...(shown !== '' ? { shown } : {}) } };
}

export type Done = 'approved' | 'rejected' | 'reopened';

const DONE_TEXT: Record<Done, string> = {
  approved: 'Approved. The account now has member access.',
  rejected: 'Rejected. The sign-up has been removed from the queue.',
  reopened: 'Reopened. The person can now send the sign-up form again from their account page.',
};

/** The outcome named by the address the queue lands on after a decision (?done=approved|rejected|reopened). */
/**
 * WEB-SMALL-1: the outcome a decision's redirect names, with the sign-up it names (one id, well formed);
 * the page shows its banner only once the API says that sign-up really is so (bannerShown).
 */
export function doneFromQuery(params: URLSearchParams): { done: Done; requestId: string } | undefined {
  const done = params.get('done');
  const ids = params.getAll('request');
  const requestId = ids.length === 1 ? (ids[0] as string) : '';
  if (!REQUEST_ID.test(requestId)) return undefined;
  return done === 'approved' || done === 'rejected' || done === 'reopened' ? { done, requestId } : undefined;
}

/** Where a decision lands: the queue, naming the outcome and the sign-up. */
export function donePath(here: string, done: Done, requestId: string): string {
  return `${here}?done=${done}&request=${encodeURIComponent(requestId)}`;
}

/** WEB-SMALL-1: the banner only when the named sign-up's real state is the one named; no answer, no banner. */
export function bannerShown(done: Done, decision: Decision | undefined): boolean {
  return decision === done;
}

/** What an approver may do by hand: the API's answer (switched on); with none, the rule as before (R33). */
function handApprovalOf(signup: Pick<PendingSignup, 'handApproval' | 'verification' | 'awaitingCheck' | 'numberTaken'>): HandApprovalState | 'not_as_member' | 'awaiting' | 'taken' {
  if (signup.numberTaken) return 'taken';
  if (signup.awaitingCheck) return 'awaiting';
  return signup.handApproval ?? (signup.verification === 'verified_other_group' ? 'not_as_member' : 'open');
}

/**
 * Whether the queue offers Approve: as the API decides and enforces it (local-group.ts handApproval), switched
 * on: an invited sign-up only once the check confirmed it (an officer has to
 * pass it too), another group's member as a guest. Switched off, as before: everyone
 * but an other-group match.
 */
export function approvableByHand(signup: Pick<PendingSignup, 'handApproval' | 'verification' | 'awaitingCheck' | 'numberTaken'>): boolean {
  const state = handApprovalOf(signup);
  return state === 'open' || state === 'as_guest';
}

/** The note a card carries about approving it by hand, if any. */
export function approvalNote(signup: Pick<PendingSignup, 'handApproval' | 'verification' | 'awaitingCheck' | 'freshCheck' | 'numberTaken'>): string | undefined {
  // Said by the card's own note (freshCheckOf).
  if (freshCheckOf(signup)?.usedUp) return undefined;
  return { taken: undefined, awaiting: CHECK_AWAITED, open: undefined, as_guest: GUEST_APPROVAL, needs_check: INVITE_UNCONFIRMED, not_as_member: OTHER_GROUP_TEXT }[handApprovalOf(signup)];
}

/** With the officer check switched off, an other-group match is not approved as a member. */
export const OTHER_GROUP_TEXT =
  'This person is a member of another local group, so the sign-up cannot be approved as a member here. Reject it, or ask the Admin or the Webmaster about affiliate access.';

export const INVITE_UNCONFIRMED =
  'An invited sign-up can be approved only once the membership check has confirmed the membership number and names. This one has not been, so it cannot be approved here: reject it, and it can then be reopened for a new check.';

/** An other-group sign-up is approved as a guest member, who reads what members read: said before the approver decides. */
export const GUEST_APPROVAL = 'This person is a member of another local group, or of none. If you approve, they can read everything our own members read. That includes older newsletters with members’ printed names, phone numbers and home addresses.';

const LOCAL_GROUP_TEXT = { chapter: 'this chapter', guest: 'guest member', guest_unlisted: 'guest member; not a known local group name: check it' } as const;

/** OFFICER-VERIFY: what the check said of the first name and the local group, as label and value pairs. */
export function checkFacts(signup: Pick<LateCheck, 'firstNameMatched' | 'localGroup' | 'localGroupStanding'>): Array<[string, string]> {
  const facts: Array<[string, string]> = [];
  if (signup.firstNameMatched !== undefined) facts.push(['First name check', signup.firstNameMatched ? 'Confirmed' : 'Did not match']);
  if (signup.localGroup !== undefined) facts.push(['Local group', signup.localGroupStanding ? `${signup.localGroup} (${LOCAL_GROUP_TEXT[signup.localGroupStanding]})` : signup.localGroup]);
  return facts;
}

export function doneText(done: Done): string {
  return DONE_TEXT[done];
}

type Refused = 'own' | 'closed' | 'changed' | 'unconfirmed' | 'awaiting' | 'taken';
export const DECISION_REFUSED: Record<Refused, string> = {
  changed: 'This sign-up has changed since you opened the page. Please look at it again.',
  taken: 'Nothing was changed: another member already has this membership number. The list below is as it is now.',
  own: 'Nothing was changed: no one decides on their own sign-up, or on another with their own membership number.',
  closed: 'Nothing was changed: this sign-up was already decided, or it cannot be approved as a member. The list below is as it is now.',
  unconfirmed: 'Nothing was changed: tick the box by the warning to say you confirmed it, then approve. The list below is as it is now.',
  awaiting: 'Nothing was changed: the membership check has not answered yet, so this sign-up cannot be approved now. The list below is as it is now.',
};

/** An answer that came after an approval by hand. */
export const LATE_CHECK_NOTE = 'An approver approved this sign-up before the membership check answered. This is what it has answered since. Their account has not changed.';
/** Beside a name changed after the approval. */
export const LATE_CHECK_NAME_CHANGED = 'The name was changed after the approval. This answer is about the name before that.';
/** With an answer that did not confirm the person: what is left to do. */
export const LATE_CHECK_ASK = 'Ask this person about their membership. If they are not a member, tell the Admin, who can end their access.';
const CONFIRMING: readonly Check[] = ['verified_local', 'verified_other_group'];
export const lateCheckAsk = (late: Pick<LateCheck, 'verification'>): string | undefined => (CONFIRMING.includes(late.verification) ? undefined : LATE_CHECK_ASK);
export function lateCheckFacts(late: LateCheck): Array<[string, string]> {
  return [...typedFacts(late), ...(late.approvedAt ? [['Approved on', formatMoment(late.approvedAt)] as [string, string]] : []), ...checkFacts(late)];
}
/** Clearing it that the API refused. */
export const SEEN_REFUSED: Record<'own' | 'closed', string> = {
  own: 'Nothing was changed: no one clears the answer about themselves.',
  closed: 'Nothing was changed: another approver has already cleared this answer.',
};

/** REOPEN: a reopening the API refused. */
export const REOPEN_REFUSED: Record<'own' | 'closed', string> = {
  own: 'Nothing was changed: only the Admin or the Membership Officer reopens a sign-up, and never their own.',
  closed: 'Nothing was changed: this sign-up can no longer be reopened. The list below is as it is now.',
};

/** NOTE-1: an approval or rejection the API refused because the person is not an approver at all. */
export const NOT_AN_APPROVER = 'Nothing was changed: only the sign-up approvers can approve or reject a sign-up.';

/**
 * The words for a refused decision. The API answers PERMISSION_DENIED both for an approver's own
 * sign-up and for someone who may not approve at all (the Membership Officer's seat without the
 * approvers group); the page knows which, so it says the one that fits.
 */
export function refusedText(refused: { reason: Refused; reopen: boolean; seen?: boolean }, approver: boolean): string {
  if (refused.seen && approver) return SEEN_REFUSED[refused.reason === 'own' ? 'own' : 'closed'];
  if (refused.reopen) return REOPEN_REFUSED[refused.reason === 'own' ? 'own' : 'closed'];
  return refused.reason === 'own' && !approver ? NOT_AN_APPROVER : DECISION_REFUSED[refused.reason];
}

/**
 * NOTE-4: the most rejections the API lists for reopening, newest first, with no paging (its
 * MAX_REJECTED_LISTED, apps/api/src/membership/service.ts). A full list says so, so an older one is
 * never hidden without a word.
 */
export const REJECTED_LISTED_MAX = 50;

export function rejectedShownNote(count: number): string | undefined {
  return count >= REJECTED_LISTED_MAX ? `Showing the latest ${REJECTED_LISTED_MAX} rejected sign-ups. Any older ones are not shown here.` : undefined;
}

/**
 * D3: where a sign-in goes first. One of the group's enrolees with no account yet goes to /account,
 * after each sign-in until they have signed up (then they have an account, pending or decided);
 * anyone else goes back where they were. Officers and the Admin are never stopped: they need no
 * member account (fix 1, SHOULD-2). OFFICER-VERIFY: anyone with no account whose officer tools wait for
 * the membership check (the API's answer, never the groups) is stopped too. When the API cannot say, the
 * return is honoured: signing in never fails for this.
 */
export async function firstStop(session: Session, back: string, api: MembershipApi | undefined, deps: SessionReaderDeps): Promise<string> {
  const tools = mayHoldOfficerTools(session);
  if (api === undefined || (!tools && (!session.enrolee || needsNoAccount(session)))) return back;
  const { reader } = sessionReader(session, deps);
  if (reader === undefined) return back;
  try {
    if (!tools) return (await api.getMyAccount(reader)) === undefined ? ACCOUNT_PATH : back;
    const { account, officerTools } = await api.getMyStanding(reader);
    if (account !== undefined) return back;
    return officerTools === 'awaiting_check' || (session.enrolee && !needsNoAccount(session)) ? ACCOUNT_PATH : back;
  } catch {
    return back;
  }
}
