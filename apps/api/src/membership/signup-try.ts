// ============================================================================
// SIGNUP-RETRY: a person whose sign-up the membership check did not confirm
// sends their details again, three tries in all (membership/service.ts
// SubmitSignup retry_of, GetMyAccount signup_try).
//
// A sign-up's details never change (0028) nor its check's answers (0033), so a
// try is a row of its own. Sending the details again closes the open row as a
// rejection and its reopening do (0026), by RETRY_ACTOR, deletes the account
// that closed, and puts the next row in its place, all in one transaction
// under the open row's lock. 0027's triggers release the row's claim on the
// number, so the same number may be sent again.
//
// Tries are counted from those rows: the open one, and the ones RETRY_ACTOR
// closed since a person (an approver) last reopened a sign-up of theirs.
//
// The owner is told one thing whatever the check said (NOT_CONFIRMED), so
// nothing here tells them that a number is claimed, or which detail is wrong.
// A person reads the same words whatever the check did not confirm, an email
// among it. An approver sees the reason and may still settle it
// (ApproveSignup). Another local group is an approver's alone: the owner is
// told nothing, as while the check runs.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { recordAudit } from '../audit/audit.js';
import { ANONYMOUS, type Caller, SYSTEM_SUBJECT } from '../auth/caller.js';
import { groupStanding } from '../auth/standing-policy.js';
import type { Db } from '../db/pool.js';
import type { TxClient } from '../db/tx.js';
import { type SignupTry, SignupTrySchema, SignupTryState } from '../gen/nwfl/mensa/v1/membership_pb.js';

/** How many times a person's details are checked before an officer takes over. */
export const MAX_TRIES = 3;
/** Who closes a try its owner replaces; no token can carry it (auth/caller.ts). */
export const RETRY_ACTOR = `${SYSTEM_SUBJECT}signup-retry`;
const RETRY_CALLER: Caller = Object.freeze({ ...ANONYMOUS, subject: RETRY_ACTOR });

/** Whether a sign-up is a try its owner replaced: never an officer's rejection. For signup_request aliased `s`. */
export const REPLACED = `(s.reopened_by_sub IS NOT DISTINCT FROM '${RETRY_ACTOR}')`;

/** Which try an open sign-up is, from 1; for signup_request aliased `s`. */
export const TRY_NUMBER = `(SELECT 1 + count(*)::int FROM signup_request t WHERE t.sub = s.sub AND t.reopened_by_sub = '${RETRY_ACTOR}'
    AND t.created_at > coalesce((SELECT max(r.created_at) FROM signup_request r WHERE r.sub = s.sub AND r.reopened_by_sub <> '${RETRY_ACTOR}'), '-infinity'))`;

export interface OpenSignup {
  id: string;
  decision: string;
  verification: string;
  first_name_matched: boolean | null;
  local_group: string | null;
  route: string;
  /** The account waits on this sign-up and nothing else: never approved, granted or checked (0026's delete rule). */
  waiting: boolean;
  try_number: number;
}

/** The person's open sign-up with its account, if any; locked, for the transaction that replaces it. */
export async function openSignup(client: Pick<Db, 'query'> | TxClient, sub: string, lock = false): Promise<OpenSignup | undefined> {
  const { rows } = await (client as TxClient).query<OpenSignup>(
    `SELECT s.id, s.decision, s.verification, s.first_name_matched, s.local_group, a.route,
       a.status = 'pending' AND a.verified_on IS NULL AND a.approved_by_sub IS NULL AND a.affiliate_granted_by_sub IS NULL AS waiting,
       ${TRY_NUMBER} AS try_number
     FROM signup_request s JOIN member_account a ON a.sub = s.sub
     WHERE s.sub = $1 AND s.reopened_at IS NULL${lock ? ' FOR UPDATE OF s' : ''}`,
    [sub],
  );
  return rows[0];
}

/** Whether the check answered and did not confirm the details; chapterGroup is null while OFFICER_VERIFY is off. */
function notConfirmed(row: OpenSignup, chapterGroup: string | null): boolean {
  if (row.verification === 'not_found' || row.verification === 'duplicate_claim' || row.verification === 'email_mismatch') return true;
  // On the invite route the first name must match too, and no approver may approve without it (local-group.ts).
  return (
    chapterGroup !== null &&
    row.route === 'invite' &&
    row.verification === 'verified_local' &&
    row.first_name_matched === false &&
    groupStanding({ verification: row.verification, localGroup: row.local_group }, chapterGroup) !== 'guest'
  );
}

/** What the owner of a waiting sign-up is told of its check; undefined when there is nothing to say. */
export function signupTryOf(row: OpenSignup | undefined, chapterGroup: string | null): SignupTry | undefined {
  if (row === undefined || row.decision !== 'pending' || !row.waiting) return undefined;
  if (row.verification === 'error') return create(SignupTrySchema, { state: SignupTryState.COULD_NOT_COMPLETE });
  if (!notConfirmed(row, chapterGroup)) return undefined;
  const triesLeft = MAX_TRIES - row.try_number;
  if (triesLeft <= 0) return create(SignupTrySchema, { state: SignupTryState.NO_TRIES_LEFT });
  return create(SignupTrySchema, { state: SignupTryState.NOT_CONFIRMED, requestId: row.id, triesLeft });
}

/** Whether `retryOf` names the person's own open sign-up, and it may be replaced now. */
export function replaceable(row: OpenSignup | undefined, retryOf: string, chapterGroup: string | null): row is OpenSignup {
  const now = signupTryOf(row, chapterGroup);
  return now?.state === SignupTryState.NOT_CONFIRMED && now.requestId === retryOf;
}

/** Closes the open sign-up (locked, replaceable) and deletes its account. False when the account no longer waits on it. */
export async function closeTry(client: TxClient, sub: string, id: string): Promise<boolean> {
  // Two steps: 0027 releases the claim on each, and 0026 takes a reopening on a rejection only.
  await client.query(`UPDATE signup_request SET decision = 'rejected', decided_at = now(), decided_by_sub = $2 WHERE id = $1`, [id, RETRY_ACTOR]);
  await client.query(`UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE id = $1`, [id, RETRY_ACTOR]);
  const { rowCount } = await client.query(`UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = $1 AND status = 'pending'`, [sub]);
  if (rowCount !== 1) return false;
  await client.query(`DELETE FROM member_account WHERE sub = $1`, [sub]);
  // Its own word, not a rejection's: no officer decided anything.
  await recordAudit(client, RETRY_CALLER, { action: 'retry_close', subjectKind: 'signup_request', subjectId: id, fromState: 'pending', toState: 'retried' });
  await recordAudit(client, RETRY_CALLER, { action: 'retry_close', subjectKind: 'member_account', subjectId: sub, fromState: 'pending' });
  return true;
}
