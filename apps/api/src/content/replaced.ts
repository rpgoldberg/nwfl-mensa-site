// ============================================================================
// An issue the loader set aside (LOAD-REVISE): when a bundle replaces a loaded
// issue's files (load/load.ts), the item that held them is withdrawn for good
// (one an officer took down already is set aside the same way, by a row of its own)
// and a new item takes its slug. Nothing brings the old one back: restore,
// save, mark ready, approve and publish all refuse it (workflow.ts).
//
// Decided from the audit row of that withdrawal, by its actor. audit_event is
// append-only for every role (0004), so the record cannot be changed or taken
// away afterwards; the loader withdraws an item for no other reason, and a
// user token naming a system: subject is refused at the gate (auth/caller.ts).
// Never from the slug, which the app role can change.
// ============================================================================
import type { Db } from '../db/pool.js';

/** The writer, approver and storer of every loaded issue, and who withdraws one it replaces. */
export const LOADER = 'system:issue-loader';
export const REPLACED = 'This issue was replaced by a newer copy.';

/** The slug the item had until the loader set it aside; undefined for any other item. */
export async function setAside(db: Pick<Db, 'query'>, itemId: string): Promise<{ slug: string } | undefined> {
  const { rows } = await db.query<{ slug: string }>(
    `SELECT payload ->> 'slug' AS slug FROM audit_event
      WHERE subject_kind = 'content_item' AND subject_id = $1 AND action = 'withdraw' AND actor_kind = 'system' AND actor_sub = $2 ORDER BY id LIMIT 1`,
    [itemId, LOADER],
  );
  return rows[0];
}
