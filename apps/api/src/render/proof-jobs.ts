// ============================================================================
// NEWS-RENDER R5a: proof jobs as the API reads them back (render_job and its
// payload's warnings, 0040): GetProof, the issue page's list, and the read.
// A finished proof of a frozen edition is given only while today's redaction
// would still build the same one (A21.5, outOfDate).
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { EditionRow } from '../content/editions.js';
import type { Db } from '../db/pool.js';
import { Audience } from '../gen/nwfl/mensa/v1/common_pb.js';
import { type ProofJob, ProofJobSchema, ProofStatus } from '../gen/nwfl/mensa/v1/content_pb.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import type { CalendarReader } from '../newsletter/export.js';
import { frozenFingerprint, isFrozen } from './proof.js';

type Queryable = Pick<Db, 'query'>;

export interface ProofRow {
  id: string;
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

const SELECT = `SELECT j.id, j.edition_id, j.audience, j.status, j.pages, j.size_bytes, j.refusal, j.input_sha256, j.created_at, j.finished_at, p.warnings, p.pdf IS NOT NULL AS kept
  FROM render_job j JOIN render_payload p ON p.job_id = j.id`;

const STATUS = { queued: ProofStatus.QUEUED, done: ProofStatus.DONE, refused: ProofStatus.REFUSED } as const;

/** Whether each of these proofs of `edition` is finished, kept, and not what its frozen copy prints now; none is while the edition is open. */
export async function outOfDate(db: Queryable, calendar: CalendarReader, edition: EditionRow, rows: readonly ProofRow[]): Promise<ReadonlySet<string>> {
  const old = new Set<string>();
  if (!isFrozen(edition)) return old;
  const finished = rows.filter((row) => row.kept);
  for (const audience of new Set(finished.map((row) => row.audience))) {
    const now = await frozenFingerprint(db, calendar, edition, audience);
    for (const row of finished) if (row.audience === audience && !row.input_sha256.equals(now)) old.add(row.id);
  }
  return old;
}

export function proofMessage(row: ProofRow, old = false): ProofJob {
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
    createdAt: timestampFromDate(row.created_at),
    ...(row.finished_at === null ? {} : { finishedAt: timestampFromDate(row.finished_at) }),
  });
}

/** One proof job of the edition, or undefined. */
export async function proofRow(db: Queryable, editionId: string, jobId: string): Promise<ProofRow | undefined> {
  return (await db.query<ProofRow>(`${SELECT} WHERE j.id = $1 AND j.edition_id = $2 AND j.kind = 'proof'`, [jobId, editionId])).rows[0];
}

/** The proof of this copy still being built, if there is one. */
export async function queuedProof(db: Queryable, editionId: string, audience: ExportAudience): Promise<ProofRow | undefined> {
  return (await db.query<ProofRow>(`${SELECT} WHERE j.edition_id = $1 AND j.audience = $2 AND j.kind = 'proof' AND j.status = 'queued' ORDER BY j.created_at DESC, j.id LIMIT 1`, [editionId, audience]))
    .rows[0];
}

/** The newest proofs of these copies, newest first, at most 6. */
export async function latestProofs(db: Queryable, calendar: CalendarReader, edition: EditionRow, audiences: readonly ExportAudience[]): Promise<ProofJob[]> {
  const { rows } = await db.query<ProofRow>(`${SELECT} WHERE j.edition_id = $1 AND j.audience = ANY($2::text[]) AND j.kind = 'proof' ORDER BY j.created_at DESC, j.id DESC LIMIT 6`, [
    edition.id,
    audiences,
  ]);
  const old = await outOfDate(db, calendar, edition, rows);
  return rows.map((row) => proofMessage(row, old.has(row.id)));
}

/** A done proof's PDF, when it is still kept. */
export async function proofPdf(db: Queryable, jobId: string): Promise<Buffer | undefined> {
  const { rows } = await db.query<{ pdf: Buffer | null }>(`SELECT p.pdf FROM render_payload p JOIN render_job j ON j.id = p.job_id WHERE p.job_id = $1 AND j.status = 'done'`, [jobId]);
  return rows[0]?.pdf ?? undefined;
}
