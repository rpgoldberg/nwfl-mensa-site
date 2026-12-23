// ============================================================================
// A person whose account ended signs up again with the same sign-in
// (SubmitSignup; GetMyAccount may_sign_up_again).
//
// Who: a member or affiliate whose account was removed or whose record was
// erased, and somebody not approved whose record was erased since. Any other
// rejection is an officer's to reopen.
//
// The earlier sign-up is closed as a reopened one is, by AGAIN_ACTOR (0051), and
// the account waits again with nothing of its earlier standing. The new sign-up
// is a row of its own: its details, its check and its three tries. An approver
// always decides it, never the check alone.
//
// A return is membership only. A returned person's officer tools stay off until
// the Admin gives them back; the sign-in's groups are managed elsewhere (0051
// officer_tools_hold; auth/caller.ts).
//
// Only the sign-in's id links the two. What was erased stays erased; an approver
// sees the dates and the decisions (EarlierAccount), as they are still on file.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, SYSTEM_SUBJECT } from '../auth/caller.js';
import type { Db } from '../db/pool.js';
import type { TxClient } from '../db/tx.js';
import { type EarlierAccount, EarlierAccountSchema } from '../gen/nwfl/mensa/v1/membership_pb.js';

/** Who closes the earlier sign-up; no token can carry it (auth/caller.ts). 0051 knows it by name. */
const AGAIN_ACTOR = `${SYSTEM_SUBJECT}sign-up-again`;
const ACTION = 'sign_up_again';

/** Whether a sign-up is closed because its person signed up again. For signup_request aliased `s`. */
export const CAME_BACK = `(s.reopened_by_sub IS NOT DISTINCT FROM '${AGAIN_ACTOR}')`;
/** For member_account `a`: it ended, and no sign-up of the person is open but one that ended with it. */
const ENDED = `a.status = 'removed' AND NOT EXISTS (SELECT 1 FROM signup_request s WHERE s.sub = a.sub AND s.reopened_at IS NULL
  AND NOT (s.decision = 'approved' OR (s.decision = 'rejected' AND s.erased_at IS NOT NULL)))`;

export async function maySignUpAgain(db: Pick<Db, 'query'>, sub: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM member_account a WHERE a.sub = $1 AND ${ENDED}`, [sub])).rows.length > 0;
}

/** Closes what ended and has the account wait again. False when the person may not, or no longer. */
export async function closeEnded(client: TxClient, caller: Caller, sub: string, route: string): Promise<boolean> {
  // Sign-ups before accounts, as an approval takes them.
  await client.query(`SELECT 1 FROM signup_request WHERE sub = $1 ORDER BY id FOR NO KEY UPDATE`, [sub]);
  await client.query(`SELECT 1 FROM member_account WHERE sub = $1 FOR UPDATE`, [sub]);
  // A statement of its own: it reads what the locks waited for.
  if ((await client.query(`SELECT 1 FROM member_account a WHERE a.sub = $1 AND ${ENDED}`, [sub])).rows.length === 0) return false;
  const { rows } = await client.query<{ id: string; decision: string }>(
    `UPDATE signup_request SET reopened_at = now(), reopened_by_sub = $2 WHERE sub = $1 AND reopened_at IS NULL RETURNING id, decision`,
    [sub, AGAIN_ACTOR],
  );
  for (const row of rows) await recordAudit(client, caller, { action: ACTION, subjectKind: 'signup_request', subjectId: row.id, fromState: row.decision, toState: 'closed' });
  await client.query(
    `UPDATE member_account SET status = 'pending', route = $2, approved_by_sub = NULL, approved_at = NULL, verified_on = NULL,
       affiliate_granted_by_sub = NULL, affiliate_granted_at = NULL, removed_at = NULL, updated_at = now() WHERE sub = $1`,
    [sub, route],
  );
  await recordAudit(client, caller, { action: ACTION, subjectKind: 'member_account', subjectId: sub, fromState: 'removed', toState: 'pending' });
  return true;
}

const accountAudit = (sub: string, action: string): string => `audit_event e WHERE e.subject_kind = 'member_account' AND e.subject_id = ${sub} AND e.action = '${action}'`;

/** Whether the person signed up again after an account of theirs ended. */
export async function signedUpAgain(client: TxClient, sub: string): Promise<boolean> {
  return (await client.query(`SELECT 1 FROM ${accountAudit('$1', ACTION)} LIMIT 1`, [sub])).rows.length > 0;
}

/**
 * Joins what is on file of sign-up `s`'s person from before they signed up again: when they did, as `g`; the end of their
 * last account, as `x` (the removal of somebody who still waited ended none); the approval that opened it, as `z`; and
 * the last sign-up that was not approved, as `r`.
 */
export const EARLIER_ACCOUNT = `LEFT JOIN LATERAL (SELECT e.id FROM ${accountAudit('s.sub', ACTION)} ORDER BY e.id DESC LIMIT 1) g ON true
  LEFT JOIN LATERAL (SELECT e.at FROM ${accountAudit('s.sub', 'remove')} AND e.id < g.id AND e.from_state IS DISTINCT FROM 'pending' ORDER BY e.id DESC LIMIT 1) x ON true
  ${(['approved', 'rejected'] as const)
    .map((decision) => `LEFT JOIN LATERAL (SELECT p.decided_at FROM signup_request p WHERE p.sub = s.sub AND p.reopened_by_sub = '${AGAIN_ACTOR}' AND p.decision = '${decision}' ORDER BY p.decided_at DESC LIMIT 1) ${decision === 'approved' ? 'z' : 'r'} ON g.id IS NOT NULL`)
    .join('\n  ')}`;
export const EARLIER_ACCOUNT_COLUMNS = `g.id IS NOT NULL AS came_again, x.at AS had_ended_at, z.decided_at AS had_decided_at, r.decided_at AS had_refused_at`;

export interface EarlierAccountRow {
  came_again: boolean;
  had_ended_at: Date | null;
  had_decided_at: Date | null;
  had_refused_at: Date | null;
}

export function earlierAccountOf(row: EarlierAccountRow): { earlierAccount?: EarlierAccount } {
  if (!row.came_again) return {};
  const { had_ended_at: ended, had_decided_at: decided, had_refused_at: refused } = row;
  return {
    earlierAccount: create(EarlierAccountSchema, {
      // No approval on file: the account was opened by a grant.
      approved: ended !== null || decided !== null,
      ...(decided !== null ? { decidedAt: timestampFromDate(decided) } : {}),
      ...(ended !== null ? { endedAt: timestampFromDate(ended) } : {}),
      ...(refused !== null && (ended === null || refused > ended) ? { notApprovedAt: timestampFromDate(refused) } : {}),
    }),
  };
}

const NOT_HELD = 'this person has no officer tools to give back';

/** Gives the officer tools back to the member whose approved sign-up `id` is, for this return. The database asks for the Admin's audit row. */
export async function liftHold(client: TxClient, caller: Caller, id: string, sub: string): Promise<void> {
  const { rows } = await client.query<{ stands: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM signup_request s JOIN member_account a ON a.sub = s.sub AND a.status IN ('member', 'affiliate', 'lapsed')
                     WHERE s.id = $2 AND s.decision = 'approved' AND s.reopened_at IS NULL) AS stands
     FROM officer_tools_hold h WHERE h.sub = $1 AND h.lifted_at IS NULL FOR UPDATE OF h`,
    [sub, id],
  );
  if (rows[0]?.stands !== true) throw new ConnectError(NOT_HELD, Code.FailedPrecondition);
  await recordAudit(client, caller, { action: 'give_officer_tools_back', subjectKind: 'member_account', subjectId: sub, fromState: 'held', toState: 'open' });
  await client.query(`UPDATE officer_tools_hold SET lifted_at = now(), lifted_by_sub = $2 WHERE sub = $1`, [sub, caller.subject]);
}
