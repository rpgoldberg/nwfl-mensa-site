// W-SIGNUP: the site's client for MembershipService, for the first-sign-in page (/account) and the
// approvers' queue (/officer-area/sign-ups). The same wire as client.ts and officer.ts (gRPC over
// HTTP/2, never Connect or gRPC-Web; the API's address and timeout from API_URL and API_TIMEOUT_MS),
// and every call carries the signed-in person's own access token as "Authorization: Bearer". The API
// takes the name and email from that token and decides who may do what (the approvers and the Admin
// alone list and decide sign-ups, never their own); the site only hides what is not theirs.
//
// A refused token (UNAUTHENTICATED), or a bearer that is not one b64token, is MembershipSignInAgain.
// A sign-up the API refuses is SignupRefused by kind (a value it would not take, one already on file,
// or an account with no name or email); a decision it refuses is DecisionRefused (their own sign-up,
// or one already decided or gone). REOPEN: the Admin and the Membership Officer alone list the
// rejections and reopen one; a reopening the API refuses is DecisionRefused too (not theirs to
// reopen, or no longer reopenable). PROFILE-ID: the approvers' queue and rejections carry what each
// sign-up typed (names and number), and an approved member's own account carries their profile; the
// member changes the two names (a change the API refuses is ProfileRefused), never the number.
// PROFILE-ERASE: the Admin alone lists the decided sign-ups, erases one at the person's request (a
// refusal is DecisionRefused) and corrects a wrong number with a reason (CorrectionRefused).
// Anything else is ApiUnavailable. Each failure is logged by call and code only: never the API's
// message, the token, a name or the membership number (D6).
//
// OFFICER-VERIFY: GetMyAccount also says whether the person's officer tools are open, wait for their
// membership check, or are not theirs (getMyStanding, for /account and the officer area's gate), and an
// account and a pending sign-up carry the reported local group: a chapter member, a guest, or a guest
// in a group the site does not know. getSignupDecision reads one sign-up's decision for the approvers'
// banner; on any failure at all it answers nothing, so no banner is shown. Fix round 3: for an approved
// account whose tools wait, GetMyAccount's officer_check says what opens them (their details again for a
// fresh check, a check running, or the Admin's grant); a value the site does not know is left out.
//
// SIGNUP-RETRY: GetMyAccount also says what the check of a waiting sign-up came to (signupTry), and SubmitSignup
// names the sign-up its details replace (retryOf). NAME-LOCK: a profile says when its names are kept.
//
// MEMBERS-PAGE: the approvers and the Admin list the members (a name to find and a filter; a list the API
// refuses is MemberListRefused) and read one by its opaque id, which is never sent unless it is one; a member
// the API does not give is none. The profile (names and number) comes only when the API sends it: to the Admin
// and the Membership Officer. Remove, confirm and grant name the account by subject, revoke by id; a refusal
// is DecisionRefused.
//
// NAME-HISTORY: a member's earlier names come with the profile and with the Admin's records; an earlier claim says
// when its name was changed after the check. A name changed too often in a day is ProfileRefused too_many.
import { PUBLIC_ONLY } from 'astro:env/server';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import { apiLog } from '../../../server/log.mjs';
import { traceInterceptor } from '../../../server/trace.mjs';
import type { Session } from '../../../server/session.mjs';
import type { TokenStore } from '../../../server/token-store.mjs';
import type { Date as ProtoDate } from '../../gen/nwfl/mensa/v1/common_pb.js';
import {
  AccountRoute,
  CorrectionReason,
  type EarlierAccount as EarlierAccountMessage,
  type EarlierClaim as EarlierClaimMessage,
  type EarlierName as EarlierNameMessage,
  type LateCheck as LateCheckMessage,
  type Member as MemberMessage,
  type MemberAccount as MemberAccountMessage,
  MemberFilter,
  HandApproval,
  LocalGroupStanding,
  MemberStatus,
  MembershipService,
  NameLock,
  OfficerCheck,
  OfficerTools,
  type RejectedSignup as RejectedSignupMessage,
  SignupDecision,
  type SignupRecord as SignupRecordMessage,
  type SignupRequest,
  type SignupTry,
  SignupTryState,
  Verification,
} from '../../gen/nwfl/mensa/v1/membership_pb.js';
import { EXPIRY_MARGIN_SECONDS } from '../auth/bearer';
import type { Tokens } from '../auth/oidc';
import { type ApiConfig, ApiUnavailable, READ_MAX_BYTES, type Reader, apiSetup, sendable } from './client';
import { failureOf } from './saving';

export type Standing = 'pending' | 'member' | 'affiliate' | 'lapsed' | 'removed';
export type Route = 'invite' | 'signup' | 'admin_grant';
export type Check = 'unchecked' | 'verified_local' | 'verified_other_group' | 'not_found' | 'error' | 'email_mismatch' | 'duplicate_claim';
/** OFFICER-VERIFY: what the reported local group makes the person; none reported is left out. */
export type LocalGroup = 'chapter' | 'guest' | 'guest_unlisted';
/** OFFICER-VERIFY (switched on): what an approver may do with a sign-up by hand, as the API decides and enforces it. */
export type HandApprovalState = 'open' | 'as_guest' | 'needs_check';
/** OFFICER-VERIFY: the person's officer tools. */
export type OfficerToolsState = 'open' | 'awaiting_check' | 'none';
/** OFFICER-VERIFY (fix round 3): what opens the officer tools of an approved account while they wait. */
export type OfficerCheckState = 'confirm_details' | 'running' | 'not_confirmed' | 'needs_grant' | 'awaiting_approver' | 'no_checks_left' | 'held';
/** SIGNUP-RETRY: what the check of a waiting sign-up came to; never which detail, nor why. */
export type SignupTryInfo = { state: 'not_confirmed'; requestId: string; triesLeft: number } | { state: 'no_tries_left' } | { state: 'could_not_complete' };
/** NAME-LOCK: why a member's names are kept as they are. */
export type NameLockState = 'held' | 'being_checked';
/** GetSignupRequest: where one sign-up stands. */
export type Decision = 'pending' | 'approved' | 'rejected' | 'reopened';

/** PROFILE-ID: what a sign-up typed, as the API sends it to the approvers; a value not held is left out. */
export interface Typed {
  firstName?: string;
  lastName?: string;
  membershipNumber?: string;
}

/** VET: the earlier sign-up a duplicate claim names, as the site already holds it, with what it typed (PROFILE-ID). */
export interface EarlierClaim extends Typed {
  /** Empty when closed. */
  displayName: string;
  /** A person chooses their display name, so the page never shows it without this. Left out when closed. */
  email?: string;
  signedUpAt?: Date;
  /** Fix 1 (N2): rejected or reopened since; the API then sends no name. */
  closed?: true;
  /** NAME-HISTORY: the names were changed after the check confirmed others: which, when the API says (to the Admin and the Membership Officer alone). */
  nameChanged?: { confirmedName?: string };
  /** What the membership check answered on that sign-up, and its day; absent when closed, or from an older API. */
  verification?: Check;
  /** YYYY-MM-DD. */
  verifiedOn?: string;
  /** That sign-up is approved: its person holds the number. */
  approved?: true;
}

/** NAME-HISTORY: a name a member had before; confirmed: the membership check had confirmed that very name. */
export interface EarlierName {
  firstName?: string;
  lastName?: string;
  confirmed: boolean;
  /** When it was changed to the next one. */
  changedAt?: Date;
}

/** PROFILE-ID: an approved member's own names and number. */
export interface Profile {
  firstName: string;
  lastName: string;
  membershipNumber: string;
  /** OFFICER-VERIFY: the local group the membership check reported, when it did. */
  localGroup?: string;
  /** NAME-LOCK: set while the names cannot be changed. */
  nameLock?: NameLockState;
}

/** The person's own account; verifiedOn is the day it was last checked, YYYY-MM-DD. */
export interface MyAccount {
  status: Standing;
  route: Route;
  verifiedOn?: string;
  /** OFFICER-VERIFY: a chapter member or a guest, when a local group was reported. */
  localGroup?: LocalGroup;
  /** PROFILE-ID: for an approved member. */
  profile?: Profile;
}

/** OFFICER-VERIFY: the person's account, if any, and their officer tools. */
export interface MyStanding {
  account?: MyAccount;
  officerTools: OfficerToolsState;
  /** Fix round 3: for an approved account whose tools wait, what opens them, when the API says. */
  officerCheck?: OfficerCheckState;
  /** While the details are theirs to send again, how many more checks they may ask for; absent from an older API. */
  checksLeft?: number;
  /** SIGNUP-RETRY: for a sign-up that waits, what its check came to, when there is something to say. */
  signupTry?: SignupTryInfo;
  /** The account is removed, and this person may send a new sign-up. */
  maySignUpAgain?: true;
}

/** What is still known of what a sign-in had here before it signed up again; approved: false, only a sign-up that was not approved. */
export interface EarlierAccount {
  approved: boolean;
  /** The day the account was approved; absent for one opened by a grant alone. */
  decidedAt?: Date;
  endedAt?: Date;
  /** The day a sign-up was not approved, when none was approved since. */
  notApprovedAt?: Date;
}

/** A pending sign-up as an approver sees it, with what it typed (PROFILE-ID). */
export interface PendingSignup extends Typed {
  requestId: string;
  displayName: string;
  email: string;
  route: Route;
  verification: Check;
  verifiedOn?: string;
  createdAt?: Date;
  /** VET: for a duplicate claim, the earlier sign-up the verifier named, if any. */
  earlierClaim?: EarlierClaim;
  /** OFFICER-VERIFY: whether the check confirmed the typed first name, when it said. */
  firstNameMatched?: boolean;
  /** OFFICER-VERIFY: the reported local group and what it makes the person, when one was reported. */
  localGroup?: string;
  localGroupStanding?: LocalGroup;
  /** OFFICER-VERIFY: what an approver may do by hand; absent while switched off (the rule as before). */
  handApproval?: HandApprovalState;
  /** SIGNUP-RETRY: which of the person's tries this is, of how many; absent for a fresh check. */
  tryNumber?: number;
  triesAllowed?: number;
  /** Ruling 3: not a first sign-up but an approved member's fresh check, held for an approver (an email mismatch). */
  freshCheck?: true;
  /** The check has not answered and the sign-up's first day is not over: it cannot be approved yet. */
  awaitingCheck?: true;
  /** The API's short value for all this card shows: a decision sends it back. Absent from an older API. */
  seen?: string;
  /** Every other open sign-up on this membership number, but for the earlier claim. */
  otherClaims?: EarlierClaim[];
  /** One of them is approved: one number, one member, so this one cannot be approved until that is settled. */
  numberTaken?: true;
  earlierAccount?: EarlierAccount;
}

/** An answer of the membership check that came after an approver approved the sign-up without it. It changed nothing. */
export interface LateCheck extends Typed {
  requestId: string;
  displayName: string;
  email: string;
  approvedAt?: Date;
  verification: Check;
  /** YYYY-MM-DD. */
  reportedOn?: string;
  firstNameMatched?: boolean;
  localGroup?: string;
  localGroupStanding?: LocalGroup;
  earlierClaim?: EarlierClaim;
  /** The names were changed after the approval: the answer is about the ones before. */
  nameChanged?: true;
}

/** What an approver has to look at: the sign-ups that wait, and the answers that came too late. */
export interface SignupQueue {
  requests: PendingSignup[];
  lateChecks: LateCheck[];
}

/** REOPEN: a rejected sign-up that can be reopened, as the Admin or the Membership Officer sees it. */
export interface RejectedSignup extends Typed {
  requestId: string;
  displayName: string;
  email: string;
  verification: Check;
  verifiedOn?: string;
  rejectedAt?: Date;
}

/** PROFILE-ERASE: a decided sign-up's decision; a record is never pending. */
export type Decided = Exclude<Decision, 'pending'>;

/** PROFILE-ERASE: a decided sign-up as the Admin sees it; status is the account's standing now, if there is one. */
export interface SignupRecord extends Typed {
  requestId: string;
  displayName: string;
  email: string;
  decision: Decided;
  decidedAt?: Date;
  status?: Standing;
  /** NAME-HISTORY: an approved member's earlier names, newest first; left out when there are none. */
  earlierNames?: EarlierName[];
  /** The account ended, and the person signed up again: this record is closed. */
  cameBack?: true;
  /** For a closed record: the account its person has now, which erasing this record would end. */
  statusNow?: Standing;
  /** The person came back, and their officer tools are off until the Admin gives them back. */
  officerToolsHeld?: true;
  /** The same person's other records in the list: an erasure of one erases them all. */
  otherRecords?: string[];
}

/** MEMBERS-PAGE: which members to list. */
export type MemberFilterName = 'all' | 'recheck_due' | 'guests';

/** MEMBERS-PAGE: an account as the officers' members page lists it; verifiedOn is YYYY-MM-DD. */
export interface MemberSummary {
  /** Opaque, for the page address; never the number. */
  id: string;
  /** For remove, confirm and grant; never in an address. */
  subject: string;
  /** Empty for an account that never signed up. */
  displayName: string;
  email: string;
  status: Standing;
  route: Route;
  verifiedOn?: string;
  recheckDue: boolean;
  /** Switched on: what the reported local group makes them, when one was reported. */
  localGroup?: LocalGroup;
  /** True exactly where revokeAffiliate would end their officer tools, by an Admin other than themselves: a guest member an Admin's grant gave them to. */
  granted: boolean;
}

/** MEMBERS-PAGE: one member, and their profile when the API sends it (the Admin and the Membership Officer). */
export interface MemberDetail {
  member: MemberSummary;
  profile?: { firstName: string; lastName: string; membershipNumber: string; localGroup?: string };
  /** NAME-HISTORY: with the profile; newest first; left out when there are none. */
  earlierNames?: EarlierName[];
}

/** MEMBERS-PAGE. invalid: a name to find the API would not take; guests_off: the guest filter while the officer check is off. */
export class MemberListRefused extends Error {
  constructor(readonly reason: 'invalid' | 'guests_off') {
    super(`the member list was refused (${reason})`);
    this.name = 'MemberListRefused';
  }
}

/** The person's token was refused, has run out, or is not one to send: sign in again. */
export class MembershipSignInAgain extends Error {
  constructor(readonly rpc: string) {
    super(`sign in again for ${rpc}`);
    this.name = 'MembershipSignInAgain';
  }
}

/** invalid: a value the API would not take; on_file: a sign-up is already on file; profile: no name or email on the account. */
export class SignupRefused extends Error {
  constructor(readonly reason: 'invalid' | 'on_file' | 'profile') {
    super(`the sign-up was refused (${reason})`);
    this.name = 'SignupRefused';
  }
}

/** PROFILE-ID. invalid: a name the API would not take; not_member: no approved sign-up to change; too_many: NAME-HISTORY, the day's changes are used. */
export class ProfileRefused extends Error {
  constructor(readonly reason: 'invalid' | 'not_member' | 'too_many') {
    super(`the profile change was refused (${reason})`);
    this.name = 'ProfileRefused';
  }
}

/** own: the approver's own sign-up; closed: decided already, gone, or not one the API can find; changed: not as it was `seen` any more. */
export class DecisionRefused extends Error {
  constructor(readonly reason: 'own' | 'closed' | 'changed') {
    super(`the decision was refused (${reason})`);
    this.name = 'DecisionRefused';
  }
}

/**
 * PROFILE-ERASE. invalid: a number or a reason the API would not take; own: not theirs to correct; closed: not an
 * approved member's, gone, or the same number; taken: the number is on another live sign-up (fix 1, F7).
 */
export class CorrectionRefused extends Error {
  constructor(readonly reason: 'invalid' | 'own' | 'closed' | 'taken') {
    super(`the correction was refused (${reason})`);
    this.name = 'CorrectionRefused';
  }
}

export interface MembershipApi {
  /** Undefined: the person has no account yet. */
  getMyAccount(as: Reader): Promise<MyAccount | undefined>;
  /** OFFICER-VERIFY: the account, if any, and the officer tools, in one call. */
  getMyStanding(as: Reader): Promise<MyStanding>;
  /** One sign-up's decision, for the approvers; undefined on any failure (no banner). Never throws. */
  getSignupDecision(as: Reader, requestId: string): Promise<Decision | undefined>;
  /** SIGNUP-RETRY: retryOf, the person's own sign-up the check did not confirm, which these details replace. */
  submitSignup(as: Reader, signup: { firstName: string; lastName: string; membershipNumber: string; retryOf?: string }): Promise<void>;
  /** PROFILE-ID: an approved member's two names; never the number. */
  updateMyProfile(as: Reader, names: { firstName: string; lastName: string }): Promise<void>;
  listSignupRequests(as: Reader): Promise<PendingSignup[]>;
  /** The same call, with the answers that came after an approval. */
  signupQueue(as: Reader): Promise<SignupQueue>;
  /** Takes one of those off the approvers' list; it changes nothing else. */
  markLateCheckSeen(as: Reader, requestId: string): Promise<void>;
  /** VET fix 1: confirmedWarning, the approver confirmed an email mismatch, an error or a person not found, or resolved a duplicate claim. */
  approveSignup(as: Reader, requestId: string, options?: { confirmedWarning?: boolean; seen?: string; rejectOthers?: boolean }): Promise<void>;
  rejectSignup(as: Reader, requestId: string, options?: { seen?: string }): Promise<void>;
  /** REOPEN: the Admin and the Membership Officer only. */
  listRejectedSignups(as: Reader): Promise<RejectedSignup[]>;
  reopenSignup(as: Reader, requestId: string): Promise<void>;
  /** PROFILE-ERASE: the Admin only. */
  listSignupRecords(as: Reader): Promise<SignupRecord[]>;
  /** The person's decided sign-ups erased (none when already), and whether their member access ended with it. */
  eraseSignup(as: Reader, requestId: string): Promise<{ erased: number; accessEnded: boolean }>;
  /** To the member whose approved sign-up it is, for this return alone. */
  giveOfficerToolsBack(as: Reader, requestId: string): Promise<void>;
  correctMembershipNumber(as: Reader, requestId: string, correction: { membershipNumber: string; reason: CorrectionCode }): Promise<void>;
  /** MEMBERS-PAGE: the approvers and the Admin. */
  listMembers(as: Reader, options?: { query?: string; filter?: MemberFilterName }): Promise<MemberSummary[]>;
  /** Undefined: no such member (missing, waiting or removed), or an id that is not one. */
  getMember(as: Reader, id: string): Promise<MemberDetail | undefined>;
  removeMember(as: Reader, subject: string): Promise<void>;
  confirmMember(as: Reader, subject: string): Promise<MyAccount>;
  /** `seen`: of the person's waiting sign-up, as it was shown (PendingSignup). */
  grantAffiliate(as: Reader, subject: string, options?: { seen?: string }): Promise<MyAccount>;
  revokeAffiliate(as: Reader, id: string): Promise<MyAccount>;
}

/** PROFILE-ERASE fix 1: a correction's reason, one of three fixed choices, by the code the API keeps. */
export type CorrectionCode = 'typed_wrong' | 'card_differs' | 'new_number';
const CORRECTION_REASON: Record<CorrectionCode, CorrectionReason> = {
  typed_wrong: CorrectionReason.TYPED_WRONG,
  card_differs: CorrectionReason.CARD_DIFFERS,
  new_number: CorrectionReason.NEW_NUMBER,
};

const STANDING: Record<Standing, MemberStatus> = {
  pending: MemberStatus.PENDING,
  member: MemberStatus.MEMBER,
  affiliate: MemberStatus.AFFILIATE,
  lapsed: MemberStatus.LAPSED,
  removed: MemberStatus.REMOVED,
};
const ROUTE: Record<Route, AccountRoute> = { invite: AccountRoute.INVITE, signup: AccountRoute.SIGNUP, admin_grant: AccountRoute.ADMIN_GRANT };
const CHECK: Record<Check, Verification> = {
  unchecked: Verification.UNCHECKED,
  verified_local: Verification.VERIFIED_LOCAL,
  verified_other_group: Verification.VERIFIED_OTHER_GROUP,
  not_found: Verification.NOT_FOUND,
  error: Verification.ERROR,
  email_mismatch: Verification.EMAIL_MISMATCH,
  duplicate_claim: Verification.DUPLICATE_CLAIM,
};

const LOCAL_GROUP: Record<LocalGroup, LocalGroupStanding> = {
  chapter: LocalGroupStanding.CHAPTER,
  guest: LocalGroupStanding.GUEST,
  guest_unlisted: LocalGroupStanding.GUEST_UNLISTED,
};
const HAND_APPROVAL: Record<HandApprovalState, HandApproval> = { open: HandApproval.OPEN, as_guest: HandApproval.AS_GUEST, needs_check: HandApproval.NEEDS_CHECK };
const TOOLS: Record<OfficerToolsState, OfficerTools> = { none: OfficerTools.UNSPECIFIED, open: OfficerTools.OPEN, awaiting_check: OfficerTools.AWAITING_CHECK };
/** Fix round 3. Read leniently: a value a newer API adds is no hint, never a page that cannot load. */
const OFFICER_CHECK: Partial<Record<OfficerCheck, OfficerCheckState>> = {
  [OfficerCheck.CONFIRM_DETAILS]: 'confirm_details',
  [OfficerCheck.RUNNING]: 'running',
  [OfficerCheck.NOT_CONFIRMED]: 'not_confirmed',
  [OfficerCheck.NEEDS_GRANT]: 'needs_grant',
  [OfficerCheck.AWAITING_APPROVER]: 'awaiting_approver',
  [OfficerCheck.NO_CHECKS_LEFT]: 'no_checks_left',
  [OfficerCheck.HELD]: 'held',
};
/** NAME-LOCK. Read leniently too: the API refuses a change whatever the page shows. */
// NAME-FREE: a confirmed name is no longer kept, and the API no longer sends CONFIRMED. One of an earlier release still
// refuses the change, so its CONFIRMED is read as held: the names as text, with whom to ask.
const NAME_LOCK: Partial<Record<NameLock, NameLockState>> = { [NameLock.CONFIRMED]: 'held', [NameLock.BEING_CHECKED]: 'being_checked' };
const DECISION: Record<Decision, SignupDecision> = {
  pending: SignupDecision.PENDING,
  approved: SignupDecision.APPROVED,
  rejected: SignupDecision.REJECTED,
  reopened: SignupDecision.REOPENED,
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** MEMBERS-PAGE: a member id as the API makes it. */
const MEMBER_ID = /^[0-9a-f]{64}$/;
const FILTER: Record<MemberFilterName, MemberFilter> = { all: MemberFilter.ALL, recheck_due: MemberFilter.RECHECK_DUE, guests: MemberFilter.GUESTS };

/** A reported local group's standing, left out when none was reported. */
const localGroupOf = (standing: LocalGroupStanding) => (standing === LocalGroupStanding.UNSPECIFIED ? undefined : nameOf(LOCAL_GROUP, standing));
const DECIDED: Record<Decided, SignupDecision> = { approved: SignupDecision.APPROVED, rejected: SignupDecision.REJECTED, reopened: SignupDecision.REOPENED };

/** The name for a wire value; an unset or unknown one is an answer the site cannot read. */
function nameOf<K extends string, V>(table: Record<K, V>, value: V): K {
  const key = (Object.keys(table) as K[]).find((k) => table[k] === value);
  if (key === undefined) throw new ConnectError('a membership value the site cannot read', Code.DataLoss);
  return key;
}

const pad = (n: number) => String(n).padStart(2, '0');
const day = (date: ProtoDate | undefined): { verifiedOn?: string } => (date === undefined ? {} : { verifiedOn: `${date.year}-${pad(date.month)}-${pad(date.day)}` });

const codeName = (code: Code) => Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();

const SIGNUP_REFUSALS: Partial<Record<Code, SignupRefused['reason']>> = {
  [Code.InvalidArgument]: 'invalid',
  [Code.AlreadyExists]: 'on_file',
  [Code.FailedPrecondition]: 'profile',
};
const PROFILE_REFUSALS: Partial<Record<Code, ProfileRefused['reason']>> = {
  [Code.InvalidArgument]: 'invalid',
  [Code.FailedPrecondition]: 'not_member',
  [Code.ResourceExhausted]: 'too_many',
};
const CORRECTION_REFUSALS: Partial<Record<Code, CorrectionRefused['reason']>> = {
  [Code.InvalidArgument]: 'invalid',
  [Code.PermissionDenied]: 'own',
  [Code.FailedPrecondition]: 'closed',
  [Code.NotFound]: 'closed',
  [Code.AlreadyExists]: 'taken',
};
const LIST_REFUSALS: Partial<Record<Code, MemberListRefused['reason']>> = {
  [Code.InvalidArgument]: 'invalid',
  [Code.FailedPrecondition]: 'guests_off',
};
/** MEMBERS-PAGE: the member asked for is not one the API gives; read as none. */
class NoMember extends Error {}
const DECISION_REFUSALS: Partial<Record<Code, DecisionRefused['reason']>> = {
  [Code.PermissionDenied]: 'own',
  [Code.FailedPrecondition]: 'closed',
  [Code.NotFound]: 'closed',
  [Code.InvalidArgument]: 'closed',
  [Code.Aborted]: 'changed',
};

/** SIGNUP-RETRY: none from an older API, or for a state the site does not know: the page then says the sign-up waits. */
function tryOf(message: SignupTry | undefined): SignupTryInfo | undefined {
  if (message?.state === SignupTryState.NOT_CONFIRMED) return { state: 'not_confirmed', requestId: message.requestId, triesLeft: message.triesLeft };
  if (message?.state === SignupTryState.NO_TRIES_LEFT) return { state: 'no_tries_left' };
  return message?.state === SignupTryState.COULD_NOT_COMPLETE ? { state: 'could_not_complete' } : undefined;
}

/** What was typed, leaving out each value not held. */
function typedOf(message: Pick<EarlierClaimMessage, 'firstName' | 'lastName' | 'membershipNumber'>): Typed {
  return {
    ...(message.firstName !== '' ? { firstName: message.firstName } : {}),
    ...(message.lastName !== '' ? { lastName: message.lastName } : {}),
    ...(message.membershipNumber !== '' ? { membershipNumber: message.membershipNumber } : {}),
  };
}

/** NAME-HISTORY: the earlier names, left out when there are none (or from an older API). */
function earlierNamesOf(names: readonly EarlierNameMessage[]): { earlierNames?: EarlierName[] } {
  if (names.length === 0) return {};
  return {
    earlierNames: names.map((name) => ({
      ...(name.firstName !== '' ? { firstName: name.firstName } : {}),
      ...(name.lastName !== '' ? { lastName: name.lastName } : {}),
      confirmed: name.confirmedByCheck,
      ...(name.changedAt ? { changedAt: timestampDate(name.changedAt) } : {}),
    })),
  };
}

/** NAME-HISTORY: that an earlier claim's name was changed after the check, and the name it confirmed when sent. */
function nameChangedOf(claim: EarlierClaimMessage): Pick<EarlierClaim, 'nameChanged'> {
  if (!claim.nameChangedAfterCheck) return {};
  const confirmedName = `${claim.confirmedFirstName} ${claim.confirmedLastName}`.trim();
  return { nameChanged: confirmedName === '' ? {} : { confirmedName } };
}

/** The check's first-name answer and local group, each left out when it did not say. */
function answersOf(message: Pick<SignupRequest, 'firstNameMatched' | 'localGroup' | 'localGroupStanding'>) {
  const standing = localGroupOf(message.localGroupStanding);
  return {
    ...(message.firstNameMatched !== undefined ? { firstNameMatched: message.firstNameMatched } : {}),
    ...(message.localGroup !== '' ? { localGroup: message.localGroup } : {}),
    ...(standing !== undefined ? { localGroupStanding: standing } : {}),
  };
}

function claimOf(claim: EarlierClaimMessage): EarlierClaim {
  return {
    displayName: claim.displayName,
    ...(claim.email !== '' ? { email: claim.email } : {}),
    ...(claim.signedUpAt ? { signedUpAt: timestampDate(claim.signedUpAt) } : {}),
    ...(claim.closed ? { closed: true as const } : {}),
    ...typedOf(claim),
    ...nameChangedOf(claim),
    // Unspecified: closed, or an API from before it.
    ...(claim.verification !== Verification.UNSPECIFIED ? { verification: nameOf(CHECK, claim.verification) } : {}),
    ...day(claim.verifiedOn),
    ...(claim.approved ? { approved: true as const } : {}),
  };
}
const earlierClaimOf = (claim: EarlierClaimMessage | undefined): { earlierClaim?: EarlierClaim } => (claim === undefined ? {} : { earlierClaim: claimOf(claim) });

function lateOf(late: LateCheckMessage): LateCheck {
  const { verifiedOn: reportedOn } = day(late.reportedOn);
  return {
    requestId: late.requestId,
    displayName: late.displayName,
    email: late.email,
    ...typedOf(late),
    ...(late.approvedAt ? { approvedAt: timestampDate(late.approvedAt) } : {}),
    verification: nameOf(CHECK, late.verification),
    ...(reportedOn !== undefined ? { reportedOn } : {}),
    ...answersOf(late),
    ...earlierClaimOf(late.earlierClaim),
    ...(late.nameChanged ? { nameChanged: true as const } : {}),
  };
}

function earlierAccountOf(was: EarlierAccountMessage | undefined): { earlierAccount?: EarlierAccount } {
  if (was === undefined) return {};
  return { earlierAccount: { approved: was.approved, ...(was.decidedAt ? { decidedAt: timestampDate(was.decidedAt) } : {}), ...(was.endedAt ? { endedAt: timestampDate(was.endedAt) } : {}), ...(was.notApprovedAt ? { notApprovedAt: timestampDate(was.notApprovedAt) } : {}) } };
}

function pendingOf(request: SignupRequest): PendingSignup {
  return {
    requestId: request.requestId,
    displayName: request.displayName,
    email: request.email,
    route: nameOf(ROUTE, request.route),
    verification: nameOf(CHECK, request.verification),
    ...typedOf(request),
    ...day(request.verifiedOn),
    ...(request.createdAt ? { createdAt: timestampDate(request.createdAt) } : {}),
    ...answersOf(request),
    ...(request.handApproval !== HandApproval.UNSPECIFIED ? { handApproval: nameOf(HAND_APPROVAL, request.handApproval) } : {}),
    ...(request.tryNumber > 0 ? { tryNumber: request.tryNumber, triesAllowed: request.triesAllowed } : {}),
    ...(request.freshCheck ? { freshCheck: true as const } : {}),
    ...(request.awaitingCheck ? { awaitingCheck: true as const } : {}),
    ...(request.seen !== '' ? { seen: request.seen } : {}),
    ...(request.otherClaims.length > 0 ? { otherClaims: request.otherClaims.map(claimOf) } : {}),
    ...(request.numberTaken ? { numberTaken: true as const } : {}),
    ...earlierAccountOf(request.earlierAccount),
    ...earlierClaimOf(request.earlierClaim),
  };
}

function rejectedOf(request: RejectedSignupMessage): RejectedSignup {
  return {
    requestId: request.requestId,
    displayName: request.displayName,
    email: request.email,
    verification: nameOf(CHECK, request.verification),
    ...typedOf(request),
    ...day(request.verifiedOn),
    ...(request.rejectedAt ? { rejectedAt: timestampDate(request.rejectedAt) } : {}),
  };
}

function recordOf(record: SignupRecordMessage): SignupRecord {
  return {
    requestId: record.requestId,
    displayName: record.displayName,
    email: record.email,
    ...typedOf(record),
    decision: nameOf(DECIDED, record.decision),
    ...(record.decidedAt ? { decidedAt: timestampDate(record.decidedAt) } : {}),
    // Unset: the person has no account.
    ...(record.accountStatus !== MemberStatus.UNSPECIFIED ? { status: nameOf(STANDING, record.accountStatus) } : {}),
    ...(record.cameBack ? { cameBack: true as const } : {}),
    ...(record.accountStatusNow !== MemberStatus.UNSPECIFIED ? { statusNow: nameOf(STANDING, record.accountStatusNow) } : {}),
    ...(record.officerToolsHeld ? { officerToolsHeld: true as const } : {}),
    ...(record.otherRecords.length > 0 ? { otherRecords: record.otherRecords } : {}),
    ...earlierNamesOf(record.earlierNames),
  };
}

/** MEMBERS-PAGE: an account as the members page reads it. */
function memberOf(message: MemberMessage): MemberSummary {
  const group = localGroupOf(message.localGroupStanding);
  return {
    id: message.id,
    subject: message.subject,
    displayName: message.displayName,
    email: message.email,
    status: nameOf(STANDING, message.status),
    route: nameOf(ROUTE, message.route),
    ...day(message.verifiedOn),
    recheckDue: message.recheckDue,
    ...(group !== undefined ? { localGroup: group } : {}),
    granted: message.granted,
  };
}

/** An account as a write returns it; none is an answer the site cannot read. */
function accountOf(message: MemberAccountMessage | undefined): MyAccount {
  if (message === undefined) throw new ConnectError('no account in the answer', Code.DataLoss);
  const group = localGroupOf(message.localGroupStanding);
  return { status: nameOf(STANDING, message.status), route: nameOf(ROUTE, message.route), ...day(message.verifiedOn), ...(group !== undefined ? { localGroup: group } : {}) };
}

const REFUSED_MSG: Record<string, string> = {
  ListMembers: 'api refused the member list',
  GetMember: 'api gave no member',
  SubmitSignup: 'api refused the sign-up',
  UpdateMyProfile: 'api refused the profile change',
  GetSignupRequest: 'api gave no sign-up for the banner',
  CorrectMembershipNumber: 'api refused the correction',
};

export function grpcMembership(config: ApiConfig, log: (line: string) => void): MembershipApi {
  const transport = createGrpcTransport({ baseUrl: config.baseUrl, defaultTimeoutMs: config.timeoutMs, readMaxBytes: READ_MAX_BYTES, interceptors: [traceInterceptor] });
  const membership = createClient(MembershipService, transport);

  /** refusals: the codes this call says in words, as the error each makes. */
  const call = async <T>(rpc: string, as: Reader, run: (headers: { authorization: string }) => Promise<T>, refused?: (code: Code) => Error | undefined): Promise<T> => {
    const reader = sendable(as);
    if (reader === undefined) throw new MembershipSignInAgain(rpc);
    try {
      return await run({ authorization: `Bearer ${reader.bearer}` });
    } catch (error) {
      const code = ConnectError.from(error).code;
      if (code === Code.Unauthenticated) {
        log(JSON.stringify({ level: 'warn', msg: 'api refused the token', rpc, code: codeName(code) }));
        throw new MembershipSignInAgain(rpc);
      }
      const said = refused?.(code);
      if (said !== undefined) {
        log(JSON.stringify({ level: 'warn', msg: REFUSED_MSG[rpc] ?? 'api refused the decision', rpc, code: codeName(code) }));
        throw said;
      }
      log(JSON.stringify({ level: 'error', msg: 'api call failed', rpc, code: codeName(code) }));
      throw failureOf([MembershipService], rpc, error);
    }
  };

  const signupRefused = (code: Code) => {
    // NAME-HISTORY: a fresh check with another name changes the name, so the day's limit holds there too.
    if (code === Code.ResourceExhausted) return new ProfileRefused('too_many');
    const reason = SIGNUP_REFUSALS[code];
    return reason === undefined ? undefined : new SignupRefused(reason);
  };
  const profileRefused = (code: Code) => {
    const reason = PROFILE_REFUSALS[code];
    return reason === undefined ? undefined : new ProfileRefused(reason);
  };
  const correctionRefused = (code: Code) => {
    const reason = CORRECTION_REFUSALS[code];
    return reason === undefined ? undefined : new CorrectionRefused(reason);
  };
  const decisionRefused = (code: Code) => {
    const reason = DECISION_REFUSALS[code];
    return reason === undefined ? undefined : new DecisionRefused(reason);
  };
  const listRefused = (code: Code) => {
    const reason = LIST_REFUSALS[code];
    return reason === undefined ? undefined : new MemberListRefused(reason);
  };
  const noMember = (code: Code) => (code === Code.NotFound || code === Code.InvalidArgument ? new NoMember() : undefined);

  const getMyStanding = (as: Reader): Promise<MyStanding> =>
    call('GetMyAccount', as, async (headers) => {
      const { account, profile, officerTools, officerCheck, signupTry, checksLeft, maySignUpAgain } = await membership.getMyAccount({}, { headers });
      const tools = nameOf(TOOLS, officerTools);
      if (account === undefined) return { officerTools: tools };
      const check = OFFICER_CHECK[officerCheck];
      const group = localGroupOf(account.localGroupStanding);
      const tried = tryOf(signupTry);
      const nameLock = profile && NAME_LOCK[profile.nameLock];
      return {
        account: {
          status: nameOf(STANDING, account.status),
          route: nameOf(ROUTE, account.route),
          ...day(account.verifiedOn),
          ...(group !== undefined ? { localGroup: group } : {}),
          ...(profile
            ? {
                profile: {
                  firstName: profile.firstName,
                  lastName: profile.lastName,
                  membershipNumber: profile.membershipNumber,
                  ...(profile.localGroup !== '' ? { localGroup: profile.localGroup } : {}),
                  ...(nameLock !== undefined ? { nameLock } : {}),
                },
              }
            : {}),
        },
        officerTools: tools,
        ...(check !== undefined ? { officerCheck: check } : {}),
        ...(checksLeft > 0 ? { checksLeft } : {}),
        ...(tried !== undefined ? { signupTry: tried } : {}),
        ...(maySignUpAgain ? { maySignUpAgain: true as const } : {}),
      };
    });

  const signupQueue = (as: Reader): Promise<SignupQueue> =>
    call('ListSignupRequests', as, async (headers) => {
      const { requests, lateChecks } = await membership.listSignupRequests({}, { headers });
      return { requests: requests.map(pendingOf), lateChecks: lateChecks.map(lateOf) };
    });

  return {
    getMyAccount: async (as) => (await getMyStanding(as)).account,
    getMyStanding,
    getSignupDecision: async (as, requestId) => {
      if (!UUID.test(requestId)) return undefined;
      try {
        // A sign-up gone or not theirs is an answer, logged as a refusal, not a failure.
        const { decision } = await call('GetSignupRequest', as, (headers) => membership.getSignupRequest({ requestId }, { headers }), decisionRefused);
        return nameOf(DECISION, decision);
      } catch {
        // Gone, not theirs, unreadable or the API down: no banner (each failure is logged by call() by code).
        return undefined;
      }
    },
    updateMyProfile: (as, names) =>
      call(
        'UpdateMyProfile',
        as,
        async (headers) => {
          await membership.updateMyProfile({ firstName: names.firstName, lastName: names.lastName }, { headers });
        },
        profileRefused,
      ),
    submitSignup: (as, signup) =>
      call(
        'SubmitSignup',
        as,
        async (headers) => {
          await membership.submitSignup({ firstName: signup.firstName, lastName: signup.lastName, membershipNumber: signup.membershipNumber, retryOf: signup.retryOf ?? '' }, { headers });
        },
        signupRefused,
      ),
    signupQueue,
    markLateCheckSeen: (as, requestId) =>
      call(
        'MarkLateCheckSeen',
        as,
        async (headers) => {
          await membership.markLateCheckSeen({ requestId }, { headers });
        },
        decisionRefused,
      ),
    listSignupRequests: async (as) => (await signupQueue(as)).requests,
    approveSignup: (as, requestId, options) =>
      call(
        'ApproveSignup',
        as,
        async (headers) => {
          await membership.approveSignup({ requestId, confirmedWarning: options?.confirmedWarning === true, seen: options?.seen ?? '', rejectOtherClaims: options?.rejectOthers === true }, { headers });
        },
        decisionRefused,
      ),
    rejectSignup: (as, requestId, options) =>
      call(
        'RejectSignup',
        as,
        async (headers) => {
          await membership.rejectSignup({ requestId, seen: options?.seen ?? '' }, { headers });
        },
        decisionRefused,
      ),
    listRejectedSignups: (as) => call('ListRejectedSignups', as, async (headers) => (await membership.listRejectedSignups({}, { headers })).requests.map(rejectedOf)),
    reopenSignup: (as, requestId) =>
      call(
        'ReopenSignup',
        as,
        async (headers) => {
          await membership.reopenSignup({ requestId }, { headers });
        },
        decisionRefused,
      ),
    listSignupRecords: (as) => call('ListSignupRecords', as, async (headers) => (await membership.listSignupRecords({}, { headers })).records.map(recordOf)),
    eraseSignup: (as, requestId) =>
      call(
        'EraseSignup',
        as,
        async (headers) => {
          const { erased, accessEnded } = await membership.eraseSignup({ requestId }, { headers });
          return { erased, accessEnded };
        },
        decisionRefused,
      ),
    giveOfficerToolsBack: (as, requestId) => call('GiveOfficerToolsBack', as, async (headers) => void (await membership.giveOfficerToolsBack({ requestId }, { headers })), decisionRefused),
    correctMembershipNumber: (as, requestId, correction) =>
      call(
        'CorrectMembershipNumber',
        as,
        async (headers) => {
          await membership.correctMembershipNumber({ requestId, membershipNumber: correction.membershipNumber, reason: CORRECTION_REASON[correction.reason] }, { headers });
        },
        correctionRefused,
      ),
    listMembers: (as, options) =>
      call(
        'ListMembers',
        as,
        async (headers) => {
          const filter = FILTER[options?.filter ?? 'all'];
          // recheck_due_only too, so an API from before the filter lists the same.
          const request = { query: options?.query ?? '', filter, recheckDueOnly: filter === MemberFilter.RECHECK_DUE };
          return (await membership.listMembers(request, { headers })).members.map(memberOf);
        },
        listRefused,
      ),
    getMember: async (as, id) => {
      // Never sent unless it is one: an address made up, or carrying anything else, reads as none.
      if (!MEMBER_ID.test(id)) return undefined;
      try {
        return await call(
          'GetMember',
          as,
          async (headers) => {
            const { member, profile, earlierNames } = await membership.getMember({ id }, { headers });
            if (member === undefined) throw new ConnectError('no member in the answer', Code.DataLoss);
            return {
              member: memberOf(member),
              ...(profile
                ? {
                    profile: {
                      firstName: profile.firstName,
                      lastName: profile.lastName,
                      membershipNumber: profile.membershipNumber,
                      ...(profile.localGroup !== '' ? { localGroup: profile.localGroup } : {}),
                    },
                  }
                : {}),
              ...earlierNamesOf(earlierNames),
            };
          },
          noMember,
        );
      } catch (error) {
        if (error instanceof NoMember) return undefined;
        throw error;
      }
    },
    removeMember: (as, subject) =>
      call(
        'RemoveMember',
        as,
        async (headers) => {
          await membership.removeMember({ subject }, { headers });
        },
        decisionRefused,
      ),
    confirmMember: (as, subject) => call('ConfirmMember', as, async (headers) => accountOf((await membership.confirmMember({ subject }, { headers })).account), decisionRefused),
    grantAffiliate: (as, subject, options) => call('GrantAffiliate', as, async (headers) => accountOf((await membership.grantAffiliate({ subject, seen: options?.seen ?? '' }, { headers })).account), decisionRefused),
    revokeAffiliate: (as, id) => {
      if (!MEMBER_ID.test(id)) return Promise.reject(new DecisionRefused('closed'));
      return call('RevokeAffiliate', as, async (headers) => accountOf((await membership.revokeAffiliate({ id }, { headers })).account), decisionRefused);
    },
  };
}

/** Every call fails: the API is switched on but set up wrongly. */
export function unavailableMembership(): MembershipApi {
  const fail = (rpc: string) => () => Promise.reject(new ApiUnavailable(rpc));
  return {
    getMyAccount: fail('GetMyAccount'),
    getMyStanding: fail('GetMyAccount'),
    getSignupDecision: () => Promise.resolve(undefined),
    submitSignup: fail('SubmitSignup'),
    updateMyProfile: fail('UpdateMyProfile'),
    listSignupRequests: fail('ListSignupRequests'),
    signupQueue: fail('ListSignupRequests'),
    markLateCheckSeen: fail('MarkLateCheckSeen'),
    approveSignup: fail('ApproveSignup'),
    rejectSignup: fail('RejectSignup'),
    listRejectedSignups: fail('ListRejectedSignups'),
    reopenSignup: fail('ReopenSignup'),
    listSignupRecords: fail('ListSignupRecords'),
    eraseSignup: fail('EraseSignup'),
    giveOfficerToolsBack: fail('GiveOfficerToolsBack'),
    correctMembershipNumber: fail('CorrectMembershipNumber'),
    listMembers: fail('ListMembers'),
    getMember: fail('GetMember'),
    removeMember: fail('RemoveMember'),
    confirmMember: fail('ConfirmMember'),
    grantAffiliate: fail('GrantAffiliate'),
    revokeAffiliate: fail('RevokeAffiliate'),
  };
}

/** The membership client for this environment: none without API_URL, and none in a public-only build (no sign-in at all). */
export function membershipFromEnv(env: Record<string, string | undefined>, { publicOnly, log }: { publicOnly: boolean; log: (line: string) => void }): MembershipApi | undefined {
  if (publicOnly) return undefined;
  const setup = apiSetup(env);
  if (!setup.enabled) return undefined;
  if ('error' in setup) {
    log(JSON.stringify({ level: 'error', msg: setup.error }));
    return unavailableMembership();
  }
  return grpcMembership(setup.config, log);
}

let membershipClient: { api: MembershipApi | undefined } | undefined;

/** One per process, as officerApi() is. */
export function membershipApi(): MembershipApi | undefined {
  membershipClient ??= { api: membershipFromEnv(process.env, { publicOnly: PUBLIC_ONLY, log: apiLog }) };
  return membershipClient.api;
}

export interface SessionReaderDeps {
  tokens: Pick<TokenStore<Tokens>, 'get'>;
  /** Seconds. */
  now: () => number;
}

/**
 * The signed-in person's own access token to send, if any: for a live session whose token has more
 * than 30 seconds to live, whatever their groups (the API decides what the token may do). Lapsed when
 * that session or token has run out (sign in again).
 */
export function sessionReader(session: Session | undefined, { tokens, now }: SessionReaderDeps): { reader: Reader | undefined; lapsed: boolean } {
  if (session === undefined) return { reader: undefined, lapsed: false };
  const at = now();
  if (session.exp <= at) return { reader: undefined, lapsed: true };
  const record = tokens.get(session.sid, at);
  const expiresAt = record?.expires_at;
  if (record === undefined || record.access_token === '' || typeof expiresAt !== 'number' || expiresAt - EXPIRY_MARGIN_SECONDS <= at) return { reader: undefined, lapsed: true };
  return { reader: { bearer: record.access_token }, lapsed: false };
}
