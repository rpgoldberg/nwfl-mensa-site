// ============================================================================
// OFFICER_VERIFY on: a sign-up the membership check has not answered.
// For its first day it waits: no approver approves it by hand. After that an
// approver may, on their own word (confirmed_warning), and an answer that comes
// later is kept here (0048 signup_late_check) and shown to the approvers until
// one of them has seen it. It changes neither the sign-up nor the account: what
// an account may read, and whether its officer tools open, stay as they were.
// A name changed since the approval is not the one the check was asked about:
// the approvers are told so (which name it was is GetMember's to say).
// ============================================================================
import type { TxClient } from '../db/tx.js';

/** Whether the check may still be expected to answer; for signup_request aliased `s`. By the database's clock, as created_at is. */
export const AWAITING_CHECK = `(s.verification = 'unchecked' AND s.decision = 'pending' AND s.created_at > now() - interval '24 hours')`;

/**
 * Joins, as `o`, the names an approved sign-up `s` held when it was approved, where they were changed since: those the
 * check was asked about (a waiting sign-up's names do not change, 0028). No row: the names on file are still the same ones.
 */
export const ASKED_ABOUT = `LEFT JOIN LATERAL (SELECT h.id, h.first_name, h.last_name FROM member_name_history h WHERE h.sub = s.sub AND h.changed_at >= s.decided_at ORDER BY h.id LIMIT 1) o ON true`;
/** Whether the names on file are others than those. */
export const NAME_CHANGED = `(o.id IS NOT NULL AND (o.first_name, o.last_name) IS DISTINCT FROM (s.first_name, s.last_name))`;

/** The audit rows of the sign-up whose id is `id` (SQL). Their ids are in the order the calls that wrote them were let through. */
const audited = (id: string, action: string): string => `audit_event e WHERE e.subject_kind = 'signup_request' AND e.subject_id = ${id}::text AND e.action = '${action}'`;

/**
 * Whether the checker was given the sign-up since a fresh check was asked for: only then can an answer belong to that
 * one. The list writes its audit row in the transaction it reads the sign-ups in, before it answers, and asking writes
 * its own, so a listing that holds the question has the higher id.
 */
export const givenSinceAsked = (id: string): string =>
  `EXISTS (SELECT 1 FROM ${audited(id, 'verification_listed')} AND e.id > coalesce((SELECT max(e.id) FROM ${audited(id, 'recheck_requested')}), 0))`;

/**
 * The names the first question to the checker was about, while its answer may still come: the sign-up was given to the
 * checker and approved by hand without an answer, none is kept as a late one, and no fresh check was answered since. An
 * answer names the sign-up and not the question, so until then a fresh check asks about these names only. The caller
 * holds the row's lock. First name null: a sign-up from before it was asked for.
 */
export async function openQuestion(client: TxClient, id: string): Promise<{ first: string | null; last: string | null } | undefined> {
  const { rows } = await client.query<{ first: string | null; last: string | null }>(
    `SELECT CASE WHEN o.id IS NULL THEN s.first_name ELSE o.first_name END AS first, CASE WHEN o.id IS NULL THEN s.last_name ELSE o.last_name END AS last
     FROM signup_request s ${ASKED_ABOUT}
     WHERE s.id = $1 AND s.verification = 'unchecked' AND s.decision = 'approved' AND NOT EXISTS (SELECT 1 FROM signup_late_check l WHERE l.request_id = s.id)
       AND EXISTS (SELECT 1 FROM ${audited('s.id', 'verification_listed')}) AND NOT EXISTS (SELECT 1 FROM ${audited('s.id', 'recheck_report')})`,
    [id],
  );
  return rows[0];
}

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
