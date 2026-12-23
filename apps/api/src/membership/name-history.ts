// ============================================================================
// NAME-HISTORY: the names a member's profile held before each
// change (0047 member_name_history). The database writes them itself, in the
// transaction of the change, and erases them with the person's record; here they
// are only read, for the Admin and the Membership Officer (service.ts GetMember,
// ListSignupRecords), and counted, for the day's limit.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Db } from '../db/pool.js';
import type { TxClient } from '../db/tx.js';
import { ZONE } from '../events/zone.js';
import { type EarlierName, EarlierNameSchema } from '../gen/nwfl/mensa/v1/membership_pb.js';

/** The most name changes a person makes in one day of the group's own calendar. */
export const MAX_NAME_CHANGES = 5;

/**
 * Refuses a change past the day's limit. The caller holds the sign-up's row lock, so changes sent at once are
 * counted one after another.
 */
export async function requireChangeLeft(client: TxClient, sub: string): Promise<void> {
  const { rows } = await client.query<{ made: number }>(
    `SELECT count(*)::int AS made FROM member_name_history WHERE sub = $1 AND (changed_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`,
    [sub, ZONE],
  );
  if ((rows[0] as { made: number }).made >= MAX_NAME_CHANGES) throw new ConnectError(`a name is changed at most ${MAX_NAME_CHANGES} times a day`, Code.ResourceExhausted);
}

/**
 * For an earlier name `h` of the sign-up `c`: one the check still confirms. The newest answer about a name counts, so not
 * one that was left again unconfirmed, nor the name on file.
 */
export const STILL_CONFIRMED = `h.confirmed AND (h.first_name, h.last_name) IS DISTINCT FROM (c.first_name, c.last_name)
  AND NOT EXISTS (SELECT 1 FROM member_name_history n WHERE n.sub = h.sub AND n.id > h.id AND n.first_name = h.first_name AND n.last_name = h.last_name)`;

/** Each person's earlier names, newest first, by subject. */
export async function earlierNamesOf(client: Pick<Db, 'query'> | TxClient, subs: readonly string[]): Promise<Map<string, EarlierName[]>> {
  const { rows } = await (client as TxClient).query<{ sub: string; first_name: string; last_name: string; confirmed: boolean; changed_at: Date }>(
    `SELECT sub, coalesce(first_name, '') AS first_name, coalesce(last_name, '') AS last_name, confirmed, changed_at FROM member_name_history WHERE sub = ANY($1::text[]) ORDER BY id DESC`,
    [subs],
  );
  const names = new Map<string, EarlierName[]>();
  for (const row of rows) {
    const name = create(EarlierNameSchema, {
      firstName: row.first_name,
      lastName: row.last_name,
      confirmedByCheck: row.confirmed,
      changedAt: timestampFromDate(row.changed_at),
    });
    names.set(row.sub, [...(names.get(row.sub) ?? []), name]);
  }
  return names;
}
