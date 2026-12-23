// ============================================================================
// OFFICER_VERIFY on: a sign-up the membership check has not answered.
// For its first day it waits: no approver approves it by hand. After that an
// approver may, on their own word (confirmed_warning), and an answer that comes
// later is kept here (0048 signup_late_check) and shown to the approvers until
// one of them has seen it. It changes neither the sign-up nor the account: what
// an account may read, and whether its officer tools open, stay as they were.
// ============================================================================
import type { TxClient } from '../db/tx.js';

/** Whether the check may still be expected to answer; for signup_request aliased `s`. By the database's clock, as created_at is. */
export const AWAITING_CHECK = `(s.verification = 'unchecked' AND s.decision = 'pending' AND s.created_at > now() - interval '24 hours')`;

export interface LateAnswer {
  outcome: string;
  /** Today, YYYY-MM-DD. */
  on: string;
  conflicting: string | null;
  firstNameMatched: boolean | null;
  localGroup: string | null;
}

/**
 * Keeps an answer for a sign-up approved without one. 'kept'; 'known' when this very answer is on file already
 * (the verifier sent it again); undefined when the sign-up is not one such: waiting, rejected, answered in time,
 * another answer on file, or its record erased since.
 */
export async function keepLateAnswer(client: TxClient, id: string, answer: LateAnswer): Promise<'kept' | 'known' | undefined> {
  // The row's lock: an erasure that came first has taken the number (0036), and one that comes after deletes what is kept here.
  const { rowCount } = await client.query(
    `SELECT 1 FROM signup_request WHERE id = $1 AND verification = 'unchecked' AND decision = 'approved' AND erased_at IS NULL AND membership_number IS NOT NULL FOR UPDATE`,
    [id],
  );
  if (rowCount !== 1) return undefined;
  const values = [id, answer.outcome, answer.conflicting, answer.firstNameMatched, answer.localGroup];
  const kept = await client.query(
    `INSERT INTO signup_late_check (request_id, outcome, conflicting_request_id, first_name_matched, local_group, reported_on) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (request_id) DO NOTHING`,
    [...values, answer.on],
  );
  if (kept.rowCount === 1) return 'kept';
  const same = await client.query(
    `SELECT 1 FROM signup_late_check WHERE request_id = $1 AND outcome = $2 AND conflicting_request_id IS NOT DISTINCT FROM $3::uuid
       AND first_name_matched IS NOT DISTINCT FROM $4::boolean AND local_group IS NOT DISTINCT FROM $5::text`,
    values,
  );
  return same.rowCount === 1 ? 'known' : undefined;
}
