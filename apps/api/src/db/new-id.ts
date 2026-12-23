// ============================================================================
// new_id: a form that makes something carries the id of what it makes, from the
// page that holds it (SaveOccurrence, SaveSeries, CreateItem). Sent twice, it
// makes one: the second send writes nothing and gives what is stored.
//
// The id is the new row's id and nothing else. An id in use is given back only
// to the person who made that row with it (its `create` audit row); for every
// other id in use the answer is one and the same.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type { Caller } from '../auth/caller.js';
import { rolesOf } from '../auth/roles.js';
import type { TxClient } from './tx.js';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Made = 'event_occurrence' | 'event_series' | 'content_item';

/** The id a request gives its new row; null when it gives none. */
export function newIdOf(value: string): string | null {
  if (value === '') return null;
  if (!V4.test(value)) throw new ConnectError('new_id is not a version 4 id', Code.InvalidArgument);
  return value;
}

const inUse = (): ConnectError => new ConnectError('this form cannot be sent again: open the page again and start from there', Code.FailedPrecondition);

/**
 * Whether the caller made a `kind` with this id before; refused when anything else has it: also one of theirs that was
 * stopped or taken down, or that belongs to an office they do not hold now. Sends with one id take turns until the
 * transaction ends, so the answer still holds when the row is written.
 */
export async function madeBefore(client: TxClient, caller: Caller, kind: Made, id: string): Promise<boolean> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('new_id:' || $1::text, 0))`, [id]);
  // A statement of its own: it reads what the lock waited for.
  const { rows } = await client.query<{ kind: string; gone: boolean; office: string | null; own: boolean }>(
    `SELECT t.kind, t.gone, o.slug AS office,
       EXISTS (SELECT 1 FROM audit_event a WHERE a.subject_kind = t.kind AND a.subject_id = $1::uuid::text AND a.action = 'create' AND a.actor_kind = 'user' AND a.actor_sub = $2) AS own
     FROM (SELECT 'event_occurrence' AS kind, false AS gone, coalesce(s.host_office_id, e.owner_office_id) AS office_id FROM event_occurrence e LEFT JOIN event_series s ON s.id = e.series_id WHERE e.id = $1::uuid
           UNION ALL SELECT 'event_series', NOT active, host_office_id FROM event_series WHERE id = $1::uuid
           UNION ALL SELECT 'content_item', state = 'withdrawn', office_id FROM content_item WHERE id = $1::uuid) t
     LEFT JOIN office o ON o.id = t.office_id`,
    [id, caller.subject],
  );
  const [row, another] = rows;
  if (row === undefined) return false;
  const { admin, offices } = rolesOf(caller);
  if (another !== undefined || row.kind !== kind || row.gone || !row.own || !(admin || (row.office !== null && offices.includes(row.office)))) throw inUse();
  return true;
}
