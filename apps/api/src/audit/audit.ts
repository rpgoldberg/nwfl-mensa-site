// ============================================================================
// One audit row per workflow step (R25, P18), written in the same transaction
// as the step. audit_event is append-only; the database numbers and times each
// row (0007). The row names the actor by subject and carries the actor's nwfl-
// groups as they were, the trace id of the call, and the subject. Bodies never
// go here (R15), and the payload CHECK refuses membership inputs.
//
// recordRefusal keeps at most MAX_REFUSALS_PER_HOUR a person and hour; the
// access log has a line for every call.
// ============================================================================
import { trace } from '@opentelemetry/api';
import type { Caller } from '../auth/caller.js';
import type { TxClient } from '../db/tx.js';

export interface AuditRecord {
  action: string;
  subjectKind: string;
  subjectId: string;
  itemId?: string | null;
  versionId?: string | null;
  contentHash?: Buffer | null;
  fromState?: string | null;
  toState?: string | null;
  note?: string | null;
  payload?: Record<string, unknown>;
  actingOfficeId?: string | null;
}

const ACTOR_KIND = { user: 'user', agent: 'agent', verifier: 'verifier', linkcheck: 'linkcheck', anonymous: 'system' } as const;

/** The active span's trace id for an audit row, or null. Also passed to the redaction functions (0013). */
export function traceId(): string | null {
  const context = trace.getActiveSpan()?.spanContext();
  return context !== undefined && /^[0-9a-f]{32}$/.test(context.traceId) && !/^0+$/.test(context.traceId) ? context.traceId : null;
}

export async function recordAudit(client: TxClient, caller: Caller, record: AuditRecord): Promise<void> {
  await client.query(
    `INSERT INTO audit_event (trace_id, actor_kind, actor_sub, acting_office_id, actor_groups, action, subject_kind, subject_id,
       item_id, version_id, content_hash, from_state, to_state, note, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      traceId(),
      ACTOR_KIND[caller.kind],
      caller.subject,
      record.actingOfficeId ?? null,
      [...caller.groups],
      record.action,
      record.subjectKind,
      record.subjectId,
      record.itemId ?? null,
      record.versionId ?? null,
      record.contentHash ?? null,
      record.fromState ?? null,
      record.toState ?? null,
      record.note ?? null,
      JSON.stringify(record.payload ?? {}),
    ],
  );
}

/** The refused sign-offs kept of one person in an hour. */
export const MAX_REFUSALS_PER_HOUR = 20;

/** One refused sign-off, in a transaction of its own; past the hour's limit nothing is written. */
export async function recordRefusal(client: TxClient, caller: Caller, record: Omit<AuditRecord, 'action'>): Promise<void> {
  // One at a time for each person, so calls sent together cannot each find room for one more.
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('signoff_refused:' || $1))`, [caller.subject]);
  // The words of audit_event_signoff_refused's own condition (0046), so the count reads that index.
  const { rows } = await client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_event WHERE action = 'signoff_refused' AND actor_sub = $1 AND at > now() - interval '1 hour'`,
    [caller.subject],
  );
  if ((rows[0]?.n ?? 0) >= MAX_REFUSALS_PER_HOUR) return;
  await recordAudit(client, caller, { ...record, action: 'signoff_refused' });
}
