// ============================================================================
// NEWS-RENDER R5a: proof jobs as the API reads them back (render_job and its
// payload's warnings, 0040): GetProof, the issue page's list, and the read.
// A finished proof of a frozen edition is given only while today's redaction
// would still build the same one (A21.5, outOfDate).
//
// R5b-1: a final (kind 'final', render/finals.ts) is read the same way, by
// its job: the newest of each copy is listed (latestFinals), and a stored one
// that today's redaction would change is WITHHELD exactly as an out-of-date
// proof is (outOfDate), until the keeper's new one is made ("again").
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { EditionRow } from '../content/editions.js';
import { inTurn, readBytes } from '../db/bytes.js';
import type { Db } from '../db/pool.js';
import { type TxClient, inSnapshot } from '../db/tx.js';
import { Audience } from '../gen/nwfl/mensa/v1/common_pb.js';
import { type ProofJob, ProofJobSchema, ProofStatus, ProofWarningSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import type { CalendarReader } from '../newsletter/export.js';
import { MAX_FINAL_TRIES, triesOf } from './finals.js';
import { issueInputHashes } from './issue-input.js';
import { frozenFingerprint, isFrozen } from './proof.js';

type Queryable = Pick<Db, 'query'>;

export interface ProofRow {
  id: string;
  kind: 'proof' | 'final' | 'signoff';
  edition_id: string;
  audience: ExportAudience;
  status: 'queued' | 'done' | 'refused';
  pages: number | null;
  size_bytes: number | null;
  refusal: string | null;
  created_at: Date;
  finished_at: Date | null;
  warnings: Array<{ code: string; count: number; detail?: string }>;
  kept: boolean;
  input_sha256: Buffer;
}

const SELECT = `SELECT j.id, j.kind, j.edition_id, j.audience, j.status, j.pages, j.size_bytes, j.refusal, j.input_sha256, j.created_at, j.finished_at, p.warnings, p.pdf IS NOT NULL AS kept
  FROM render_job j JOIN render_payload p ON p.job_id = j.id`;

const STATUS = { queued: ProofStatus.QUEUED, done: ProofStatus.DONE, refused: ProofStatus.REFUSED } as const;

/** Whether each of these proofs or finals of `edition`, once made, is not what its frozen copy prints now; none is while the edition is open. */
export async function outOfDate(db: Queryable, calendar: CalendarReader, edition: EditionRow, rows: readonly ProofRow[]): Promise<ReadonlySet<string>> {
  const old = new Set<string>();
  // R5b-2 fix round 1 (B-1): a sign-off copy is out of date once its edition is frozen (the finals take over), or while
  // open once its input is not the issue's pair now: whatever a mark, a policy or an edit changed since it was made.
  const signoffs = rows.filter((row) => row.kind === 'signoff' && row.status === 'done');
  if (signoffs.length > 0) {
    const pair = isFrozen(edition) ? undefined : await issueInputHashes(db, calendar, edition, 'frozen');
    for (const row of signoffs) if (pair === undefined || !row.input_sha256.equals(pair[row.audience])) old.add(row.id);
  }
  if (!isFrozen(edition)) return old;
  // Every one made: one whose bytes were let go for being out of date (A23 N-4) still says why.
  const finished = rows.filter((row) => row.status === 'done' && row.kind !== 'signoff');
  for (const audience of new Set(finished.map((row) => row.audience))) {
    const now = await frozenFingerprint(db, calendar, edition, audience);
    for (const row of finished) if (row.audience === audience && !row.input_sha256.equals(now)) old.add(row.id);
  }
  return old;
}

export function proofMessage(row: ProofRow, old = false, again = false): ProofJob {
  return create(ProofJobSchema, {
    id: row.id,
    editionId: row.edition_id,
    audience: row.audience === 'members' ? Audience.MEMBERS : Audience.PUBLIC,
    status: STATUS[row.status],
    pages: row.pages ?? 0,
    sizeBytes: BigInt(row.size_bytes ?? 0),
    refusal: row.refusal ?? '',
    warnings: row.warnings.map((w) => ({ code: w.code, count: w.count, detail: w.detail ?? '' })),
    kept: row.kept && !old,
    outOfDate: old,
    final: row.kind === 'final',
    again,
    createdAt: timestampFromDate(row.created_at),
    ...(row.finished_at === null ? {} : { finishedAt: timestampFromDate(row.finished_at) }),
  });
}

/** One proof or final job of the edition, or undefined. */
export async function proofRow(db: Queryable, editionId: string, jobId: string): Promise<ProofRow | undefined> {
  return (await db.query<ProofRow>(`${SELECT} WHERE j.id = $1 AND j.edition_id = $2`, [jobId, editionId])).rows[0];
}

/** The proofs of this copy still being built, newest first (A23 N-3: the caller gives back only one built from today's input). */
export async function queuedProofs(db: Queryable, editionId: string, audience: ExportAudience): Promise<ProofRow[]> {
  return (await db.query<ProofRow>(`${SELECT} WHERE j.edition_id = $1 AND j.audience = $2 AND j.kind = 'proof' AND j.status = 'queued' ORDER BY j.created_at DESC, j.id`, [editionId, audience])).rows;
}

/** How many finals of this one's copy and input were made since the newest one asked for (render/finals.ts triesOf). */
async function triesFor(db: Queryable, row: ProofRow): Promise<number> {
  const { rows } = await db.query<{ input_sha256: Buffer; asked: boolean }>(
    `SELECT input_sha256, asked FROM render_job WHERE edition_id = $1 AND audience = $2 AND kind = 'final' ORDER BY created_at DESC, id DESC`,
    [row.edition_id, row.audience],
  );
  return triesOf(rows, row.input_sha256);
}

/** Whether a final replaces an earlier one of its copy: one made (done) before it. */
export async function isAgain(db: Queryable, row: ProofRow): Promise<boolean> {
  if (row.kind !== 'final') return false;
  const { rows } = await db.query(`SELECT 1 FROM render_job WHERE edition_id = $1 AND audience = $2 AND kind = 'final' AND status = 'done' AND created_at < $3 LIMIT 1`, [
    row.edition_id,
    row.audience,
    row.created_at,
  ]);
  return rows.length > 0;
}

/** R5b-1: the newest final of each of these copies (in this order), withheld where today's redaction would change it. */
export async function latestFinals(db: Queryable, calendar: CalendarReader, edition: EditionRow, audiences: readonly ExportAudience[]): Promise<ProofJob[]> {
  const rows: ProofRow[] = [];
  for (const audience of audiences) {
    const newest = (await db.query<ProofRow>(`${SELECT} WHERE j.edition_id = $1 AND j.audience = $2 AND j.kind = 'final' ORDER BY j.created_at DESC, j.id DESC LIMIT 1`, [edition.id, audience])).rows[0];
    if (newest !== undefined) rows.push(newest);
  }
  const old = await outOfDate(db, calendar, edition, rows);
  const out: ProofJob[] = [];
  for (const row of rows) {
    const message = proofMessage(row, old.has(row.id), old.has(row.id) || (await isAgain(db, row)));
    // Fix round 1 (B-3): a copy the site gave up on for this input says so, by code and count, until it is asked again.
    const tries = row.status === 'refused' ? await triesFor(db, row) : 0;
    if (tries >= MAX_FINAL_TRIES) message.warnings.push(create(ProofWarningSchema, { code: 'final-tries-spent', count: tries }));
    out.push(message);
  }
  return out;
}

/** The newest proofs of these copies, newest first, at most 6 (never a final). */
export async function latestProofs(db: Queryable, calendar: CalendarReader, edition: EditionRow, audiences: readonly ExportAudience[]): Promise<ProofJob[]> {
  const { rows } = await db.query<ProofRow>(`${SELECT} WHERE j.edition_id = $1 AND j.audience = ANY($2::text[]) AND j.kind = 'proof' ORDER BY j.created_at DESC, j.id DESC LIMIT 6`, [
    edition.id,
    audiences,
  ]);
  const old = await outOfDate(db, calendar, edition, rows);
  return rows.map((row) => proofMessage(row, old.has(row.id)));
}

/** The most of a proof that is read: what the renderer may give (typst.ts DEFAULT_LIMITS). */
export const MAX_PROOF_BYTES = 20 * 1024 * 1024;

/** A done job's PDF, when it is still kept and at most `maxBytes` long. */
export function proofPdf(db: Db, jobId: string, maxBytes: number): Promise<Uint8Array | undefined> {
  const read = async (tx: TxClient): Promise<Uint8Array | undefined> => {
    const { rows } = await tx.query<{ size: number | null }>(`SELECT octet_length(p.pdf) AS size FROM render_payload p JOIN render_job j ON j.id = p.job_id WHERE p.job_id = $1 AND j.status = 'done'`, [jobId]);
    const size = rows[0]?.size ?? undefined;
    if (size === undefined || size > maxBytes) return undefined;
    return readBytes(tx, size, `SELECT substring(pdf FROM $1 FOR $2) AS piece FROM render_payload WHERE job_id = $3`, [jobId]);
  };
  return inTurn(() => inSnapshot(db, read));
}
