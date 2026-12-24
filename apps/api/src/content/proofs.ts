// ============================================================================
// NEWS-RENDER R5a: the Editor's proof (ContentService BuildProof, GetProof,
// ReadProof). The Editor or the Admin only (item 20), never a copy wider than
// the caller's own: the Admin outside the members group builds and reads the
// public copy only.
//
// BuildProof builds the copy's issue-render/1 input here, through the lens
// (render/proof.ts), and queues it for the worker (0040 render_job and its
// payload); the worker renders it through the render sidecar. One proof per
// copy is built at a time: while one is queued, it is given back instead.
// Each new job is audited as proof_request; the worker's finish audits the
// render itself (item 21).
//
// S5: a proof holds what waits for approval, so it is only ever read here, by
// the Editor or the Admin, streamed (ReadProof) and audited as proof_read
// before a byte is given; the web answers it private, no-store. It is never a
// stored_file, so never an edition's public_pdf_file_id, and ReadFile and the
// documents path cannot reach it.
//
// A21.5: a finished proof of a FROZEN edition is given only while the redaction as
// it is now would build the same one; else GetProof says it is out of date
// and ReadProof refuses it, and lets its bytes go (A23 N-4): it is built again.
// A23 N-3: BuildProof gives back a proof still being built only when it was
// built from the copy as it is now; else it queues a new one (the older one is
// superseded at the worker's next claim, 0041).
//
// NEWS-RENDER R5b-1: the same GetProof and ReadProof read a stored FINAL by
// its job (render/finals.ts): the Editor and the Admin read both copies (never
// one wider than their own); an officer who reads the members copy reads the
// members final; nobody else reads either, and the public final is read by
// the Editor and the Admin alone until R5b-2's Publish. Each read is audited
// as final_read before a byte is given. A final today's redaction would change
// is WITHHELD (FAILED_PRECONDITION) until the keeper's new one is made
// (content/finals.ts); only the worker's finish lets its bytes go.
// ============================================================================
import { randomUUID } from 'node:crypto';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { rolesOf } from '../auth/roles.js';
import { dbError } from '../db/errors.js';
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { calendarSource } from '../events/service.js';
import type { MessageInitShape } from '@bufbuild/protobuf';
import type { ContentService, ReadProofResponseSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import type { ExportAudience } from '../newsletter/content-json.js';
import { exportAudienceOf } from '../newsletter/export.js';
import { FrameError } from '../pdf/engine-protocol.js';
import type { StructuredLogger } from '../platform/logger.js';
import { type ImageReader, NO_PICTURE_STORE } from '../render/issue-input.js';
import { frozenFingerprint, isFrozen, proofOf } from '../render/proof.js';
import { planFinals, queueFinals } from '../render/finals.js';
import { MAX_PROOF_BYTES, type ProofRow, isAgain, latestFinals, outOfDate, proofMessage, proofPdf, proofRow, queuedProofs } from '../render/proof-jobs.js';
import { encodeRenderRequest } from '../render/protocol.js';
import { CHUNK_BYTES } from './files.js';
import { EDITION_SELECT, type EditionRow, requireEditor } from './editions.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** R5b-2 fix round 1: the "now" given to render_job_let_go for a stale sign-off copy: no input hashes to all zeros. */
const STALE = Buffer.alloc(32);
type Part = MessageInitShape<typeof ReadProofResponseSchema>;

const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const notFound = (): ConnectError => new ConnectError('proof not found', Code.NotFound);
const denied = (): ConnectError => new ConnectError('not permitted', Code.PermissionDenied);

/** The Editor or the Admin, for a copy no wider than their own. */
function mayHave(caller: Caller, audience: ExportAudience): void {
  requireEditor(caller);
  if (audience === 'members' && caller.audience === 'public') throw denied();
}

/** R5b-1: an officer who reads the members copy (the members final's other readers). */
const readsMembersCopy = (caller: Caller): boolean => caller.kind === 'user' && rolesOf(caller).officer && caller.audience !== 'public';

/** Who may ask for a job at all: the Editor, the Admin, or an officer (for the members final only, checked on the job). */
function mayAsk(caller: Caller): void {
  if (readsMembersCopy(caller) || signer(caller)) return;
  requireEditor(caller);
}

/** R5b-2 (A26 S6): a signer who reads the members copy: the Member at Large, the President or an officer. */
const signer = (caller: Caller): boolean =>
  caller.kind === 'user' && caller.audience !== 'public' && ['nwfl-office-member-at-large', 'nwfl-office-president', 'nwfl-officers'].some((group) => caller.groups.includes(group));

/**
 * Who may read this job: a proof as mayHave says; the members final also an officer who reads the members copy; a
 * sign-off proof (R5b-2) also a signer who reads the members copy.
 */
function mayRead(caller: Caller, row: ProofRow): void {
  if (row.kind === 'final' && row.audience === 'members' && readsMembersCopy(caller)) return;
  if (row.kind === 'signoff' && signer(caller)) return;
  mayHave(caller, row.audience);
}

export function proofHandlers(deps: { db: Db; logger: StructuredLogger; readImage?: ImageReader }): Partial<ServiceImpl<typeof ContentService>> {
  const { db } = deps;
  const calendar = calendarSource(db, deps.logger);
  const callerIn = (ctx: HandlerContext): Caller => callerOf(ctx.values);

  /** The caller's job of this edition: who may ask first, then the ids, then the job, its kind and its copy. */
  const job = async (caller: Caller, editionId: string, jobId: string): Promise<ProofRow> => {
    mayAsk(caller);
    if (!UUID.test(editionId) || !UUID.test(jobId)) throw invalid('edition_id and job_id are ids');
    const row = await proofRow(db, editionId, jobId);
    if (row === undefined) throw notFound();
    mayRead(caller, row);
    return row;
  };

  const editionOf = async (id: string): Promise<EditionRow | undefined> => (await db.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0];
  /** A21.5: whether this proof or final is of a frozen edition that today's redaction would print otherwise. */
  const isOld = async (edition: EditionRow, row: ProofRow): Promise<boolean> => (await outOfDate(db, calendar, edition, [row])).has(row.id);
  /** The fingerprint the job's copy has now, when the job is out of date by it; else undefined. */
  const frozenFingerprintOf = async (edition: EditionRow, row: ProofRow): Promise<Buffer | undefined> => {
    if (!isFrozen(edition)) return undefined;
    const now = await frozenFingerprint(db, calendar, edition, row.audience);
    return row.input_sha256.equals(now) ? undefined : now;
  };

  return {
    buildProof: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      const audience = exportAudienceOf(request.audience);
      if (audience === undefined) throw invalid('audience must be MEMBERS or PUBLIC');
      mayHave(caller, audience);
      if (!UUID.test(request.editionId)) throw invalid('edition_id is not an id');
      const edition = await editionOf(request.editionId);
      if (edition === undefined) throw new ConnectError('edition not found', Code.NotFound);
      const proof = await proofOf({ db, calendar, readImage: deps.readImage ?? NO_PICTURE_STORE }, edition, audience);
      // A23 N-3: a proof still being built is given back only when it was built from the copy as it is now.
      const current = (rows: readonly ProofRow[]): ProofRow | undefined => rows.find((row) => row.input_sha256.equals(proof.sha256));
      const waiting = current(await queuedProofs(db, edition.id, audience));
      if (waiting !== undefined) return { job: proofMessage(waiting) };
      try {
        encodeRenderRequest({ issue: proof.input, creationSeconds: proof.creationSeconds, images: proof.images });
      } catch (error) {
        if (error instanceof FrameError) throw new ConnectError('the issue is too large to build a proof of', Code.FailedPrecondition);
        throw error;
      }
      const id = randomUUID();
      try {
        const row = await inTransaction(db, async (client) => {
          // One proof per copy at a time: the edition's row is the lock (the freeze takes it too).
          await client.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [edition.id]);
          const already = current(await queuedProofs(client, edition.id, audience));
          if (already !== undefined) return already;
          await client.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256) VALUES ($1, $2, 'proof', $3, $4)`, [id, edition.id, audience, proof.sha256]);
          await client.query(`INSERT INTO render_payload (job_id, input, creation_seconds, image_ids, images, warnings) VALUES ($1, $2, $3, $4, $5, $6)`, [
            id,
            JSON.stringify(proof.input),
            proof.creationSeconds,
            proof.images.map((image) => image.id),
            proof.images.map((image) => Buffer.from(image.bytes)),
            JSON.stringify(proof.notes),
          ]);
          await recordAudit(client, caller, { action: 'proof_request', subjectKind: 'edition', subjectId: edition.id, payload: { job: id, audience } });
          return (await proofRow(client, edition.id, id)) as ProofRow;
        });
        return { job: proofMessage(row) };
      } catch (error) {
        throw dbError(error);
      }
    },

    // Fix round 1 (B-3): the Editor or the Admin asks for the finals again, for the copies they read: each copy whose
    // final does not stand is queued (past the cap of tries), under the edition's row, and the asking is audited.
    remakeFinals: async (request, ctx) => {
      const caller = callerIn(ctx);
      requireEditor(caller);
      if (!UUID.test(request.editionId)) throw invalid('edition_id is not an id');
      const edition = await editionOf(request.editionId);
      if (edition === undefined) throw new ConnectError('edition not found', Code.NotFound);
      if (!isFrozen(edition)) throw new ConnectError('the edition is not frozen: it has no final PDFs yet', Code.FailedPrecondition);
      const copies: ExportAudience[] = caller.audience === 'public' ? ['public'] : ['members', 'public'];
      const plan = await planFinals({ db, calendar, readImage: deps.readImage ?? NO_PICTURE_STORE }, edition);
      if (plan === undefined) throw new ConnectError('the edition was frozen before its contents were kept: it has no final PDFs', Code.FailedPrecondition);
      try {
        return await inTransaction(db, async (client) => {
          await client.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [edition.id]);
          const kept = await queueFinals(client, plan, { now: new Date(), asked: copies, copies });
          await recordAudit(client, caller, { action: 'finals_remake', subjectKind: 'edition', subjectId: edition.id, payload: { audiences: kept.queued } });
          // The answer is read before the change is made: nothing after it can fail and say that nothing was asked.
          return { finals: await latestFinals(client, calendarSource(client, deps.logger), edition, copies) };
        });
      } catch (error) {
        throw dbError(error);
      }
    },

    getProof: async (request, ctx) => {
      const row = await job(callerIn(ctx), request.editionId, request.jobId);
      // A job's edition always exists (a foreign key).
      const old = await isOld((await editionOf(row.edition_id)) as EditionRow, row);
      return { job: proofMessage(row, old, old || (await isAgain(db, row))) };
    },

    async *readProof(request, ctx): AsyncGenerator<Part> {
      const caller = callerIn(ctx);
      const row = await job(caller, request.editionId, request.jobId);
      const pdf = await proofPdf(db, row.id, MAX_PROOF_BYTES);
      const edition = (await editionOf(row.edition_id)) as EditionRow;
      const final = row.kind === 'final';
      // Checked with the bytes in hand, last before they are given. Out of date: a proof's bytes are let go (A23 N-4), and
      // it is withheld (a final until the keeper's new one is made; a proof until it is built again), and says so
      // even once its bytes are gone.
      // R5b-2 fix rounds 1-2 (B-1, N-5, RS-1): a stale sign-off copy is refused to everyone; its bytes go only once its
      // edition is frozen (render_job_let_go decides), so an open issue's copy reads again once it is current.
      if (row.kind === 'signoff' && row.status === 'done' && (await isOld(edition, row))) {
        if (pdf !== undefined) await db.query(`SELECT render_job_let_go($1, $2)`, [row.id, STALE]);
        throw new ConnectError('this sign-off copy is out of date: the issue changed since it was made', Code.FailedPrecondition);
      }
      const now = row.status === 'done' && row.kind !== 'signoff' ? await frozenFingerprintOf(edition, row) : undefined;
      if (now !== undefined) {
        // A23 N-4: an out-of-date proof's bytes go now; a final's never by a read (fix round 1, B-2: the worker's finish).
        if (!final && pdf !== undefined) await db.query(`SELECT render_job_let_go($1, $2)`, [row.id, now]);
        throw new ConnectError(final ? 'this final PDF is out of date: it is being made again' : 'this proof is out of date: build it again', Code.FailedPrecondition);
      }
      if (pdf === undefined) throw notFound();
      // Recorded before a byte is given: a read that cannot be audited is not given.
      await inTransaction(db, (client) =>
        recordAudit(client, caller, { action: final ? 'final_read' : 'proof_read', subjectKind: 'edition', subjectId: row.edition_id, payload: { job: row.id, audience: row.audience } }),
      );
      yield { part: { case: 'head', value: { filename: `${final ? 'final' : 'proof'}-${edition.slug}-${row.audience}.pdf`, sizeBytes: BigInt(pdf.length) } } };
      for (let at = 0; at < pdf.length; at += CHUNK_BYTES) {
        ctx.signal.throwIfAborted();
        yield { part: { case: 'chunk', value: pdf.subarray(at, at + CHUNK_BYTES) } };
      }
    },
  };
}

