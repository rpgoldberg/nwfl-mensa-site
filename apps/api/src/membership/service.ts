// ============================================================================
// MembershipService (R24, R33, MT-19): sign-ups, their approval, the member
// list and affiliate grants. Site callers only (auth/caller.ts).
//
//   SubmitSignup        a signed-in person: name and email from the token,
//                       last name and number as typed, both required for
//                       every sign-up, invited or not (W-SIGNUP D1), with
//                       nothing hidden in a name (names.ts); the first
//                       name as typed, optional (PROFILE-ID). A token
//                       with the invited group (fc INVITE1) opens the
//                       account with the invite route; it still waits for
//                       the verifier or an approver (D2). OFFICER-VERIFY,
//                       switched on only: so does any officer power, held
//                       or withheld, and the invite route then needs the
//                       first name, which the check compares. A repeat, or an
//                       account already past pending, gets ONE answer
//                       whatever the reason, so the call tells nothing.
//                       Fix round 3, switched on only: with one way round,
//                       so that no officer is left with tools that can
//                       never open. An approved member or affiliate whose
//                       powers are withheld, and whose check has not
//                       confirmed number, last name and first name in the
//                       chapter's group (officerCheckOf), sends their
//                       names again and is checked afresh: the names
//                       replace the profile's, the number never changes
//                       (sent, it must be the one on file), and the
//                       sign-up is marked for the verifier (0033
//                       recheck_requested_at). Their standing is as it
//                       was until the check answers (verifier.ts). A fresh
//                       check that finds an email mismatch opens nothing
//                       by itself (ruling 3): it joins the approvers'
//                       queue (fresh_check), where ApproveSignup with
//                       confirmed_warning makes it the sign-up's check
//                       and RejectSignup declines it; neither touches the
//                       decision or the account. Three fresh checks,
//                       then the approvers have it in the same queue, and
//                       RejectSignup gives three more.
//                       SIGNUP-RETRY, switched on or off (signup-try.ts): with
//                       retry_of, a person whose waiting sign-up the check did
//                       not confirm sends their details again, three tries in
//                       all; any other retry_of gets the ONE answer too.
//   GetMyAccount        the caller's own account and, for an approved member,
//                       their profile: the names and the number (PROFILE-ID);
//                       and whether their officer tools are open or wait for
//                       the membership check (OFFICER-VERIFY: open for every
//                       power holder while switched off). Switched on, also
//                       the reported local group and what it makes them,
//                       and for an approved account whose tools wait, what
//                       opens them (officer_check): their details again
//                       for a fresh check, the check now running, or an
//                       Admin's grant for a confirmed guest member.
//                       SIGNUP-RETRY: for a sign-up that waits, what its check
//                       came to, in one answer whatever was wrong
//   UpdateMyProfile     PROFILE-ID: an approved member changes their first and
//                       last name; never the number, which no request field
//                       carries (a request with any other field is refused).
//                       NAME-LOCK, switched on only: not while a fresh check
//                       of them is not finished. NAME-FREE: names the check
//                       confirmed are the member's to change, here and in
//                       SubmitSignup's fresh check; a change made here
//                       touches nothing the check said, nor the account,
//                       nor any power. NAME-HISTORY: the names before a change
//                       are kept (0047); the same names again change nothing;
//                       five changes a day at most (name-history.ts)
//   ListSignupRequests  approvers and the Admin: the pending sign-ups with
//                       what they typed (PROFILE-ID: names and number) and the
//                       verifier's outcome and date. VET: a duplicate claim
//                       shows the earlier sign-up the verifier named, by
//                       display name, email, date and what it typed; one rejected or
//                       reopened since is shown as closed, by date alone
//                       (fix 1). OFFICER-VERIFY, switched on only: what the
//                       check said of the first name and the local group, and
//                       whether the sign-up may be approved by hand (the same
//                       answer ApproveSignup holds to, local-group.ts).
//                       SIGNUP-RETRY: and which of the person's tries it is.
//                       NAME-HISTORY: that the earlier claim's name was changed
//                       after the check confirmed another; which one, only for
//                       the Admin and the Membership Officer
//   GetSignupRequest    approvers and the Admin: one sign-up's decision
//                       (pending, approved, rejected, reopened), so the site
//                       says "approved" only when it is; unspecified for a try
//                       its owner replaced, which no officer decided
//   ApproveSignup /     approvers and the Admin, never on their own sign-up.
//   RejectSignup        What the sign-up typed is kept (0028). A rejection removes
//                       the account still waiting on it, in the same
//                       transaction, so GetMyAccount reports it and no second
//                       sign-up is taken (W-SIGNUP fix 1). An approval makes
//                       the account a member from the verifier's date for a
//                       local match, else from today on the approver's word
//                       (VET: an email mismatch, a duplicate claim, an error
//                       or a person the check did not find is never a local
//                       match, so it is approved only that way, and only with
//                       confirmed_warning, which the audit records: fix 1);
//                       an other-group match is never approved as a member
//                       (R33): it is rejected or granted as an affiliate.
//                       OFFICER-VERIFY, switched on only (local-group.ts
//                       handApproval; the orchestrator's rulings B and G): an
//                       invited sign-up is approved by hand only once the
//                       check confirmed its number and last name (a local or
//                       other-group match, or an email mismatch, confirmed)
//                       and reported no first-name mismatch; anything else is
//                       rejected or reopened for a new check. An other-group
//                       match is approved as a guest member (Ross 11-23,
//                       superseding R33's never). A sign-up the check
//                       has not answered waits for its first day, then needs
//                       confirmed_warning (late-check.ts). Nothing about the group is
//                       written: chapter or guest is decided when read.
//                       Both decisions, and GrantAffiliate, hold for the
//                       sign-up as its card showed it (seen, seen-card.ts):
//                       compared under the row's lock, changed since is
//                       ABORTED and nothing is written. Without seen, as
//                       before it, but an unanswered sign-up is never
//                       approved or granted (OFFICER_VERIFY on).
//   MarkLateCheckSeen   approvers and the Admin, never about
//                       themselves: takes an answer that came after an
//                       approval by hand off the list ListSignupRequests
//                       gives. It changes nothing else.
//   ListMembers         approvers and the Admin: accounts with member-level
//                       standing or past it, flagged for the yearly re-check
//                       once verified more than 12 months ago (the 13th month
//                       is grace; after it standing lapses by itself).
//                       MEMBERS-PAGE: by a name to find and a filter (everyone,
//                       due for the re-check, guest members)
//   GetMember           MEMBERS-PAGE: approvers and the Admin, one listed account;
//                       its profile, with its earlier names (NAME-HISTORY), only
//                       for the Admin and the Membership Officer, each such read
//                       audited
//   RemoveMember        approvers and the Admin, never themselves; a sign-up still open for the
//                       account is rejected with it, and keeps what was typed.
//                       PROFILE-ERASE: a member's profile (first name, last name,
//                       number) is erased with the removal from every decided
//                       sign-up of theirs, a reopened one included, by the
//                       database (0036), and audited by each sign-up's id
//   ConfirmMember       approvers and the Admin, never on themselves: the
//                       yearly re-check, confirmed by an officer, dates a
//                       member's (or a lapsed account's) verification today
//   GrantAffiliate      the Admin or the Webmaster: member-level reading for
//                       an invited affiliate, from the verifier's other-group
//                       date when there is one, else from today on the
//                       grantor's attestation (the audit action says which).
//                       Fix round 3, switched on only (Ross 11-23, guests:
//                       "officer tools if admin grants"): also for an
//                       approved guest member, one the check confirmed in
//                       another local group; the account keeps the date it
//                       was last verified. Any other approved member is
//                       refused, as before. A grant gives the standing; an
//                       officer power still needs a check that confirmed
//                       number, last name and first name (the caller gate,
//                       standing-policy.ts), so a grant never opens the
//                       tools of someone the check did not confirm.
//                       Fix round 5, switched on: the Admin only, and a
//                       pending sign-up is granted only as a guest or as
//                       one the check did not confirm; a check that names
//                       the chapter's group makes no affiliate but chapter.
//   RevokeAffiliate     MEMBERS-PAGE, switched on only: the Admin, never for
//                       themselves, ends the officer tools a grant gave a
//                       guest member, who is a guest member again
//   ListRejectedSignups the Admin and the Membership Officer (REOPEN): the
//                       rejections whose closed account is still closed,
//                       newest first, never their own, with what they typed
//   ReopenSignup        the Admin and the Membership Officer, never on their
//                       own: the rejected row stays as it was, marked reopened
//                       by whom and when (0026), and the account the rejection
//                       closed is deleted, so the person can sign up again.
//                       Not rejected, already
//                       reopened, or an account no longer closed (granted
//                       meanwhile): FAILED_PRECONDITION, so a double reopen is
//                       refused, never repeated.
//
//   ListSignupRecords   PROFILE-ERASE, the Admin alone: the decided sign-ups not
//                       erased, newest first, never their own, nor a try its
//                       owner replaced (SIGNUP-RETRY; its person's open or
//                       decided sign-up stands for it, and erases it too).
//                       NAME-HISTORY: an approved member's earlier names with it
//   EraseSignup         the Admin alone, never on their own: erases a person's
//                       sign-up record at their request (0036
//                       signup_request_erase): the display name, the email, the
//                       names and the number of every decided sign-up of theirs.
//                       The date and the decision stay; an approved member's
//                       account is removed with it. A pending sign-up is decided
//                       first.
//   CorrectMembershipNumber  the Admin alone, never on their own: the one way a
//                       stored number changes (0036
//                       signup_request_correct_number). The number is checked as
//                       at sign-up; the reason is one of three fixed choices,
//                       kept in the audit as its code with who and when. A
//                       number already on another live sign-up: ALREADY_EXISTS.
//
// A person has one open sign-up at most: the rows not reopened (0026). Every
// lookup by subject reads only those.
//
// No free-text note anywhere (R24), and a membership audit row carries no
// payload (0009): what happened is in its action and states. The number is
// never logged and never given back in an error.
// ============================================================================
import { createHash } from 'node:crypto';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { recordAudit, traceId } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import type { OfficerVerify } from '../auth/config.js';
import { holdsPower, isSignupReopener, requireAdmin, requireGrantor, requireMembershipApprover, requireSignupReopener, requireUser } from '../auth/roles.js';
import { VERIFICATION_MONTHS } from '../auth/standing.js';
import { confirmsMember, fullyChecked, groupStanding, holdsOfficerPower, standingKind } from '../auth/standing-policy.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { protoDate, todayIn } from '../events/zone.js';
import {
  AccountRoute,
  type MemberAccount,
  HandApproval,
  LateCheckSchema,
  MemberAccountSchema,
  MemberFilter,
  MemberProfileSchema,
  MemberSchema,
  LocalGroupStanding,
  MemberStatus,
  MembershipService,
  NameLock,
  OfficerCheck,
  OfficerTools,
  RejectedSignupSchema,
  CorrectionReason,
  SignupDecision,
  SignupRecordSchema,
  SignupRequestSchema,
} from '../gen/nwfl/mensa/v1/membership_pb.js';
import { approveAccount } from './approve.js';
import { type EarlierRow, OTHER_CLAIMS, VERIFICATIONS, claimOf, earlierClaimOf, earlierColumns, earlierJoin } from './earlier-claim.js';
import { ASKED_ABOUT, AWAITING_CHECK, NAME_CHANGED, openQuestion } from './late-check.js';
import { handApproval, localStanding } from './local-group.js';
import { CAME_BACK, EARLIER_ACCOUNT, EARLIER_ACCOUNT_COLUMNS, type EarlierAccountRow, closeEnded, earlierAccountOf, liftHold, maySignUpAgain } from './sign-up-again.js';
import { earlierNamesOf, requireChangeLeft } from './name-history.js';
import { cleanName, nameProblem } from './names.js';
import { NUMBER_HELD, type OtherClaim, isNumberHeld, isSameNumber, lockClaims, numberError, requireNotOwnNumber, requireNumberFree } from './one-number.js';
import { type Card, requireAsSeen, withSeen } from './seen-card.js';
import { MAX_TRIES, REPLACED, TRY_NUMBER, closeTry, openSignup, replaceable, signupTryOf } from './signup-try.js';

export interface MembershipDeps {
  db: Db;
  now: () => Date;
  /** OFFICER_VERIFY (auth/config.ts): on, with the chapter's own local group; null or absent is off. */
  officerVerify?: OfficerVerify | null;
  /** CHECK_ID_REQUIRED (auth/config.ts): every answer of the membership check names its question; off when absent. */
  checkIdRequired?: boolean;
}

const STATUSES: Record<string, MemberStatus> = {
  pending: MemberStatus.PENDING,
  member: MemberStatus.MEMBER,
  affiliate: MemberStatus.AFFILIATE,
  lapsed: MemberStatus.LAPSED,
  removed: MemberStatus.REMOVED,
};
const ROUTES: Record<string, AccountRoute> = { invite: AccountRoute.INVITE, signup: AccountRoute.SIGNUP, admin_grant: AccountRoute.ADMIN_GRANT };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NUMBER = /^[0-9]{1,12}$/;
/**
 * VET fix 1: typing noise in a number, dropped before the digit rule: any space (a no-break space
 * too) and any dash or minus. Letters and every other character are still refused.
 */
const NUMBER_NOISE = /[\p{Zs}\p{Pd}\u2212]/gu;
/** VET fix 1: the outcomes an approver must confirm before approving, and what to do first. */
const CONFIRM_FIRST: Partial<Record<string, string>> = {
  email_mismatch: 'the membership verification service did not confirm the email: confirm with the member, then approve with confirmed_warning',
  duplicate_claim: 'another sign-up already claimed this number: resolve the earlier claim, then approve with confirmed_warning',
  // SITE-ERROR-CONFIRM: a check that could not be completed, or that did not confirm the person. `unchecked`
  // only while the officer check is on (confirmFirstOf): off, that is every new sign-up, and a box always there goes unread.
  error: 'the membership check could not be completed: confirm the membership another way, then approve with confirmed_warning',
  not_found: 'the membership verification service did not confirm this person: confirm the membership another way, then approve with confirmed_warning',
};
/** A sign-up the check has not answered, once its first day is over. */
const CONFIRM_UNANSWERED = 'the membership check has not answered: approve only someone you know is a member, with confirmed_warning';
/** And in its first day. */
const NOT_ANSWERED_YET = 'the membership check has not answered yet: wait for it';
/** And after it, by a site that does not say what its page showed: the check may have answered since. */
const UNANSWERED_UNSEEN = 'the membership check has not answered: decide on the sign-up as it is listed now, with its seen';
const EMAIL = /^[^@\s]+@[^@\s]+$/;
/** The most characters in a first or a last name (0005, 0028). */
const MAX_NAME = 80;
/** Any control character (a NUL, a line break, an escape code), in a name to find (ListMembers). */
const CONTROL = /\p{Cc}/u;
const MAX_DISPLAY_NAME = 120;
/** The one answer to a sign-up that cannot be taken, whatever the reason (MT-19). */
const ON_FILE = 'a sign-up is already on file for this account';
const RECHECK_MONTHS = 12;
/**
 * REOPEN: the most rejections listed for reopening, newest first, with no paging (NOTE-4). Plenty for
 * this group's size; the site says "Showing the latest 50" when the list is full (apps/web
 * src/lib/signup.ts REJECTED_LISTED_MAX, kept equal), so an older one is never hidden without a word.
 * Raise both, or add paging, if the group ever needs more.
 */
const MAX_REJECTED_LISTED = 50;
/**
 * REOPEN: an account the rejection closed and nothing reopened since: removed, never approved,
 * granted or checked (0026's delete rule). For member_account aliased `a`.
 */
const CLOSED_BY_REJECTION = `a.status = 'removed' AND a.verified_on IS NULL AND a.approved_by_sub IS NULL AND a.affiliate_granted_by_sub IS NULL`;
/** W-SIGNUP D2: an officer invited this person (fc INVITE1's <prefix>invited, renamed by groups.ts). */
const INVITED_GROUP = 'nwfl-invited';
// OFFICER-VERIFY fix round 4 (B2), switched on: what GrantAffiliate leaves to the approvers.
const GRANT_AFTER_APPROVER = 'the membership verification service did not confirm the email: an approver confirms it in the queue first';
const GRANT_NOT_CHAPTER = "the check reported the chapter's own group: approve or confirm the member, not an affiliate grant";
const GRANT_NOT_REPORTED = 'the check reported no local group: an approver approves the sign-up, not an affiliate grant';
/** OFFICER-VERIFY (switched on): why an approver may not approve an invited sign-up by hand (local-group.ts handApproval). */
const INVITE_UNCONFIRMED =
  'an invited sign-up is approved only once the membership check confirmed its number and last name, with no first-name mismatch: reject it, or reopen it for a new check';
/** OFFICER-VERIFY fix round 3: a fresh check keeps the number on file (0028: a number is never changed). */
const NUMBER_KEPT = 'the membership number on your account cannot be changed here';
/** There is nothing to approve for a member whose fresh checks are used up. */
const CHECKS_USED = 'this member used their three membership checks, and none opened their officer tools: reject to let them ask again';
/** NAME-LOCK: why a name is not changed. INVALID_ARGUMENT: a site from before the lock says "not saved" to it, and nothing untrue. */
const NAMES_BEING_CHECKED = 'a membership check of your names is not finished: they cannot be changed until it is';
const DECISIONS: Record<string, SignupDecision> = { pending: SignupDecision.PENDING, approved: SignupDecision.APPROVED, rejected: SignupDecision.REJECTED };
/**
 * PROFILE-ERASE: the most decided sign-ups listed for the Admin, newest first, with no paging. Plenty for
 * this group's size; the site says when the list is full (apps/web src/lib/member-records.ts
 * RECORDS_LISTED_MAX, kept equal).
 */
const MAX_RECORDS_LISTED = 500;
/** PROFILE-ERASE fix 1: a correction's reason, a fixed choice, as 0036 stores it. */
const CORRECTION_REASONS: ReadonlyMap<CorrectionReason, string> = new Map([
  [CorrectionReason.TYPED_WRONG, 'typed_wrong'],
  [CorrectionReason.CARD_DIFFERS, 'card_differs'],
  [CorrectionReason.NEW_NUMBER, 'new_number'],
]);
/** no_data_found, from 0036's functions: the sign-up named does not exist. */
const NO_DATA_FOUND = 'P0002';
/** unique_violation, from 0036's correction: the new number is on another live sign-up. */
const NUMBER_TAKEN = '23505';
/** MEMBERS-PAGE: the accounts ListMembers lists and GetMember reads; any other (waiting, removed) is not found. */
const LISTED = `a.status IN ('member', 'affiliate', 'lapsed')`;
/**
 * MEMBERS-PAGE: an account's id for a page address (Member id): the SHA-256 of a fixed prefix and the subject, in
 * hex. Opaque and stable, never the number nor the subject; the same in SQL (for `a`) and here (memberIdOf).
 */
const ID_PREFIX = 'nwfl-member:';
const MEMBER_ID_SQL = `encode(sha256(convert_to('${ID_PREFIX}' || a.sub, 'UTF8')), 'hex')`;
const MEMBER_ID = /^[0-9a-f]{64}$/;
/**
 * MEMBERS-PAGE: an affiliate by an Admin's grant to a person who signed up (not the admin_grant route, an affiliated
 * officer with no sign-up), and whether the account was approved as a member before it. One granted straight from
 * a waiting sign-up was not: RevokeAffiliate then records the grant as its approval.
 */
const BY_GRANT_SQL = `a.status = 'affiliate' AND a.route <> 'admin_grant' AND a.verified_on IS NOT NULL`;
const WAS_MEMBER_SQL = `a.approved_by_sub IS NOT NULL AND a.approved_at IS NOT NULL`;
const MEMBER_NOT_FOUND = 'member not found';
const GUEST_STANDINGS: ReadonlySet<LocalGroupStanding> = new Set([LocalGroupStanding.GUEST, LocalGroupStanding.GUEST_UNLISTED]);
const FILTERS: ReadonlySet<MemberFilter> = new Set([MemberFilter.UNSPECIFIED, MemberFilter.ALL, MemberFilter.RECHECK_DUE, MemberFilter.GUESTS]);

interface AccountRow {
  status: string;
  route: string;
  verified_on: string | null;
}

/** PROFILE-ID: what a sign-up typed, as the approvers and the owner read it. */
interface TypedRow {
  first_name: string | null;
  last_name: string | null;
  membership_number: string | null;
}

/** As the wire carries it: empty for a value not held (a first name from before 0028). */
const typedFields = (row: TypedRow): { firstName: string; lastName: string; membershipNumber: string } => ({
  firstName: row.first_name ?? '',
  lastName: row.last_name ?? '',
  membershipNumber: row.membership_number ?? '',
});

interface SignupRow {
  id: string;
  sub: string;
  decision: string;
  verification: string;
  verified_on: string | null;
}

/** OFFICER-VERIFY: what an approver needs to decide a sign-up, beyond SignupRow. */
interface DecidableRow extends SignupRow {
  route: string | null;
  /** The check has not answered, and the sign-up's first day is not over. */
  awaiting: boolean;
  first_name_matched: boolean | null;
  local_group: string | null;
  /** Ruling 3: an approved sign-up whose fresh check found an email mismatch, held for an approver. */
  held: boolean;
  /** An approved sign-up whose three fresh checks are used. */
  usedUp: boolean;
  recheck_first_name_matched: boolean | null;
  recheck_local_group: string | null;
}

/** OFFICER-VERIFY fix round 3: an account and its approved sign-up, as officerCheckOf reads them. */
interface CheckedRow {
  status: string;
  /** A member or an affiliate verified within the 13 months (as auth/standing.ts reads it). */
  live: boolean;
  /** Whether the open sign-up is the approved one. */
  profile: boolean;
  membership_number: string | null;
  verification: string | null;
  first_name_matched: boolean | null;
  local_group: string | null;
  rechecking: boolean;
  recheck_outcome: string | null;
  /** The fresh checks asked for since an approver last settled one. */
  rechecks: number;
}

/** How many fresh checks a member asks for before an approver takes over, as a first sign-up's tries. */
const MAX_RECHECKS = MAX_TRIES;
/** Counted from the audit rows, which nothing changes; for signup_request aliased `s`. The row's lock keeps two from counting at once. */
const auditOf = (alias: string): string => `${alias}.subject_kind = 'signup_request' AND ${alias}.subject_id = s.id::text`;
const RECHECKS = `(SELECT count(*)::int FROM audit_event q WHERE ${auditOf('q')} AND q.action = 'recheck_requested'
    AND q.id > coalesce((SELECT max(d.id) FROM audit_event d WHERE ${auditOf('d')} AND d.action IN ('recheck_declined', 'recheck_confirmed_email_mismatch')), 0))`;

/** What a decision rests on beside the card (seen-card.ts), for `s` and its account `a`: every audited change counts, the check's reading of its list does not. */
const RESTS_ON_COLUMNS = `a.status AS account_status, s.conflicting_request_id AS conflicting, s.recheck_requested_at IS NOT NULL AS fresh_asked, s.recheck_outcome AS fresh_outcome,
  (SELECT max(q.id)::text FROM audit_event q WHERE ${auditOf('q')} AND q.action <> 'verification_listed') AS last_change`;
interface RestsOnRow {
  account_status: string | null;
  conflicting: string | null;
  fresh_asked: boolean;
  fresh_outcome: string | null;
  last_change: string | null;
}

/** Ruling 3: a fresh check's email mismatch, held for an approver; for signup_request aliased `s`. */
const HELD_FOR_APPROVER = `s.recheck_outcome = 'email_mismatch' AND s.decision = 'approved' AND s.reopened_at IS NULL`;

/**
 * OFFICER-VERIFY fix round 3 (no dead ends): what opens the officer tools of an approved account whose powers
 * are withheld. One rule for GetMyAccount, which says it, and SubmitSignup, which takes the fresh check.
 */
export function officerCheckOf(row: CheckedRow, chapterGroup: string): OfficerCheck {
  // Past the 13 months, lapsed or removed: an approver's yearly confirmation comes first. No approved sign-up: nothing to check again.
  if (!row.live || !row.profile) return OfficerCheck.UNSPECIFIED;
  if (row.rechecking) return OfficerCheck.RUNNING;
  // Ruling 3: an email mismatch waits for an approver, as on a first sign-up.
  if (row.recheck_outcome === 'email_mismatch') return OfficerCheck.AWAITING_APPROVER;
  const check = { verification: row.verification, firstNameMatched: row.first_name_matched, localGroup: row.local_group };
  // A guest member the check confirmed in full lacks only the Admin's grant.
  if (fullyChecked(check) && standingKind({ live: true, affiliate: row.status === 'affiliate' }, check, chapterGroup) === 'guest') return OfficerCheck.NEEDS_GRANT;
  // A sign-up from before the number was asked of everyone has none to check, and none can be added (0028).
  if (row.membership_number === null) return OfficerCheck.UNSPECIFIED;
  if (row.rechecks >= MAX_RECHECKS) return OfficerCheck.NO_CHECKS_LEFT;
  return row.recheck_outcome !== null ? OfficerCheck.NOT_CONFIRMED : OfficerCheck.CONFIRM_DETAILS;
}

/** Whether an approver has to look at an account: its three fresh checks are used and its officer tools would still not open. */
function checksUsedUp(row: CheckedRow, chapterGroup: string): boolean {
  if (officerCheckOf(row, chapterGroup) !== OfficerCheck.NO_CHECKS_LEFT) return false;
  const check = { verification: row.verification, firstNameMatched: row.first_name_matched, localGroup: row.local_group };
  return !holdsOfficerPower(standingKind({ live: true, affiliate: row.status === 'affiliate' }, check, chapterGroup));
}

/**
 * NAME-LOCK (switched on only): whether the member's names are held as they are. While a fresh check is asked for or
 * held for an approver its answer is about the names as sent, so a change then would be vouched for unseen.
 * NAME-FREE (the owner, 12-22): names the check confirmed are not held; CONFIRMED is never sent.
 */
function nameLockOf(row: Pick<CheckedRow, 'rechecking' | 'recheck_outcome'>, on: boolean): NameLock {
  if (!on) return NameLock.UNSPECIFIED;
  return row.rechecking || row.recheck_outcome === 'email_mismatch' ? NameLock.BEING_CHECKED : NameLock.UNSPECIFIED;
}

/** The columns of CheckedRow, for member_account `a` joined to its open sign-up `s`; $2 is today. */
const CHECKED_COLUMNS = `a.status, a.status IN ('member', 'affiliate') AND a.verified_on IS NOT NULL
    AND a.verified_on >= ($2::date - make_interval(months => ${VERIFICATION_MONTHS})) AS live,
  s.id IS NOT NULL AS profile, s.membership_number, s.verification, s.first_name_matched, s.local_group,
  s.recheck_requested_at IS NOT NULL AS rechecking, s.recheck_outcome, ${RECHECKS} AS rechecks`;

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const precondition = (message: string): ConnectError => new ConnectError(message, Code.FailedPrecondition);

/** An account as the wire carries it; OFFICER-VERIFY (switched on): with what its reported local group makes it. */
function accountMessage(row: AccountRow, localGroupStanding = LocalGroupStanding.UNSPECIFIED): MemberAccount {
  return create(MemberAccountSchema, {
    status: STATUSES[row.status],
    route: ROUTES[row.route],
    ...(row.verified_on !== null ? { verifiedOn: protoDate(row.verified_on) } : {}),
    localGroupStanding,
  });
}

/** Whether a typed name is the one on file, which may be from before the rule for a name. */
const sameName = (onFile: string | null, typed: string): boolean => onFile === typed || (onFile !== null && cleanName(onFile) === typed);

/** A first or last name as typed: trimmed, needed, at most 80 characters, by the one rule for a name (names.ts). Never echoed. */
function nameOf(value: string, which: 'first name' | 'last name'): string {
  const name = value.trim();
  const problem = nameProblem(name);
  if (problem === 'blank') throw invalid(`a ${which} is needed`);
  if ([...name].length > MAX_NAME) throw invalid(`a ${which} is at most ${MAX_NAME} characters`);
  if (problem === 'hidden') throw invalid(`a ${which} has a hidden character`);
  return name;
}

/**
 * A membership number as typed: trimmed, needed, typing noise dropped, then 1 to 12 digits. The one
 * check for a sign-up and for the Admin's correction. Never echoed.
 */
function numberOf(value: string): string {
  const typed = value.trim();
  if (typed === '') throw invalid('a membership number is needed');
  const number = typed.replace(NUMBER_NOISE, '');
  if (!NUMBER.test(number)) throw invalid('a membership number is 1 to 12 digits');
  return number;
}

/** PROFILE-ERASE: why a number is corrected, one of three fixed choices, as its stored code. */
function reasonOf(value: CorrectionReason): string {
  const code = CORRECTION_REASONS.get(value);
  if (code === undefined) throw invalid('choose one of the three reasons');
  return code;
}

/**
 * A refusal from one of 0036's functions as a status: a missing sign-up is NOT_FOUND, a number on another
 * sign-up ALREADY_EXISTS in fixed words (never the number, never whose), the rest as dbError says.
 */
function recordError(error: unknown): unknown {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === NO_DATA_FOUND) return new ConnectError('sign-up not found', Code.NotFound);
  if (code === NUMBER_TAKEN || isNumberHeld(error)) return new ConnectError('that number is already on another sign-up', Code.AlreadyExists);
  return dbError(error);
}

function requestId(id: string): string {
  if (!UUID.test(id)) throw invalid('request_id is not an id');
  return id;
}

function subjectOf(subject: string): string {
  if (subject.length < 1 || subject.length > 255) throw invalid('subject must be 1 to 255 characters');
  if (CONTROL.test(subject)) throw invalid('subject has a hidden character');
  return subject;
}

/**
 * The account a grant may open, for good: only an id in the form a site token's subject has (auth/jwt.ts), so
 * an email or a name typed by mistake is never kept. Never echoed.
 */
function accountIdOf(subject: string): string {
  if (!UUID.test(subject)) throw invalid('subject is not an account id');
  return subject;
}

/** MEMBERS-PAGE: the page id of an account (MEMBER_ID_SQL, the same hash). */
export function memberIdOf(sub: string): string {
  return createHash('sha256').update(`${ID_PREFIX}${sub}`, 'utf8').digest('hex');
}

/** MEMBERS-PAGE: an id as GetMember and RevokeAffiliate take it; anything else is refused, never echoed. */
function memberId(id: string): string {
  if (!MEMBER_ID.test(id)) throw invalid('id is not a member id');
  return id;
}

/** MEMBERS-PAGE: a name as ListMembers compares it: composed (NFC) and in lower case. */
const folded = (value: string): string => value.normalize('NFC').toLocaleLowerCase('en-US');

/** MEMBERS-PAGE: a name to find, as typed: composed, trimmed, at most 80 characters, no control character. Never echoed. */
function queryOf(value: string): string {
  const query = value.normalize('NFC').trim();
  if ([...query].length > MAX_NAME) throw invalid(`a name to find is at most ${MAX_NAME} characters`);
  if (CONTROL.test(query)) throw invalid('a name to find has a hidden character');
  return folded(query);
}

/** MEMBERS-PAGE: an account as ListMembers and GetMember read it, with its open sign-up `s`. */
interface MemberRow extends AccountRow, TypedRow {
  sub: string;
  id: string;
  display_name: string | null;
  email: string | null;
  recheck_due: boolean;
  by_grant: boolean;
  was_member: boolean;
  /** The open sign-up is the approved one: its check says the local group. */
  approved: boolean;
  verification: string | null;
  local_group: string | null;
  first_name_matched: boolean | null;
}

/** MEMBERS-PAGE: the columns of MemberRow; $1 is today. The number only where $2 says (GetMember's profile reader). */
const MEMBER_COLUMNS = `a.sub, ${MEMBER_ID_SQL} AS id, s.display_name, s.email, a.status, a.route, a.verified_on::text AS verified_on,
  coalesce(a.verified_on < $1::date - make_interval(months => ${RECHECK_MONTHS}), true) AS recheck_due,
  (${BY_GRANT_SQL}) AS by_grant, (${WAS_MEMBER_SQL}) AS was_member, coalesce(s.decision = 'approved', false) AS approved,
  s.verification, s.local_group, s.first_name_matched,
  s.first_name, s.last_name, CASE WHEN $2::boolean THEN s.membership_number END AS membership_number`;
const MEMBER_FROM = `member_account a LEFT JOIN signup_request s ON s.sub = a.sub AND s.reopened_at IS NULL`;

/**
 * MEMBERS-PAGE: whether a name to find starts the display name or any of its later words (so a full name, or its
 * end, finds the person); with `typed` (the Admin and the Membership Officer, who read the profile), also the typed
 * first name, last name or both. Anyone else is matched on the shown name only.
 */
function namedBy(row: MemberRow, query: string, typed: boolean): boolean {
  if (query === '') return true;
  const shown = (row.display_name ?? '').trim().split(/\s+/u);
  const names = [...shown.map((_, i) => shown.slice(i).join(' ')), ...(typed ? [row.first_name ?? '', row.last_name ?? '', `${row.first_name ?? ''} ${row.last_name ?? ''}`] : [])];
  return names.some((name) => name !== '' && folded(name).startsWith(query));
}

export function membershipRoutes(deps: MembershipDeps): (router: ConnectRouter) => void {
  const { db } = deps;
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);
  const today = (): string => todayIn(deps.now());
  // OFFICER-VERIFY: null is switched off, and then nothing of the unit applies (fix round 1).
  const officerVerify = deps.officerVerify ?? null;
  const chapterGroup = officerVerify?.chapterGroup ?? null;

  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(db, fn);
    } catch (error) {
      throw dbError(numberError(error));
    }
  };

  /** Beside the card itself, what its decision rests on (seen-card.ts), for signup_request `s` and its account `a`. */
  const restsOn = (row: RestsOnRow, earlier: string | null = null) => [row.account_status, row.conflicting, earlier, row.fresh_asked, row.fresh_outcome, row.last_change];

  /**
   * The approvers' queue as they see it, each card with its `seen` (seen-card.ts); with `only`, that sign-up's card
   * alone, by the same words, for the decision on it. `historyReader`: the caller reads earlier names (earlier-claim.ts).
   */
  const openCards = async (q: Pick<Db, 'query'>, historyReader: boolean, only: string | null = null): Promise<Card[]> => {
    const { rows } = await q.query<
      TypedRow & EarlierRow & {
        id: string;
        display_name: string;
        email: string;
        verification: string;
        verified_on: string | null;
        created_at: Date;
        route: string;
        awaiting: boolean;
        first_name_matched: boolean | null;
        local_group: string | null;
        try_number: number;
        earlier_decision: string | null;
        number_taken: boolean;
      } & RestsOnRow &
        EarlierAccountRow
    >(
      `SELECT ${RESTS_ON_COLUMNS}, c.decision AS earlier_decision, ${NUMBER_HELD} AS number_taken, s.id, s.display_name, s.email, s.verification, s.verified_on::text AS verified_on, s.created_at, coalesce(a.route, 'signup') AS route,
         s.first_name, s.last_name, s.membership_number, s.first_name_matched, s.local_group, ${TRY_NUMBER} AS try_number, ${AWAITING_CHECK} AS awaiting,
         ${earlierColumns('$1')}, ${EARLIER_ACCOUNT_COLUMNS}
       FROM signup_request s LEFT JOIN member_account a ON a.sub = s.sub
         ${earlierJoin('s.conflicting_request_id')}
         ${EARLIER_ACCOUNT}
       WHERE s.decision = 'pending' AND ($2::uuid IS NULL OR s.id = $2) ORDER BY s.created_at, s.id`,
      [historyReader, only],
    );
    // Ruling 3, switched on only: the fresh checks an approver has to settle, after the sign-ups: those
    // held (an email mismatch), and those of a member who has used all three.
    const { rows: fresh } =
      officerVerify === null
        ? { rows: [] }
        : await q.query<CheckedRow & RestsOnRow & TypedRow & { id: string; display_name: string; email: string; created_at: Date; route: string; recheck_first_name_matched: boolean | null; recheck_local_group: string | null }>(
            `SELECT ${CHECKED_COLUMNS}, ${RESTS_ON_COLUMNS}, s.id, s.display_name, s.email, s.created_at, coalesce(a.route, 'signup') AS route, s.first_name, s.last_name, s.recheck_first_name_matched, s.recheck_local_group
             FROM signup_request s JOIN member_account a ON a.sub = s.sub AND a.status IN ('member', 'affiliate')
             WHERE s.decision = 'approved' AND s.reopened_at IS NULL AND (${HELD_FOR_APPROVER} OR (${RECHECKS} >= $1 AND $2::date IS NOT NULL))
               AND ($3::uuid IS NULL OR s.id = $3) ORDER BY s.created_at, s.id`,
            [MAX_RECHECKS, today(), only],
          );
    const settle = fresh.flatMap((row) => {
      const usedUp = checksUsedUp(row, (officerVerify as OfficerVerify).chapterGroup);
      if (!usedUp && row.recheck_outcome !== 'email_mismatch') return [];
      // Used up: what the last check said, or, when it replaced the earlier answers, what they say now.
      const said = usedUp
        ? row.recheck_outcome === null
          ? { verification: row.verification as string, first: row.first_name_matched, group: row.local_group }
          : { verification: row.recheck_outcome, first: null, group: null }
        : { verification: 'email_mismatch', first: row.recheck_first_name_matched, group: row.recheck_local_group };
      return [{ ...row, ...said, usedUp }];
    });
    // The other claims on the same number, which the approver settles with this one (one-number.ts).
    const { rows: others } = await q.query<EarlierRow & { of: string; earlier_at: Date }>(
      `SELECT s.id AS of, ${earlierColumns('$1')} FROM signup_request s ${OTHER_CLAIMS}
       WHERE s.decision = 'pending' AND ($2::uuid IS NULL OR s.id = $2) ORDER BY c.created_at, c.id`,
      [historyReader, only],
    );
    const waiting = rows.map((row) => {
      const card = create(SignupRequestSchema, {
        requestId: row.id,
        displayName: row.display_name,
        email: row.email,
        verification: VERIFICATIONS[row.verification],
        ...(row.verified_on !== null ? { verifiedOn: protoDate(row.verified_on) } : {}),
        createdAt: timestampFromDate(row.created_at),
        route: ROUTES[row.route],
        ...typedFields(row),
        // SIGNUP-RETRY: "try 2 of 3".
        tryNumber: row.try_number,
        triesAllowed: MAX_TRIES,
        // OFFICER-VERIFY, switched on only: what the check said, and what an approver may do by hand.
        ...(officerVerify !== null
          ? {
              ...(row.first_name_matched !== null ? { firstNameMatched: row.first_name_matched } : {}),
              localGroup: row.local_group ?? '',
              localGroupStanding: localStanding(row.local_group, row.verification, chapterGroup),
              handApproval: handApproval(decidedBy(row), officerVerify),
              awaitingCheck: row.awaiting,
            }
          : {}),
        ...earlierClaimOf(row),
        otherClaims: others.filter((other) => other.of === row.id).map((other) => claimOf(other, other.earlier_at)),
        numberTaken: row.number_taken,
        ...earlierAccountOf(row),
      });
      return withSeen(card, restsOn(row, row.earlier_decision));
    });
    const settling = settle.map((row) => {
      const card = create(SignupRequestSchema, {
        requestId: row.id,
        displayName: row.display_name,
        email: row.email,
        verification: VERIFICATIONS[row.verification],
        createdAt: timestampFromDate(row.created_at),
        route: ROUTES[row.route],
        ...typedFields(row),
        ...(row.first !== null ? { firstNameMatched: row.first } : {}),
        localGroup: row.group ?? '',
        localGroupStanding: localStanding(row.group, row.verification, chapterGroup),
        handApproval: row.usedUp ? HandApproval.NEEDS_CHECK : HandApproval.OPEN,
        freshCheck: true,
      });
      return withSeen(card, restsOn(row));
    });
    return [...waiting, ...settling];
  };

  /**
   * Holds a decision to the card it was made on, the sign-up's row locked by the caller: ABORTED when anything on it
   * has changed since. A site from before `seen` sends none.
   */
  const requireSeen = async (client: TxClient, caller: Caller, id: string, seen: string): Promise<void> => {
    if (seen !== '') requireAsSeen((await openCards(client, isSignupReopener(caller), id))[0], seen);
  };

  /** The pending sign-up an approver may decide, locked. */
  const decidable = async (client: TxClient, caller: Caller, id: string): Promise<DecidableRow> => {
    const row = (
      await client.query<Omit<DecidableRow, 'usedUp'> & CheckedRow>(
        `SELECT ${CHECKED_COLUMNS}, s.id, s.sub, s.decision, s.verification, s.verified_on::text AS verified_on, a.route, s.first_name_matched, s.local_group,
           $3::boolean AND ${AWAITING_CHECK} AS awaiting, $3::boolean AND coalesce(${HELD_FOR_APPROVER}, false) AS held, s.recheck_first_name_matched, s.recheck_local_group
         FROM signup_request s LEFT JOIN member_account a ON a.sub = s.sub WHERE s.id = $1 FOR NO KEY UPDATE OF s`,
        [id, today(), officerVerify !== null],
      )
    ).rows[0];
    if (row === undefined) throw new ConnectError('sign-up not found', Code.NotFound);
    if (row.sub === caller.subject) throw new ConnectError('no one decides their own sign-up', Code.PermissionDenied);
    // Ruling 3 (switched on only): an approved sign-up's fresh check, held for an approver, is theirs to settle too;
    // so is one whose fresh checks are used up.
    const usedUp = officerVerify !== null && row.decision === 'approved' && checksUsedUp(row, officerVerify.chapterGroup);
    if (row.decision !== 'pending' && !row.held && !usedUp) throw precondition('this sign-up is already decided');
    return { ...row, usedUp };
  };

  /**
   * Ruling 3: an approver settles the email mismatch a fresh check found. Confirmed, it becomes the sign-up's
   * check (dated today, on the approver's word); declined, the earlier answers stand and the member may ask
   * again. Declining is also how an approver gives three more checks to a member who used theirs. Neither touches the decision or the account.
   */
  const settleHeld = async (client: TxClient, caller: Caller, row: DecidableRow, confirm: boolean): Promise<void> => {
    await client.query(
      confirm
        ? `UPDATE signup_request SET verification = 'email_mismatch', verified_on = $2, conflicting_request_id = NULL,
             first_name_matched = recheck_first_name_matched, local_group = recheck_local_group,
             recheck_outcome = NULL, recheck_first_name_matched = NULL, recheck_local_group = NULL
           WHERE id = $1`
        : `UPDATE signup_request SET recheck_outcome = 'declined', recheck_first_name_matched = NULL, recheck_local_group = NULL WHERE id = $1 AND $2::date IS NOT NULL`,
      [row.id, today()],
    );
    await recordAudit(client, caller, { action: confirm ? 'recheck_confirmed_email_mismatch' : 'recheck_declined', subjectKind: 'signup_request', subjectId: row.id });
  };

  /** OFFICER-VERIFY: a sign-up row as local-group.ts handApproval reads it. */
  const decidedBy = (row: { route: string | null; verification: string; first_name_matched: boolean | null; local_group: string | null }) => ({
    route: row.route,
    verification: row.verification,
    firstNameMatched: row.first_name_matched,
    localGroup: row.local_group,
  });

  /**
   * MEMBERS-PAGE: whether RevokeAffiliate ends this account's officer tools (Member granted). Switched on only: an
   * affiliate by an Admin's grant whose approved sign-up the check placed in another group, and who was approved as a
   * member first or, granted straight from waiting, is one an approver could approve by hand as a guest (handApproval):
   * so ending the tools never makes a member of anyone the approvers' rule would hold back.
   */
  const revocable = (row: MemberRow): boolean => {
    if (officerVerify === null || !row.by_grant || !row.approved || row.verification === null) return false;
    if (groupStanding({ verification: row.verification, localGroup: row.local_group }, officerVerify.chapterGroup) !== 'guest') return false;
    return row.was_member || handApproval(decidedBy({ route: row.route, verification: row.verification, first_name_matched: row.first_name_matched, local_group: row.local_group }), officerVerify) === HandApproval.AS_GUEST;
  };

  /** MEMBERS-PAGE: an account as the members page reads it; switched on, with what its reported local group makes it. */
  const memberOf = (row: MemberRow) =>
    create(MemberSchema, {
      subject: row.sub,
      id: row.id,
      displayName: row.display_name ?? '',
      email: row.email ?? '',
      status: STATUSES[row.status],
      route: ROUTES[row.route],
      ...(row.verified_on !== null ? { verifiedOn: protoDate(row.verified_on) } : {}),
      recheckDue: row.recheck_due,
      localGroupStanding: row.approved ? localStanding(row.local_group, row.verification ?? '', chapterGroup) : LocalGroupStanding.UNSPECIFIED,
      granted: revocable(row),
    });

  /** What an approver confirms before approving a sign-up with this outcome, if anything. */
  const confirmFirstOf = (verification: string): string | undefined =>
    verification === 'unchecked' ? (officerVerify === null ? undefined : CONFIRM_UNANSWERED) : CONFIRM_FIRST[verification];

  /** Decides a sign-up. What it typed is kept (0028). */
  const decide = (client: TxClient, id: string, decision: 'approved' | 'rejected', by: string): Promise<unknown> =>
    client.query(`UPDATE signup_request SET decision = $2, decided_at = now(), decided_by_sub = $3 WHERE id = $1`, [id, decision, by]);

  /** Rejects a waiting sign-up; `sameNumber`: because another on its number is approved in this step. */
  const rejectWaiting = async (client: TxClient, caller: Caller, row: Pick<OtherClaim, 'id' | 'sub'>, sameNumber = false): Promise<void> => {
    await decide(client, row.id, 'rejected', caller.subject as string);
    await recordAudit(client, caller, { action: 'reject', subjectKind: 'signup_request', subjectId: row.id, fromState: 'pending', toState: 'rejected' });
    if (sameNumber) await recordAudit(client, caller, { action: 'reject_same_number', subjectKind: 'signup_request', subjectId: row.id });
    // W-SIGNUP fix 1: the account waiting on it is removed with it, so GetMyAccount tells the person; an
    // account no longer waiting (approved or granted meanwhile) is left as it is.
    const { rowCount } = await client.query(`UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = $1 AND status = 'pending'`, [row.sub]);
    if (rowCount === 1) await recordAudit(client, caller, { action: 'reject', subjectKind: 'member_account', subjectId: row.sub, fromState: 'pending', toState: 'removed' });
  };

  return (router) => {
    router.service(MembershipService, {
      submitSignup: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireUser(caller);
        const sub = caller.subject as string;
        // OFFICER-VERIFY fix round 3, switched on: an approved account whose officer tools wait is checked afresh.
        // SIGNUP-RETRY: never by an old retry form, which names a sign-up to replace: it gets the one answer below.
        // Nor of tools the Admin holds: a check could not open them.
        if (officerVerify !== null && request.retryOf === '' && (caller.withheld?.length ?? 0) > 0 && caller.held !== true) {
          const again = await tx(async (client) => {
            const row = (
              await client.query<CheckedRow & TypedRow & { id: string }>(
                `SELECT s.id, s.first_name, s.last_name, ${CHECKED_COLUMNS} FROM member_account a
                 JOIN signup_request s ON s.sub = a.sub AND s.reopened_at IS NULL AND s.decision = 'approved'
                 WHERE a.sub = $1 FOR UPDATE OF s`,
                [sub, today()],
              )
            ).rows[0];
            if (row === undefined) return undefined;
            const check = officerCheckOf(row, officerVerify.chapterGroup);
            // Running already, the Admin's to open, or nothing to check: the one answer below.
            if (check !== OfficerCheck.CONFIRM_DETAILS && check !== OfficerCheck.NOT_CONFIRMED) return undefined;
            // The number is not theirs to change here: left out, or the one on file as they would type it.
            const number = request.membershipNumber.trim().replace(NUMBER_NOISE, '');
            if (number !== '' && (row.membership_number === null || !isSameNumber(number, row.membership_number))) throw invalid(NUMBER_KEPT);
            const lastName = nameOf(request.lastName, 'last name');
            const firstName = nameOf(request.firstName, 'first name');
            // Without ids, only the names of the open question may be asked about. A name from before nameProblem's rule may
            // be typed without what that rule refuses.
            const open = deps.checkIdRequired === true ? undefined : await openQuestion(client, row.id);
            if (open !== undefined && ((open.first !== null && !sameName(open.first, firstName)) || !sameName(open.last, lastName))) throw precondition(NAMES_BEING_CHECKED);
            // NAME-HISTORY: other names are a change, and count as one.
            if (firstName !== row.first_name || lastName !== row.last_name) await requireChangeLeft(client, sub);
            await client.query(`UPDATE signup_request SET first_name = $2, last_name = $3, recheck_requested_at = now(), recheck_outcome = NULL WHERE id = $1`, [
              row.id,
              firstName,
              lastName,
            ]);
            await recordAudit(client, caller, { action: 'recheck_requested', subjectKind: 'signup_request', subjectId: row.id });
            return row.id;
          });
          if (again !== undefined) return { requestId: again };
        }
        const retryOf = request.retryOf;
        const onFile = (): ConnectError => new ConnectError(ON_FILE, Code.AlreadyExists);
        // First, so an account already on file gets the one answer whatever else is wrong.
        let again = false;
        if (retryOf === '') {
          const { rows } = await db.query(
            `SELECT 1 FROM signup_request WHERE sub = $1 AND reopened_at IS NULL UNION ALL SELECT 1 FROM member_account WHERE sub = $1 AND status <> 'pending'`,
            [sub],
          );
          again = rows.length > 0 && (await maySignUpAgain(db, sub));
          if (rows.length > 0 && !again) throw onFile();
        } else if (!replaceable(await openSignup(db, sub), retryOf, chapterGroup)) {
          // SIGNUP-RETRY: the same one answer, whoever's sign-up it names.
          throw onFile();
        }
        // Cleaned, not refused: its owner cannot retype it here. With nothing to see it is no name.
        const name = [...cleanName(caller.name ?? '')].slice(0, MAX_DISPLAY_NAME).join('');
        const email = (caller.email ?? '').trim();
        if (name === '' || email === '') throw precondition('add your name and email to your account first');
        if (email.length > 254 || !EMAIL.test(email)) throw precondition('the email on your account is not an address');
        // W-SIGNUP D1: the number and the last name, for every sign-up. Neither is ever echoed.
        const number = numberOf(request.membershipNumber);
        const lastName = nameOf(request.lastName, 'last name');
        // D2: an officer's invitation (the <prefix>invited group, by its internal name) is the account's route;
        // OFFICER-VERIFY, switched on: so is any officer power, held or withheld, so an officer's check can approve them.
        const route = caller.groups.includes(INVITED_GROUP) || (officerVerify !== null && holdsPower(caller)) ? 'invite' : 'signup';
        // PROFILE-ID: optional, so a sign-up from a site that does not ask for it yet is still taken;
        // OFFICER-VERIFY, switched on: needed on the invite route, where the check confirms it.
        const needsFirstName = officerVerify !== null && route === 'invite';
        const firstName = !needsFirstName && request.firstName.trim() === '' ? null : nameOf(request.firstName, 'first name');
        return tx(async (client) => {
          let tryNumber = 1;
          // Looked at again under the locks: another call of theirs may have come first.
          if (again && !(await closeEnded(client, caller, sub, route))) throw onFile();
          if (retryOf !== '') {
            // Decided again under the row's lock: a retry, a report or an approver that came first has changed it.
            const open = await openSignup(client, sub, true);
            if (!replaceable(open, retryOf, chapterGroup) || !(await closeTry(client, sub, open.id))) throw onFile();
            tryNumber = open.try_number + 1;
          }
          // A sign-up racing this one waits here for it, then gets the same one answer.
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (sub) WHERE reopened_at IS NULL DO NOTHING RETURNING id`,
            [sub, name, email, firstName, lastName, number],
          );
          const id = rows[0]?.id;
          if (id === undefined) throw onFile();
          await client.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', $2) ON CONFLICT (sub) DO NOTHING`, [sub, route]);
          await recordAudit(client, caller, {
            ...(tryNumber === 1 ? { action: 'signup' } : { action: 'signup_retry', toState: `try_${tryNumber}` }),
            subjectKind: 'signup_request',
            subjectId: id,
          });
          return { requestId: id };
        });
      },

      getMyAccount: async (_request, ctx) => {
        const caller = callerIn(ctx);
        requireUser(caller);
        // PROFILE-ID: an approved member's profile is their approved sign-up, read by them alone.
        // OFFICER-VERIFY: the caller's officer tools, from the gate's answer (auth/caller.ts); switched off, a
        // power is never withheld, so they are open for every holder, and the web routes as before.
        const officerTools =
          (caller.withheld?.length ?? 0) > 0 ? OfficerTools.AWAITING_CHECK : holdsPower(caller) ? OfficerTools.OPEN : OfficerTools.UNSPECIFIED;
        const { rows } = await db.query<AccountRow & TypedRow & CheckedRow>(
          `SELECT a.route, a.verified_on::text AS verified_on, s.first_name, s.last_name, ${CHECKED_COLUMNS}
           FROM member_account a LEFT JOIN signup_request s
             ON s.sub = a.sub AND s.reopened_at IS NULL AND s.decision = 'approved' AND a.status IN ('member', 'affiliate', 'lapsed')
           WHERE a.sub = $1`,
          [caller.subject, today()],
        );
        const row = rows[0];
        if (row === undefined) return { officerTools };
        // OFFICER-VERIFY, switched on only: the reported local group, and what it makes them, decided now.
        const local = officerVerify !== null && row.profile;
        // Fix round 3: for an approved account whose tools wait (never while switched off), what opens them, and
        // How many more times a fresh check may be asked for.
        const told = row.status === 'member' || row.status === 'affiliate' || row.status === 'pending';
        const officerCheck =
          caller.held === true
            ? told ? OfficerCheck.HELD : OfficerCheck.UNSPECIFIED
            : officerVerify !== null && officerTools === OfficerTools.AWAITING_CHECK ? officerCheckOf(row, officerVerify.chapterGroup) : OfficerCheck.UNSPECIFIED;
        const mayAsk = officerCheck === OfficerCheck.CONFIRM_DETAILS || officerCheck === OfficerCheck.NOT_CONFIRMED;
        // SIGNUP-RETRY: for a sign-up that waits, what its check came to.
        const signupTry = row.status === 'pending' ? signupTryOf(await openSignup(db, caller.subject as string), chapterGroup) : undefined;
        return {
          ...(signupTry !== undefined ? { signupTry } : {}),
          account: accountMessage(row, local ? localStanding(row.local_group, row.verification ?? '', chapterGroup) : undefined),
          ...(row.profile ? { profile: create(MemberProfileSchema, { ...typedFields(row), localGroup: local ? (row.local_group ?? '') : '', nameLock: nameLockOf(row, officerVerify !== null) }) } : {}),
          officerTools,
          officerCheck,
          checksLeft: mayAsk ? MAX_RECHECKS - row.rechecks : 0,
          maySignUpAgain: row.status === 'removed' && (await maySignUpAgain(db, caller.subject as string)),
        };
      },

      updateMyProfile: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireUser(caller);
        // The number has no field here: a request that carries one, under any field number, changes nothing.
        if ((request.$unknown?.length ?? 0) > 0) throw invalid('only the first and last name can be changed');
        const firstName = nameOf(request.firstName, 'first name');
        const lastName = nameOf(request.lastName, 'last name');
        return tx(async (client) => {
          // Locked, so a check's answer that lands first is the one read here.
          const { rows } = await client.query<CheckedRow & TypedRow & { id: string }>(
            `SELECT s.id, s.first_name, s.last_name, s.verification, s.first_name_matched, s.recheck_requested_at IS NOT NULL AS rechecking, s.recheck_outcome
             FROM signup_request s JOIN member_account a ON a.sub = s.sub
             WHERE s.sub = $1 AND s.reopened_at IS NULL AND s.decision = 'approved' AND a.status IN ('member', 'affiliate', 'lapsed') FOR UPDATE OF s`,
            [caller.subject],
          );
          const row = rows[0];
          if (row === undefined) throw precondition('only an approved member has a profile to change');
          const { id } = row;
          const lock = nameLockOf(row, officerVerify !== null);
          if (lock !== NameLock.UNSPECIFIED) throw invalid(NAMES_BEING_CHECKED);
          // NAME-HISTORY: the same names again are no change; a change is kept by the database (0047), in this transaction.
          if (firstName === row.first_name && lastName === row.last_name) return {};
          await requireChangeLeft(client, caller.subject as string);
          await client.query(`UPDATE signup_request SET first_name = $2, last_name = $3 WHERE id = $1`, [id, firstName, lastName]);
          await recordAudit(client, caller, { action: 'profile_update', subjectKind: 'signup_request', subjectId: id });
          return {};
        });
      },

      listSignupRequests: async (_request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        // NAME-HISTORY: an earlier name is for the Admin and the Membership Officer alone; another approver is told only that there is one.
        const historyReader = isSignupReopener(caller);
        // Switched on only: the check's answers that came after an approval by hand, until an approver has seen them.
        const { rows: late } =
          officerVerify === null
            ? { rows: [] }
            : await db.query<TypedRow & EarlierRow & { id: string; display_name: string; email: string; approved_at: Date; outcome: string; reported_on: string; first_name_matched: boolean | null; local_group: string | null; name_changed: boolean }>(
                `SELECT s.id, s.display_name, s.email, s.first_name, s.last_name, s.membership_number, s.decided_at AS approved_at,
                   l.outcome, l.reported_on::text AS reported_on, l.first_name_matched, l.local_group, ${NAME_CHANGED} AS name_changed, ${earlierColumns('$1')}
                 FROM signup_late_check l JOIN signup_request s ON s.id = l.request_id
                   ${ASKED_ABOUT}
                   ${earlierJoin('l.conflicting_request_id')}
                 WHERE l.seen_at IS NULL ORDER BY l.reported_at, s.id`,
                [historyReader],
              );
        return {
          lateChecks: late.map((row) =>
            create(LateCheckSchema, {
              requestId: row.id,
              displayName: row.display_name,
              email: row.email,
              ...typedFields(row),
              approvedAt: timestampFromDate(row.approved_at),
              verification: VERIFICATIONS[row.outcome],
              reportedOn: protoDate(row.reported_on),
              nameChanged: row.name_changed,
              // The first-name answer is about the name before a change.
              ...(row.first_name_matched !== null && !row.name_changed ? { firstNameMatched: row.first_name_matched } : {}),
              localGroup: row.local_group ?? '',
              localGroupStanding: localStanding(row.local_group, row.outcome, chapterGroup),
              ...earlierClaimOf(row),
            }),
          ),
          requests: await openCards(db, historyReader),
        };
      },

      approveSignup: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const id = requestId(request.requestId);
        return tx(async (client) => {
          const others = await lockClaims(client, { id });
          const row = await decidable(client, caller, id);
          requireNotOwnNumber(others, caller.subject);
          await requireSeen(client, caller, id, request.seen);
          if (row.usedUp) throw precondition(CHECKS_USED);
          if (row.held) {
            if (!request.confirmedWarning) throw precondition(CONFIRM_FIRST['email_mismatch'] as string);
            await settleHeld(client, caller, row, true);
            const { rows } = await client.query<AccountRow>(`SELECT status, route, verified_on::text AS verified_on FROM member_account WHERE sub = $1`, [row.sub]);
            return { account: accountMessage(rows[0] as AccountRow, localStanding(row.recheck_local_group, 'email_mismatch', chapterGroup)) };
          }
          if (officerVerify === null) {
            // As before (R33): an other-group member is never approved as a member.
            if (row.verification === 'verified_other_group') throw precondition('an other-group member is rejected or granted affiliate standing, not approved');
          } else if (handApproval(decidedBy(row), officerVerify) === HandApproval.NEEDS_CHECK) {
            // OFFICER-VERIFY, switched on: an invited sign-up (an officer's among them) must have passed the check.
            throw precondition(INVITE_UNCONFIRMED);
          }
          if (row.awaiting) throw precondition(NOT_ANSWERED_YET);
          if (officerVerify !== null && row.verification === 'unchecked' && request.seen === '') throw precondition(UNANSWERED_UNSEEN);
          const confirmFirst = confirmFirstOf(row.verification);
          // Rejecting the others settles a duplicate claim; only on a card that showed them.
          const rejectOthers = request.rejectOtherClaims && request.seen !== '' && others.length > 0;
          requireNumberFree(others, rejectOthers);
          if (confirmFirst !== undefined && !request.confirmedWarning && !(rejectOthers && row.verification === 'duplicate_claim')) throw precondition(confirmFirst);
          for (const other of others) await rejectWaiting(client, caller, other, true);
          await decide(client, id, 'approved', caller.subject as string);
          // A local match (OFFICER-VERIFY: or an other-group one, approved as a guest) is dated by the check;
          // anything else from today, on the approver's word.
          const local = (row.verification === 'verified_local' || row.verification === 'verified_other_group') && row.verified_on !== null;
          const account = await approveAccount(client, { sub: row.sub, by: caller.subject as string, verifiedOn: local ? (row.verified_on as string) : today() });
          if (account === undefined) throw precondition('this account is not waiting for approval');
          await recordAudit(client, caller, { action: 'approve', subjectKind: 'signup_request', subjectId: id, fromState: 'pending', toState: 'approved' });
          await recordAudit(client, caller, {
            action: local ? 'approve_verified' : 'approve_attested',
            subjectKind: 'member_account',
            subjectId: row.sub,
            toState: 'member',
          });
          // Fix 1: approved despite the warning, on the approver's confirmation (no note or payload on a
          // membership record, 0004/0009: the action says it).
          if (confirmFirst !== undefined) await recordAudit(client, caller, { action: `approve_confirmed_${row.verification}`, subjectKind: 'signup_request', subjectId: id });
          return { account: accountMessage(account, localStanding(row.local_group, row.verification, chapterGroup)) };
        });
      },

      getSignupRequest: async (request, ctx) => {
        requireMembershipApprover(callerIn(ctx));
        const id = requestId(request.requestId);
        const { rows } = await db.query<{ decision: string; reopened: boolean; replaced: boolean }>(
          `SELECT s.decision, s.reopened_at IS NOT NULL AS reopened, ${REPLACED} AS replaced FROM signup_request s WHERE s.id = $1`,
          [id],
        );
        const row = rows[0];
        if (row === undefined) throw new ConnectError('sign-up not found', Code.NotFound);
        // SIGNUP-RETRY: no officer decided a try its owner replaced.
        if (row.replaced) return { decision: SignupDecision.UNSPECIFIED };
        return { decision: row.reopened ? SignupDecision.REOPENED : DECISIONS[row.decision] };
      },

      rejectSignup: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const id = requestId(request.requestId);
        return tx(async (client) => {
          const others = await lockClaims(client, { id });
          const row = await decidable(client, caller, id);
          requireNotOwnNumber(others, caller.subject);
          await requireSeen(client, caller, id, request.seen);
          if (row.held || row.usedUp) {
            await settleHeld(client, caller, row, false);
            return {};
          }
          await rejectWaiting(client, caller, row);
          return {};
        });
      },

      markLateCheckSeen: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const id = requestId(request.requestId);
        return tx(async (client) => {
          const row = (await client.query<{ sub: string }>(`SELECT s.sub FROM signup_late_check l JOIN signup_request s ON s.id = l.request_id WHERE l.request_id = $1 AND l.seen_at IS NULL FOR UPDATE OF l`, [id])).rows[0];
          if (row === undefined) throw new ConnectError('no answer waiting to be seen', Code.NotFound);
          if (row.sub === caller.subject) throw new ConnectError('no one clears the answer about themselves', Code.PermissionDenied);
          await client.query(`UPDATE signup_late_check SET seen_at = now(), seen_by_sub = $2 WHERE request_id = $1`, [id, caller.subject]);
          await recordAudit(client, caller, { action: 'late_check_seen', subjectKind: 'signup_request', subjectId: id });
          return {};
        });
      },

      listMembers: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        if (!FILTERS.has(request.filter)) throw invalid('choose one of the filters');
        // MEMBERS-PAGE: guest members are known by the reported local group, read only while switched on.
        const guests = request.filter === MemberFilter.GUESTS;
        if (guests && chapterGroup === null) throw precondition('guest members are known only while the officer check is on');
        const due = request.recheckDueOnly || request.filter === MemberFilter.RECHECK_DUE;
        const query = queryOf(request.query);
        const { rows } = await db.query<MemberRow>(
          `SELECT ${MEMBER_COLUMNS} FROM ${MEMBER_FROM}
           WHERE ${LISTED} AND (NOT $3 OR coalesce(a.verified_on < $1::date - make_interval(months => ${RECHECK_MONTHS}), true))
           ORDER BY coalesce(s.display_name, ''), a.sub`,
          [today(), false, due],
        );
        const members = rows.filter((row) => namedBy(row, query, isSignupReopener(caller))).map(memberOf);
        return { members: guests ? members.filter((member) => GUEST_STANDINGS.has(member.localGroupStanding)) : members };
      },

      getMember: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const id = memberId(request.id);
        // The profile for the Admin and the Membership Officer alone (REOPEN's rule); never the number to anyone else.
        const profileReader = isSignupReopener(caller);
        return tx(async (client) => {
          const row = (await client.query<MemberRow>(`SELECT ${MEMBER_COLUMNS} FROM ${MEMBER_FROM} WHERE ${LISTED} AND ${MEMBER_ID_SQL} = $3`, [today(), profileReader, id]))
            .rows[0];
          // One answer for an account missing, waiting or removed.
          if (row === undefined) throw new ConnectError(MEMBER_NOT_FOUND, Code.NotFound);
          const member = memberOf(row);
          if (!profileReader || !row.approved) return { member };
          // By ids alone: who read whose profile, and when; never what it holds.
          await recordAudit(client, caller, { action: 'member_viewed', subjectKind: 'member_account', subjectId: row.sub });
          return {
            member,
            profile: create(MemberProfileSchema, { ...typedFields(row), localGroup: officerVerify !== null ? (row.local_group ?? '') : '' }),
            earlierNames: (await earlierNamesOf(client, [row.sub])).get(row.sub) ?? [],
          };
        });
      },

      removeMember: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const sub = subjectOf(request.subject);
        // MEMBERS-PAGE: as no one confirms or grants themselves.
        if (sub === caller.subject) throw new ConnectError('no one removes their own account', Code.PermissionDenied);
        return tx(async (client) => {
          // Sign-ups before accounts, as an approval takes them.
          const others = await lockClaims(client, { sub });
          const row = (await client.query<{ status: string }>(`SELECT status FROM member_account WHERE sub = $1 FOR UPDATE`, [sub])).rows[0];
          if (row === undefined) throw new ConnectError('account not found', Code.NotFound);
          if (row.status === 'removed') throw precondition('this account is already removed');
          // Removing somebody who waits decides their sign-up.
          if (row.status === 'pending') requireNotOwnNumber(others, caller.subject);
          // PROFILE-ERASE: the profiles the removal erases (0036's trigger, in the same statement), for their audit
          // rows: a member's, on every decided sign-up of theirs, a reopened one too. A person never approved keeps them.
          const { rows: profiles } = await client.query<{ id: string; state: string }>(
            `SELECT s.id, CASE WHEN s.reopened_at IS NOT NULL THEN 'reopened' ELSE s.decision END AS state FROM signup_request s
             WHERE s.sub = $1 AND s.decision <> 'pending' AND num_nonnulls(s.first_name, s.last_name, s.membership_number) > 0
               AND EXISTS (SELECT 1 FROM signup_request x WHERE x.sub = s.sub AND x.decision = 'approved' AND x.reopened_at IS NULL)
             ORDER BY s.created_at, s.id FOR UPDATE OF s`,
            [sub],
          );
          await client.query(`UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = $1`, [sub]);
          await recordAudit(client, caller, { action: 'remove', subjectKind: 'member_account', subjectId: sub, fromState: row.status, toState: 'removed' });
          // By the sign-up's id: the row names no one but the officer who acted.
          for (const profile of profiles) {
            await recordAudit(client, caller, { action: 'erase_profile', subjectKind: 'signup_request', subjectId: profile.id, fromState: profile.state, toState: 'profile_erased' });
          }
          // A sign-up still open for the account is rejected with it, so it leaves both queues.
          const open = (await client.query<{ id: string }>(`SELECT id FROM signup_request WHERE sub = $1 AND decision = 'pending' FOR UPDATE`, [sub])).rows[0];
          if (open !== undefined) {
            await decide(client, open.id, 'rejected', caller.subject as string);
            await recordAudit(client, caller, { action: 'reject', subjectKind: 'signup_request', subjectId: open.id, fromState: 'pending', toState: 'rejected' });
          }
          return {};
        });
      },

      confirmMember: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireMembershipApprover(caller);
        const sub = subjectOf(request.subject);
        if (sub === caller.subject) throw new ConnectError('no one confirms themselves', Code.PermissionDenied);
        return tx(async (client) => {
          const row = (await client.query<{ status: string }>(`SELECT status FROM member_account WHERE sub = $1 FOR UPDATE`, [sub])).rows[0];
          if (row === undefined) throw new ConnectError('account not found', Code.NotFound);
          if (row.status !== 'member' && row.status !== 'lapsed') throw precondition('only a member or a lapsed account is confirmed');
          const { rows } = await client.query<AccountRow>(
            `UPDATE member_account SET status = 'member', verified_on = $2, approved_by_sub = coalesce(approved_by_sub, $3),
               approved_at = coalesce(approved_at, now()), updated_at = now()
             WHERE sub = $1 RETURNING status, route, verified_on::text AS verified_on`,
            [sub, today(), caller.subject],
          );
          await recordAudit(client, caller, { action: 'confirm_attested', subjectKind: 'member_account', subjectId: sub, fromState: row.status, toState: 'member' });
          return { account: accountMessage(rows[0] as AccountRow) };
        });
      },

      grantAffiliate: async (request, ctx) => {
        const caller = callerIn(ctx);
        // Fix round 5, switched on: the Admin alone (Ross: "officer tools if admin grants"); off, R33 as develop.
        requireGrantor(caller, officerVerify !== null);
        const sub = accountIdOf(request.subject);
        if (sub === caller.subject) throw new ConnectError('no one grants themselves', Code.PermissionDenied);
        return tx(async (client) => {
          // Sign-ups before accounts, as an approval takes them.
          const others = await lockClaims(client, { sub });
          const current = (await client.query<{ status: string }>(`SELECT status FROM member_account WHERE sub = $1 FOR UPDATE`, [sub])).rows[0];
          const signup = (
            await client.query<SignupRow & { local_group: string | null; awaiting: boolean }>(
              `SELECT s.id, s.sub, s.decision, s.verification, s.verified_on::text AS verified_on, s.local_group, ${AWAITING_CHECK} AS awaiting
               FROM signup_request s WHERE s.sub = $1 AND s.reopened_at IS NULL FOR UPDATE`,
              [sub],
            )
          ).rows[0];
          // OFFICER-VERIFY fix round 3, switched on (Ross 11-23: "officer tools if admin grants"): an approved
          // guest member, one the check confirmed in another local group, may be granted too.
          const guest =
            officerVerify !== null &&
            current?.status === 'member' &&
            signup?.decision === 'approved' &&
            groupStanding({ verification: signup.verification, localGroup: signup.local_group }, officerVerify.chapterGroup) === 'guest';
          if (request.seen !== '') {
            if (signup === undefined) requireAsSeen(undefined, request.seen);
            else await requireSeen(client, caller, signup.id, request.seen);
          }
          if (officerVerify !== null && signup !== undefined) {
            // Fix round 4 (B2), switched on: a grant never settles what the approvers' queue must (rulings B and 3).
            if (signup.decision === 'pending' && signup.verification === 'email_mismatch') throw precondition(GRANT_AFTER_APPROVER);
            // A grant approves the sign-up, so it waits for the check as an approval does.
            if (signup.awaiting) throw precondition(NOT_ANSWERED_YET);
            if (signup.decision === 'pending' && signup.verification === 'unchecked' && request.seen === '') throw precondition(UNANSWERED_UNSEEN);
            // The chapter's own are approved or confirmed, never granted (DESIGN J S2b).
            const group = groupStanding({ verification: signup.verification, localGroup: signup.local_group }, officerVerify.chapterGroup);
            if (group === 'chapter') throw precondition(GRANT_NOT_CHAPTER);
            // Fix round 5 (S6): a pending sign-up is granted only what an approved one would be: a guest, or a person
            // the check did not confirm (no power). A confirmed person with no group reported is the approvers'.
            if (signup.decision === 'pending' && group === 'unreported' && confirmsMember(signup.verification)) throw precondition(GRANT_NOT_REPORTED);
          }
          if (current !== undefined && !['pending', 'lapsed'].includes(current.status) && !guest) throw precondition('this account cannot be granted affiliate standing');
          const verified = signup?.verification === 'verified_other_group' && signup.verified_on !== null;
          if (signup !== undefined && signup.decision === 'pending') {
            requireNotOwnNumber(others, caller.subject);
            requireNumberFree(others, false);
            // The request for access is answered by this grant.
            await decide(client, signup.id, 'approved', caller.subject as string);
            await recordAudit(client, caller, { action: 'approve', subjectKind: 'signup_request', subjectId: signup.id, fromState: 'pending', toState: 'affiliate' });
          }
          const { rows } = await client.query<AccountRow>(
            `INSERT INTO member_account (sub, status, route, affiliate_granted_by_sub, affiliate_granted_at, verified_on) VALUES ($1, 'affiliate', 'admin_grant', $2, now(), $3)
             ON CONFLICT (sub) DO UPDATE SET status = 'affiliate', affiliate_granted_by_sub = EXCLUDED.affiliate_granted_by_sub, affiliate_granted_at = now(),
               -- A member made an affiliate (a guest member, fix round 3) keeps the date they were last verified.
               verified_on = CASE WHEN member_account.status = 'member' THEN member_account.verified_on ELSE EXCLUDED.verified_on END, updated_at = now()
             RETURNING status, route, verified_on::text AS verified_on`,
            [sub, caller.subject, verified ? signup.verified_on : today()],
          );
          await recordAudit(client, caller, {
            action: verified ? 'grant_affiliate_verified' : 'grant_affiliate_attested',
            subjectKind: 'member_account',
            subjectId: sub,
            fromState: current?.status ?? null,
            toState: 'affiliate',
          });
          return { account: accountMessage(rows[0] as AccountRow) };
        });
      },

      revokeAffiliate: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireAdmin(caller);
        const id = memberId(request.id);
        // As no one grants themselves; known from the id alone, before any account is read.
        if (id === memberIdOf(caller.subject as string)) throw new ConnectError('no one revokes their own officer tools', Code.PermissionDenied);
        return tx(async (client) => {
          const row = (await client.query<MemberRow>(`SELECT ${MEMBER_COLUMNS} FROM ${MEMBER_FROM} WHERE ${LISTED} AND ${MEMBER_ID_SQL} = $3 FOR UPDATE OF a`, [today(), false, id]))
            .rows[0];
          if (row === undefined) throw new ConnectError(MEMBER_NOT_FOUND, Code.NotFound);
          // Switched off there is no guest member to know, and the grant that made one needs the check (fix round 3).
          if (chapterGroup === null) throw precondition('officer tools are ended here only while the officer check is on');
          if (!revocable(row)) throw precondition('only a guest member an Admin granted officer tools has them ended here');
          // A guest member again: the date and the route stay, and only the grant goes. One granted straight from a
          // waiting sign-up was approved by that grant (it decided the sign-up), so the grant is kept as the approval.
          const { rows } = await client.query<AccountRow>(
            `UPDATE member_account SET status = 'member', approved_by_sub = coalesce(approved_by_sub, affiliate_granted_by_sub),
               approved_at = coalesce(approved_at, affiliate_granted_at), affiliate_granted_by_sub = NULL, affiliate_granted_at = NULL, updated_at = now()
             WHERE sub = $1 RETURNING status, route, verified_on::text AS verified_on`,
            [row.sub],
          );
          await recordAudit(client, caller, { action: 'affiliate_revoked', subjectKind: 'member_account', subjectId: row.sub, fromState: 'affiliate', toState: 'member' });
          return { account: accountMessage(rows[0] as AccountRow, localStanding(row.local_group, row.verification ?? '', chapterGroup)) };
        });
      },

      listRejectedSignups: async (_request, ctx) => {
        const caller = callerIn(ctx);
        requireSignupReopener(caller);
        const { rows } = await db.query<TypedRow & { id: string; display_name: string; email: string; verification: string; verified_on: string | null; decided_at: Date }>(
          // PROFILE-ERASE: never an erased one, which holds no one to show.
          `SELECT s.id, s.display_name, s.email, s.verification, s.verified_on::text AS verified_on, s.decided_at, s.first_name, s.last_name, s.membership_number
           FROM signup_request s LEFT JOIN member_account a ON a.sub = s.sub
           WHERE s.decision = 'rejected' AND s.reopened_at IS NULL AND s.erased_at IS NULL AND s.sub <> $1 AND (a.sub IS NULL OR (${CLOSED_BY_REJECTION}))
           ORDER BY s.decided_at DESC, s.id DESC LIMIT $2`,
          [caller.subject, MAX_REJECTED_LISTED],
        );
        return {
          requests: rows.map((row) =>
            create(RejectedSignupSchema, {
              requestId: row.id,
              displayName: row.display_name,
              email: row.email,
              verification: VERIFICATIONS[row.verification],
              ...(row.verified_on !== null ? { verifiedOn: protoDate(row.verified_on) } : {}),
              rejectedAt: timestampFromDate(row.decided_at),
              ...typedFields(row),
            }),
          ),
        };
      },

      reopenSignup: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireSignupReopener(caller);
        const id = requestId(request.requestId);
        return tx(async (client) => {
          const row = (
            await client.query<{ sub: string; decision: string; reopened: boolean }>(
              `SELECT sub, decision, reopened_at IS NOT NULL AS reopened FROM signup_request WHERE id = $1 FOR UPDATE`,
              [id],
            )
          ).rows[0];
          if (row === undefined) throw new ConnectError('sign-up not found', Code.NotFound);
          if (row.sub === caller.subject) throw new ConnectError('no one reopens their own sign-up', Code.PermissionDenied);
          if (row.decision !== 'rejected' || row.reopened) throw precondition('only a rejected sign-up is reopened, and only once');
          const account = (
            await client.query<{ closed: boolean }>(`SELECT (${CLOSED_BY_REJECTION}) AS closed FROM member_account a WHERE a.sub = $1 FOR UPDATE`, [row.sub])
          ).rows[0];
          if (account !== undefined && !account.closed) throw precondition('this account is no longer closed by the rejection');
          await client.query(`UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE id = $1`, [id, caller.subject]);
          await recordAudit(client, caller, { action: 'reopen', subjectKind: 'signup_request', subjectId: id, fromState: 'rejected', toState: 'reopened' });
          if (account !== undefined) {
            // The person reads as one who never signed up (GetMyAccount: no account), so the site offers the form again.
            await client.query(`DELETE FROM member_account WHERE sub = $1`, [row.sub]);
            await recordAudit(client, caller, { action: 'reopen', subjectKind: 'member_account', subjectId: row.sub, fromState: 'removed' });
          }
          return {};
        });
      },

      listSignupRecords: async (_request, ctx) => {
        const caller = callerIn(ctx);
        requireAdmin(caller);
        const { rows } = await db.query<TypedRow & { id: string; sub: string; display_name: string; email: string; decision: 'approved' | 'rejected'; reopened: boolean; came_back: boolean; decided_at: Date; status: string | null; status_now: string | null; held: boolean | null }>(
          // A reopened sign-up's account, if any, belongs to a later sign-up: it is not this row's standing.
          `SELECT s.id, s.sub, s.display_name, s.email, s.first_name, s.last_name, s.membership_number, s.decision, s.reopened_at IS NOT NULL AS reopened, ${CAME_BACK} AS came_back, s.decided_at,
             CASE WHEN s.reopened_at IS NULL THEN a.status END AS status,
             -- Erasing any record of a person erases all of them, and ends the account an approval opened (0036).
             CASE WHEN s.reopened_at IS NOT NULL AND a.status IN ('member', 'affiliate', 'lapsed') AND EXISTS (SELECT 1 FROM signup_request p WHERE p.sub = s.sub AND p.decision = 'approved') THEN a.status END AS status_now,
             s.reopened_at IS NULL AND a.status IN ('member', 'affiliate', 'lapsed') AND EXISTS (SELECT 1 FROM officer_tools_hold h WHERE h.sub = s.sub AND h.lifted_at IS NULL) AS held
           FROM signup_request s LEFT JOIN member_account a ON a.sub = s.sub
           WHERE s.decision <> 'pending' AND s.erased_at IS NULL AND s.sub <> $1 AND NOT ${REPLACED}
           ORDER BY s.decided_at DESC, s.id DESC LIMIT $2`,
          [caller.subject, MAX_RECORDS_LISTED],
        );
        const earlier = await earlierNamesOf(db, rows.filter((row) => row.decision === 'approved' && !row.reopened).map((row) => row.sub));
        // The few people with more than one record.
        const sameSub = new Map<string, boolean>();
        for (const { sub } of rows) sameSub.set(sub, sameSub.has(sub));
        return {
          records: rows.map((row) =>
            create(SignupRecordSchema, {
              requestId: row.id,
              displayName: row.display_name,
              email: row.email,
              ...typedFields(row),
              decision: row.reopened && !row.came_back ? SignupDecision.REOPENED : DECISIONS[row.decision],
              cameBack: row.came_back,
              decidedAt: timestampFromDate(row.decided_at),
              ...(row.status !== null ? { accountStatus: STATUSES[row.status] } : {}),
              ...(row.status_now !== null ? { accountStatusNow: STATUSES[row.status_now] } : {}),
              officerToolsHeld: row.held === true,
              otherRecords: rows.filter((other) => sameSub.get(row.sub) === true && other.sub === row.sub && other.id !== row.id).map((other) => other.id),
              // Of a closed record's person, they belong to the present one.
              earlierNames: (row.decision === 'approved' && !row.reopened ? earlier.get(row.sub) : undefined) ?? [],
            }),
          ),
        };
      },

      eraseSignup: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireAdmin(caller);
        const id = requestId(request.requestId);
        try {
          const { rows } = await inTransaction(db, (client) =>
            client.query<{ erased: number; access_ended: boolean }>(`SELECT erased, access_ended FROM signup_request_erase($1, $2, $3, $4)`, [id, caller.subject, [...caller.groups], traceId()]),
          );
          const row = rows[0] as { erased: number; access_ended: boolean };
          return { erased: row.erased, accessEnded: row.access_ended };
        } catch (error) {
          throw recordError(error);
        }
      },

      giveOfficerToolsBack: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireAdmin(caller);
        const id = requestId(request.requestId);
        return tx(async (client) => {
          const sub = (await client.query<{ sub: string }>(`SELECT sub FROM signup_request WHERE id = $1`, [id])).rows[0]?.sub;
          if (sub === undefined) throw new ConnectError('sign-up not found', Code.NotFound);
          if (sub === caller.subject) throw new ConnectError('no one gives their own officer tools back', Code.PermissionDenied);
          await liftHold(client, caller, id, sub);
          return {};
        });
      },
      correctMembershipNumber: async (request, ctx) => {
        const caller = callerIn(ctx);
        requireAdmin(caller);
        const id = requestId(request.requestId);
        const number = numberOf(request.membershipNumber);
        const reason = reasonOf(request.reason);
        try {
          await inTransaction(db, (client) => client.query(`SELECT signup_request_correct_number($1, $2, $3, $4, $5, $6)`, [id, number, reason, caller.subject, [...caller.groups], traceId()]));
          return {};
        } catch (error) {
          throw recordError(error);
        }
      },
    });
  };
}
