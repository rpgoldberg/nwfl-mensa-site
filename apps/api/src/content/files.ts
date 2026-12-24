// ============================================================================
// ContentService.ReadFile and GetFileHead: a PDF's bytes, and what names them, as the caller's audience
// may have them. The audience comes from the verified caller (auth/caller.ts).
//
// A file is served only when its owner is: the live version of a published
// item the audience may see (the published reads' rule, readable.ts), not
// hidden from it by the lens, or a published edition's issue PDF. Then
// pdf/store.ts decides the bytes: the current redacted copy, or the original
// only when every one of the audience's cells is "show"; never a stale copy.
//
// Two answers besides the bytes: "not ready" (the copy is still being made)
// and NOT_FOUND "file not found", given alike for a missing file, a withheld
// one (hidden, refused, another audience's, unpublished) and one over the cap.
//
// NEWS-RENDER R5b-2 (A26 S7, S8): a stored FINAL (render_job.file_id) is
// served only once its edition is published and it is the edition's hosted
// copy: the public final (public_pdf_file_id) to anyone, the members final
// (members_pdf_file_id) to a reader of the members copy. Any other final is
// "file not found". A hosted final today's lens (under its sign-off) would
// print otherwise is "not ready": it is being made again (A21.5).
// ============================================================================
import { createHash } from 'node:crypto';
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect';
import { type Audience, callerOf } from '../auth/caller.js';
import type { Db } from '../db/pool.js';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { FileAudience, type GetFileHeadResponseSchema, type ReadFileResponseSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import { loadLens } from '../redaction/lens.js';
import { subjectKey } from '../redaction/render.js';
import { readHash, rightHash } from '../pdf/copy-hash.js';
import { type HeadResult, type ReadResult, headPdf, inputsFor, inputsForFiles, readPdf } from '../pdf/store.js';
import { calendarSource } from '../events/service.js';
import { type StructuredLogger, createStructuredLogger } from '../platform/logger.js';
import { proofPdf } from '../render/proof-jobs.js';
import { frozenFingerprint } from '../render/proof.js';
import { EDITION_SELECT, type EditionRow } from './editions.js';
import { itemHidden } from './redact.js';
import { readable } from './readable.js';

type Query = Pick<Db, 'query'>;

/** R11: the most a file read serves. */
export const MAX_SERVED_BYTES = 10 * 1024 * 1024;
/** Each streamed chunk, well under the web's 4 MiB message cap. */
export const CHUNK_BYTES = 64 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_NAME = 80;

/** A file's download name: the title in lower-case ASCII letters, digits and hyphens, else the id; ends in .pdf. */
export function fileName(title: string | null, id: string): string {
  const base = (title ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_NAME)
    .replace(/^-+|-+$/g, '');
  return `${base === '' ? id : base}.pdf`;
}

/** The file's title as this audience sees it, or null when the audience may not have the file. */
export async function servableFile(db: Query, fileId: string, audience: Audience): Promise<{ title: string | null } | null> {
  const file = (await servableFiles(db, [fileId], audience)).get(fileId);
  return file === undefined ? null : { title: file.title() };
}

/**
 * servableFile, for several files at once, in the statements one file takes (ARCH-SCALE); a file the audience may not have
 * is not in the map. A title is put through the lens only when it is asked for: a search checks some hundred files and
 * names ten, and reading a title for every mark on an issue is most of the work.
 */
export async function servableFiles(db: Query, fileIds: readonly string[], audience: Audience): Promise<Map<string, { title: () => string | null }>> {
  const { rows } = await db.query<{ file_id: string; item_id: string | null; version_id: string | null; title: string | null; on_behalf_of: string | null; edition_title: string | null }>(
    `SELECT f.id AS file_id, i.id AS item_id, v.id AS version_id, v.title, v.on_behalf_of, e.title AS edition_title
     FROM stored_file f
     LEFT JOIN content_version v ON v.id = f.version_id
     LEFT JOIN content_item i ON i.live_version_id = v.id AND i.state = 'published' AND ${readable(audience)}
     LEFT JOIN edition e ON e.id = f.edition_id AND e.status = 'published'
     WHERE f.id = ANY($1::uuid[]) AND f.mime_type = 'application/pdf' AND (i.id IS NOT NULL OR e.id IS NOT NULL)`,
    [[...new Set(fileIds)]],
  );
  const named = (ids: ReadonlyArray<string | null>): string[] => [...new Set(ids.filter((id) => id !== null))];
  const lens = await loadLens(db, audience, { items: named(rows.map((row) => row.item_id)), versions: named(rows.map((row) => row.version_id)) }, { uniform: true });
  const out = new Map<string, { title: () => string | null }>();
  for (const row of rows) {
    if (row.item_id === null) out.set(row.file_id, { title: () => row.edition_title });
    else if (!itemHidden({ id: row.item_id, on_behalf_of: row.on_behalf_of }, row.version_id as string, lens)) {
      const subject = subjectKey('content_item', row.item_id);
      out.set(row.file_id, { title: () => lens.text(row.title as string, [subject]) });
    }
  }
  return out;
}

/**
 * LINKS L4 (link-target.ts): what this audience is served for the file now (pdf/store.ts inputsFor):
 * nothing (no stored original, not this audience's, or hidden by a mark), the original, or a copy, by
 * its key and the passages it withholds. Here, as files.ts is the content side's one way into the store.
 */
export type ServedInputs = { kind: 'none' } | { kind: 'original' } | { kind: 'copy'; hash: Buffer; quotes: readonly string[] };

export async function servedInputs(db: Query, fileId: string, audience: Audience): Promise<ServedInputs> {
  const inputs = await inputsFor(db, fileId, audience);
  if (inputs === null || inputs.kind === 'hidden') return { kind: 'none' };
  if (inputs.kind === 'original') return inputs;
  return { kind: 'copy', hash: inputs.hash, quotes: inputs.request.quotes };
}

/** The key of the copy this audience is served for each file now, for the files it is served a copy of (servedInputs, several at once). */
export async function servedCopies(db: Query, fileIds: readonly string[], audience: Audience): Promise<Map<string, Buffer>> {
  const inputs = await inputsForFiles(db, fileIds, audience);
  return new Map([...inputs].flatMap(([id, given]) => (given.kind === 'copy' ? [[id, given.hash] as const] : [])));
}

export interface FileDeps {
  db: Db;
  logger?: StructuredLogger;
  /** Seams for the unit tests. */
  find?: typeof servableFile;
  read?: (db: Db, fileId: string, audience: string) => Promise<ReadResult>;
  /** R5b-2: the hosted finals' seam (none in the unit tests that stand in for the store). */
  hosted?: typeof hostedFinal;
  /** The same for GetFileHead. */
  headOf?: (db: Db, fileId: string, audience: string) => Promise<HeadResult>;
  hostedHead?: typeof hostedFinalHead;
}

type Part = MessageInitShape<typeof ReadFileResponseSchema>;

const notFound = (): ConnectError => new ConnectError('file not found', Code.NotFound);

type HostedNone = { kind: 'none' } | { kind: 'withheld' } | { kind: 'not_ready' };
/** recorded: the final's hash as its row has it. */
export type Hosted = HostedNone | { kind: 'pdf'; pdf: Uint8Array; title: string; recorded?: Buffer };
export type HostedHead = HostedNone | { kind: 'pdf'; jobId: string; size: number; sha256: Buffer; title: string };

/**
 * R5b-2: what a stored final gives this audience, with none of it read: 'none' when the file is no final; 'withheld' (answered
 * as missing) unless its edition is published and it is the hosted copy this audience may have, still kept and within the cap;
 * 'not_ready' when it is out of date.
 */
export async function hostedFinalHead(db: Db, fileId: string, audience: Audience, logger?: StructuredLogger): Promise<HostedHead> {
  const row = (
    await db.query<{ job_id: string; edition_id: string; copy: string; input_sha256: Buffer; status: string; hosted_public: boolean; hosted_members: boolean; size: number | null; sha256: Buffer | null }>(
      `SELECT j.id AS job_id, e.id AS edition_id, j.audience AS copy, j.input_sha256, e.status, j.sha256,
              CASE WHEN j.status = 'done' THEN octet_length(p.pdf) END AS size,
              e.public_pdf_file_id IS NOT DISTINCT FROM f.id AS hosted_public, e.members_pdf_file_id IS NOT DISTINCT FROM f.id AS hosted_members
         FROM stored_file f JOIN render_job j ON j.file_id = f.id JOIN render_payload p ON p.job_id = j.id JOIN edition e ON e.id = f.edition_id
        WHERE f.id = $1 AND j.kind = 'final'`,
      [fileId],
    )
  ).rows[0];
  if (row === undefined) return { kind: 'none' };
  const mayHave = row.copy === 'public' ? row.hosted_public : row.hosted_members && audience !== 'public';
  if (row.status !== 'published' || !mayHave) return { kind: 'withheld' };
  if (row.size === null || row.sha256 === null || row.size > MAX_SERVED_BYTES) return { kind: 'withheld' };
  const edition = (await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [row.edition_id])).rows[0] as EditionRow;
  const calendar = calendarSource(db, logger ?? createStructuredLogger({ sink: () => {} }));
  if (!row.input_sha256.equals(await frozenFingerprint(db, calendar, edition, row.copy as 'members' | 'public'))) return { kind: 'not_ready' };
  return { kind: 'pdf', jobId: row.job_id, size: row.size, sha256: row.sha256, title: edition.title };
}

/** The same, with the final's bytes: read last, once all else says they may be. */
export async function hostedFinal(db: Db, fileId: string, audience: Audience, logger?: StructuredLogger): Promise<Hosted> {
  const head = await hostedFinalHead(db, fileId, audience, logger);
  if (head.kind !== 'pdf') return head;
  const pdf = await proofPdf(db, head.jobId, MAX_SERVED_BYTES);
  return pdf === undefined ? { kind: 'withheld' } : { kind: 'pdf', pdf, title: head.title, recorded: head.sha256 };
}

const AUDIENCE: Record<Audience, FileAudience> = { public: FileAudience.PUBLIC, members: FileAudience.MEMBERS, officers: FileAudience.OFFICERS };
const sha256Of = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
const headPart = (file: { size: number; sha256: Uint8Array }, filename: string, audience: Audience) => ({
  filename,
  mimeType: 'application/pdf',
  sizeBytes: BigInt(file.size),
  sha256: Uint8Array.from(file.sha256),
  audience: AUDIENCE[audience],
});

export function fileHandlers(deps: FileDeps): {
  readFile: (request: { fileId: string }, ctx: HandlerContext) => AsyncGenerator<Part>;
  getFileHead: (request: { fileId: string }, ctx: HandlerContext) => Promise<MessageInitShape<typeof GetFileHeadResponseSchema>>;
} {
  const find = deps.find ?? servableFile;
  const headOf = deps.headOf ?? ((db: Db, fileId: string, audience: string) => headPdf(db, fileId, audience, MAX_SERVED_BYTES, deps.logger));
  const read = deps.read ?? ((db: Db, fileId: string, audience: string) => readPdf(db, fileId, audience, MAX_SERVED_BYTES));
  return {
    async *readFile(request, ctx): AsyncGenerator<Part> {
      const audience = callerOf(ctx.values).audience;
      if (!UUID.test(request.fileId)) throw notFound();
      const hosted = await (deps.hosted ?? hostedFinal)(deps.db, request.fileId, audience, deps.logger);
      if (hosted.kind === 'withheld') throw notFound();
      if (hosted.kind === 'not_ready') {
        yield { part: { case: 'notReady', value: {} } };
        return;
      }
      if (hosted.kind === 'pdf') {
        const sha256 = sha256Of(hosted.pdf);
        if (hosted.recorded !== undefined) readHash(request.fileId, hosted.recorded, sha256, deps.logger);
        yield* stream(hosted.pdf, sha256, fileName(hosted.title, request.fileId), audience, ctx);
        return;
      }
      const file = await find(deps.db, request.fileId, audience);
      if (file === null) throw notFound();
      const result = await read(deps.db, request.fileId, audience);
      if (result.kind === 'not_ready') {
        yield { part: { case: 'notReady', value: {} } };
        return;
      }
      if (result.kind !== 'pdf') throw notFound();
      const sha256 = sha256Of(result.pdf);
      const of = result.copy ?? result.recorded;
      if (of !== undefined) readHash(request.fileId, of, sha256, deps.logger);
      yield* stream(result.pdf, sha256, fileName(file.title, request.fileId), audience, ctx);
    },
    // Step for step as readFile, with the heads of what it reads.
    async getFileHead(request, ctx) {
      const audience = callerOf(ctx.values).audience;
      if (!UUID.test(request.fileId)) throw notFound();
      const hosted = await (deps.hostedHead ?? hostedFinalHead)(deps.db, request.fileId, audience, deps.logger);
      if (hosted.kind === 'withheld') throw notFound();
      if (hosted.kind === 'not_ready') return { answer: { case: 'notReady', value: {} } };
      if (hosted.kind === 'pdf') return { answer: { case: 'head', value: headPart({ size: hosted.size, sha256: rightHash(request.fileId, hosted.sha256) }, fileName(hosted.title, request.fileId), audience) } };
      const file = await find(deps.db, request.fileId, audience);
      if (file === null) throw notFound();
      const result = await headOf(deps.db, request.fileId, audience);
      if (result.kind === 'not_ready') return { answer: { case: 'notReady', value: {} } };
      if (result.kind !== 'pdf') throw notFound();
      return { answer: { case: 'head', value: headPart({ size: result.size, sha256: rightHash(request.fileId, result.sha256) }, fileName(file.title, request.fileId), audience) } };
    },
  };
}

/** The head, then the chunks; a file over the cap is not served. */
// eslint-disable-next-line @typescript-eslint/require-await -- a generator the handlers delegate to (yield*).
async function* stream(pdf: Uint8Array, sha256: Buffer, filename: string, audience: Audience, ctx: HandlerContext): AsyncGenerator<Part> {
  if (pdf.length > MAX_SERVED_BYTES) throw notFound();
  yield { part: { case: 'head', value: headPart({ size: pdf.length, sha256 }, filename, audience) } };
  for (let at = 0; at < pdf.length; at += CHUNK_BYTES) {
    // A cancelled call, or the server's drain deadline, stops the stream between chunks.
    ctx.signal.throwIfAborted();
    yield { part: { case: 'chunk', value: pdf.subarray(at, at + CHUNK_BYTES) } };
  }
}
