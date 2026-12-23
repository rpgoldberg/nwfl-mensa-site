// ============================================================================
// The questions put to the membership check (0052 signup_check). Each time
// ListPendingVerifications gives a sign-up out it is a question with an id, and
// an answer names that id. Listed again unanswered and unchanged, a question
// keeps its id; a fresh check, or details changed since, are a new question.
//
// The open question of a sign-up is the one that carries a digest: of its id and
// the details that were given. It goes when the question is answered or replaced,
// and with the record (a trigger). It is compared here and shown nowhere: not in
// a log, an error or an audit row.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import type { TxClient } from '../db/tx.js';
import type { LateAnswer } from './late-check.js';

/** A sign-up's details as the membership verification service is given them. */
export interface Given {
  id: string;
  membership_number: string;
  last_name: string;
  /** Empty when it is not given out. */
  first_name: string;
  email: string;
}

export type Answer = Omit<LateAnswer, 'on'>;

const digestOf = (question: string, row: Given): string =>
  createHash('sha256').update(JSON.stringify([question, row.membership_number, row.last_name, row.first_name, row.email])).digest('hex');

/** Lists take turns, so that one question never gets two ids. To the end of the transaction. */
export const listInTurn = (client: TxClient): Promise<unknown> => client.query(`SELECT pg_advisory_xact_lock(hashtextextended('signup_check', 0))`);

/** The id of the question each of `rows` is, new where it is a new one. The caller holds listInTurn and a lock on the rows. */
export async function questionsFor(client: TxClient, rows: Given[]): Promise<Map<string, string>> {
  const { rows: open } = await client.query<{ id: string; request_id: string; digest: string; same: boolean }>(
    `SELECT c.id, c.request_id, c.digest, c.asked_at IS NOT DISTINCT FROM s.recheck_requested_at AS same
     FROM signup_check c JOIN signup_request s ON s.id = c.request_id WHERE c.request_id = ANY($1::uuid[]) AND c.digest IS NOT NULL`,
    [rows.map((row) => row.id)],
  );
  const ids = new Map<string, string>();
  for (const row of rows) {
    const now = open.find((question) => question.request_id === row.id);
    if (now !== undefined && now.same && now.digest === digestOf(now.id, row)) {
      ids.set(row.id, now.id);
      continue;
    }
    const id = randomUUID();
    if (now !== undefined) await client.query(`UPDATE signup_check SET digest = NULL WHERE id = $1`, [now.id]);
    await client.query(`INSERT INTO signup_check (id, request_id, asked_at, digest) SELECT $1, s.id, s.recheck_requested_at, $3 FROM signup_request s WHERE s.id = $2`, [
      id,
      row.id,
      digestOf(id, row),
    ]);
    ids.set(row.id, id);
  }
  return ids;
}

export type Named =
  /** Not a question about this sign-up. */
  | 'unknown'
  /** Answered already: with this answer, or with another. */
  | 'repeated'
  | 'answered'
  /** The newest one, about the sign-up's details as they are now. */
  | 'open'
  /** An earlier one: `first` the sign-up's first check, `fresh` a fresh one; or the sign-up is `over`: rejected, or its record gone. */
  | 'first'
  | 'fresh'
  | 'over';

/** What the question `id` is to the sign-up `requestId`. Locks the sign-up, whose row says whether the question still stands. */
export async function questionNamed(client: TxClient, id: string, requestId: string, answer: Answer, firstNameGiven: boolean): Promise<Named> {
  const { rows: signups } = await client.query<Given & { over: boolean }>(
    `SELECT id, membership_number, last_name, CASE WHEN $2::boolean THEN coalesce(first_name, '') ELSE '' END AS first_name, email,
       decision = 'rejected' OR reopened_at IS NOT NULL OR erased_at IS NOT NULL OR membership_number IS NULL AS over
     FROM signup_request WHERE id = $1 FOR UPDATE`,
    [requestId, firstNameGiven],
  );
  const { rows } = await client.query<{ digest: string | null; fresh: boolean; answered: boolean; same: boolean; current: boolean }>(
    `SELECT c.digest, c.asked_at IS NOT NULL AS fresh, c.outcome IS NOT NULL AS answered,
       c.outcome IS NOT DISTINCT FROM $3 AND c.conflicting_request_id IS NOT DISTINCT FROM $4::uuid
         AND c.first_name_matched IS NOT DISTINCT FROM $5::boolean AND c.local_group IS NOT DISTINCT FROM $6::text AS same,
       c.asked_at IS NOT DISTINCT FROM s.recheck_requested_at AS current
     FROM signup_check c JOIN signup_request s ON s.id = c.request_id WHERE c.id = $1 AND c.request_id = $2`,
    [id, requestId, answer.outcome, answer.conflicting, answer.firstNameMatched, answer.localGroup],
  );
  const [signup, question] = [signups[0], rows[0]];
  if (signup === undefined || question === undefined) return 'unknown';
  if (question.answered) return question.same ? 'repeated' : 'answered';
  if (signup.over) return 'over';
  if (question.current && question.digest === digestOf(id, signup)) return 'open';
  return question.fresh ? 'fresh' : 'first';
}

/** Which question an answer closes: the one it names, or, from a service that names none, the sign-up's first or its fresh one. */
export type Closes = { id: string } | 'first' | 'fresh';

/** Keeps the answer with its question, which is then closed. Nothing when no question is open there. */
export async function closeQuestion(client: TxClient, requestId: string, closes: Closes, answer: Answer): Promise<void> {
  const which = typeof closes === 'object' ? 'id = $6' : `$6::uuid IS NULL AND ${closes === 'first' ? 'asked_at IS NULL' : 'asked_at IS NOT NULL AND digest IS NOT NULL'}`;
  await client.query(
    `UPDATE signup_check SET digest = NULL, answered_at = now(), outcome = $2, conflicting_request_id = $3, first_name_matched = $4, local_group = $5
     WHERE request_id = $1 AND outcome IS NULL AND ${which}`,
    [requestId, answer.outcome, answer.conflicting, answer.firstNameMatched, answer.localGroup, typeof closes === 'object' ? closes.id : null],
  );
}
