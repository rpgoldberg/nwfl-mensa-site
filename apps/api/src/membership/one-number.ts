// ============================================================================
// At most one approved person holds a membership number (0050: a unique index,
// zeros in front left out). The service looks first and says it in words; the
// index holds the rule when two decisions are written at once.
//
// A decision that approves somebody locks every open sign-up on the number
// first, in the order of their ids, so two such decisions never wait for each
// other. Then: one of the others is approved: refused, until that account is
// removed or its number corrected. Others wait: they are rejected in the same
// step, which the approver says (reject_other_claims), or it is refused.
// Nobody decides a claim on a number they claim or hold themselves.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type { TxClient } from '../db/tx.js';

/** As the index compares them: zeros in front are left out. */
export const isSameNumber = (a: string, b: string): boolean => a.replace(/^0+/, '') === b.replace(/^0+/, '');

const sameNumber = (a: string, b: string): string => `ltrim(${a}.membership_number, '0') = ltrim(${b}.membership_number, '0')`;
/** Whether `c` is another person's open sign-up on the number of the sign-up `s`. */
export const SAME_NUMBER = `(c.sub <> s.sub AND c.decision IN ('pending', 'approved') AND c.erased_at IS NULL AND ${sameNumber('c', 's')})`;
/** Whether one of those is approved. */
export const NUMBER_HELD = `EXISTS (SELECT 1 FROM signup_request c WHERE ${SAME_NUMBER} AND c.decision = 'approved')`;

export interface OtherClaim {
  id: string;
  sub: string;
  decision: string;
}

const TAKEN = 'another member holds this membership number: that account is removed or its number corrected first';
const OTHERS_WAIT = 'others wait for approval on this membership number: approve with reject_other_claims, on the sign-up as it is listed now, or reject them first';
const OWN_NUMBER = 'no one decides a claim on their own membership number';
/** 0050's index, by name: a violation of any other constraint is not this rule's. */
const INDEX = 'signup_request_one_number';

/**
 * Locks the sign-ups of `by` (one by its id, or all of a person's by their subject) and every other open one on the
 * numbers they hold open, by id, and answers the others. Taken before any other lock of the decision. Not FOR UPDATE: a
 * report that names an earlier sign-up holds it by its key, and the two would wait for each other.
 */
export async function lockClaims(client: TxClient, by: { id: string } | { sub: string }): Promise<OtherClaim[]> {
  const [own, open, value] = 'id' in by ? ['c.id = $1::uuid', 's.id = $1::uuid', by.id] : ['c.sub = $1', `s.sub = $1 AND s.decision IN ('pending', 'approved')`, by.sub];
  const { rows } = await client.query<OtherClaim & { other: boolean }>(
    `SELECT c.id, c.sub, c.decision, NOT (${own}) AS other FROM signup_request c
      WHERE ${own} OR EXISTS (SELECT 1 FROM signup_request s WHERE ${open} AND ${SAME_NUMBER}) ORDER BY c.id FOR NO KEY UPDATE OF c`,
    [value],
  );
  return rows.filter((row) => row.other).map(({ id, sub, decision }) => ({ id, sub, decision }));
}

/** No one decides a claim on a number they claim or hold themselves. */
export function requireNotOwnNumber(others: readonly OtherClaim[], caller: string | null): void {
  if (others.some((other) => other.sub === caller)) throw new ConnectError(OWN_NUMBER, Code.PermissionDenied);
}

/** Refuses an approval while another holds the number, or while others wait on it and are not rejected with it (`reject`). */
export function requireNumberFree(others: readonly OtherClaim[], reject: boolean): void {
  if (others.some((other) => other.decision === 'approved')) throw new ConnectError(TAKEN, Code.FailedPrecondition);
  if (others.length > 0 && !reject) throw new ConnectError(OTHERS_WAIT, Code.FailedPrecondition);
}

/** Whether the database refused by this rule: its trigger and its index both name the index. */
export const isNumberHeld = (error: unknown): boolean => typeof error === 'object' && error !== null && (error as { constraint?: unknown }).constraint === INDEX;

/** The refusal of the rule where the database gave it (two decisions at once), in the service's own words; any other error as it is. */
export const numberError = (error: unknown): unknown => (isNumberHeld(error) ? new ConnectError(TAKEN, Code.FailedPrecondition) : error);

/**
 * Approves by the check's own report, unless another person holds the number: then nothing more is written and the
 * report stands. The savepoint is for one approved at the same moment, which only the index sees.
 */
export async function approveIfFree(client: TxClient, id: string, approve: () => Promise<void>): Promise<void> {
  const { rows } = await client.query<{ taken: boolean }>(`SELECT ${NUMBER_HELD} AS taken FROM signup_request s WHERE s.id = $1`, [id]);
  if (rows[0]?.taken !== false) return;
  await client.query('SAVEPOINT one_number');
  try {
    await approve();
  } catch (error) {
    if (!isNumberHeld(error)) throw error;
    await client.query('ROLLBACK TO SAVEPOINT one_number');
  }
}
