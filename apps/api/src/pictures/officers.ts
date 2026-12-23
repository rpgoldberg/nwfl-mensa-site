// ============================================================================
// The officers' calls on a picture set's pictures. The set itself moves through
// ContentService's workflow (content/workflow.ts, set.ts).
//
//   AddPicture     the set's office, or the Admin. Whoever is neither the Admin nor
//                  holds an office is refused before anything is waited for, and
//                  only then does the call take a place. In three parts, so that no
//                  transaction waits for a sender: the checks and the picture's
//                  record under a new id; the file, passed on to the store as it
//                  comes (upload.ts); then, with the set locked again, the five
//                  copies recorded and the picture put at the end of the draft
//                  with every question open, for members only until said otherwise.
//                  When a part fails, the store is asked at once to delete what it
//                  may have kept. The record is left as it is: its id is spent, and
//                  the clearing takes it (picture_set_clear).
//                  The same file twice in a draft is refused, so sending again
//                  after a lost answer adds nothing twice.
//   GetPictureSet  officers, the Admin and the Webmaster, through their lens
//   SavePictureSet the set's office, or the Admin: the draft's pictures as they are
//                  to be, in order; the base the form opened must still be current
//
// Each edit opens the draft as SaveDraft does (openDraft): an approval is voided, a
// published set gets a new version. A caller from whom anything of the set is
// withheld may not edit it. The item's lock comes first, as everywhere.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { recordAudit } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireEditorReader, requireOffice, requireUser } from '../auth/roles.js';
import { STALE_BASE, type ItemRow, type VersionRow, addEditor, loadItem, loadItemAs, loadVersion, microsOf, notFound, openDraft, requireWholeView, timestampOfMicros } from '../content/workflow.js';
import { itemHidden } from '../content/redact.js';
import { CommitUnanswered } from '../db/checkout.js';
import { dbError } from '../db/errors.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { type PictureService, type PictureSetVersion, PictureSetVersionSchema } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { enterUpload } from '../grpc/picture-calls.js';
import { loadLens } from '../redaction/lens.js';
import { subjectKey } from '../redaction/render.js';
import { type EntryRow, FACT_COLUMNS, type PlaceRow, entryValues, factsMessage, placeMessage, placeOf } from './facts.js';
import type { ReaderDeps } from './reader.js';
import { PICTURE_SET, PROBLEM_WORDS } from './set.js';
import { StoreError, type StoreReason, type Stored } from './store.js';
import { incoming, uploadError } from './upload.js';

const MAX_PICTURES = 20;
const FULL = 'A set holds at most 20 pictures. Start another set for more.';
const invalid = (message: string): ConnectError => new ConnectError(message, Code.InvalidArgument);
const precondition = (message: string): ConnectError => new ConnectError(message, Code.FailedPrecondition);
const twice = (): ConnectError => new ConnectError('This picture is already in the set.', Code.AlreadyExists);

/** The set, locked, for a caller who may edit all of it. */
async function editable(client: TxClient, caller: Caller, itemId: string): Promise<{ item: ItemRow; base: VersionRow; onBehalfOf: boolean }> {
  const item = await loadItemAs(client, caller, itemId);
  if (item.kind !== PICTURE_SET) throw notFound();
  const { onBehalfOf } = requireOffice(caller, item.office_slug);
  const base = await loadVersion(client, (item.working_version_id ?? item.live_version_id) as string);
  await requireWholeView(client, caller, base, 'edit it');
  return { item, base, onBehalfOf };
}

/** Whether the version already shows this very file, and has room for one more. */
async function refuseTwiceOrFull(client: TxClient, versionId: string, sha256: Uint8Array): Promise<void> {
  const { rows } = await client.query<{ n: number; twice: boolean }>(
    `SELECT count(*)::int AS n, coalesce(bool_or(p.upload_sha256 = $2 AND p.removed_at IS NULL), false) AS twice FROM picture_entry e JOIN picture p ON p.id = e.picture_id WHERE e.version_id = $1`,
    [versionId, sha256],
  );
  if (rows[0]!.twice) throw twice();
  if (rows[0]!.n >= MAX_PICTURES) throw precondition(FULL);
}

/** A version's pictures as the caller reads them; undefined when their lens hides the set. `asked`: what is missing is said too. */
async function versionOf(client: TxClient, caller: Caller, itemId: string, versionId: string, asked: boolean): Promise<PictureSetVersion | undefined> {
  const lens = await loadLens(client, caller.audience, { items: [itemId], versions: [versionId] });
  if (itemHidden({ id: itemId, on_behalf_of: null }, versionId, lens)) return undefined;
  const text = (value: string): string => lens.text(value, [subjectKey('content_item', itemId)]);
  const { us, visibility } = (
    await client.query<{ us: string; visibility: string }>(`SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS us, visibility FROM content_version WHERE id = $1`, [versionId])
  ).rows[0]!;
  const { rows } = await client.query<EntryRow & { removed: boolean; width: number | null; height: number | null; places: PlaceRow[] }>(
    `SELECT e.*, to_char(e.taken_month, 'YYYY-MM-DD') AS taken_month, to_char(e.consent_on, 'YYYY-MM-DD') AS consent_on, p.removed_at IS NOT NULL AS removed, r.width, r.height,
            coalesce((SELECT jsonb_agg(jsonb_build_object('place', l.place, 'series_id', l.series_id) ORDER BY l.place, l.series_id) FROM picture_place l
                       WHERE l.version_id = e.version_id AND l.picture_id = e.picture_id), '[]') AS places
       FROM picture_entry e JOIN picture p ON p.id = e.picture_id LEFT JOIN picture_rendition r ON r.picture_id = e.picture_id AND r.rendition = 'jpeg_2048'
      WHERE e.version_id = $1 ORDER BY e.position`,
    [versionId],
  );
  const problems = asked ? (await client.query<{ picture_id: string | null; problem: string }>(`SELECT picture_id, problem FROM picture_set_problems($1, $2) ORDER BY problem`, [versionId, visibility])).rows : [];
  const lacks = (id: string | null): string[] => problems.filter((one) => one.picture_id === id).map((one) => PROBLEM_WORDS[one.problem] ?? 'Something is missing.');
  return create(PictureSetVersionSchema, {
    versionId,
    stamp: { updatedAt: timestampOfMicros(us) },
    problems: lacks(null),
    pictures: rows.map((row) => ({
      pictureId: row.picture_id,
      facts: factsMessage(row, text),
      places: row.places.map(placeMessage),
      width: row.width ?? 0,
      height: row.height ?? 0,
      removed: row.removed,
      problems: lacks(row.picture_id),
    })),
  });
}

/** How a put may end with the picture in the store all the same. The other reasons are the store's own word that it kept nothing of this one. */
const MAY_BE_KEPT: ReadonlySet<StoreReason> = new Set(['COPY_TOO_LARGE', 'WRONG_ANSWER', 'TIMED_OUT', 'LEFT', 'UNAVAILABLE']);

export function officerHandlers(deps: ReaderDeps) {
  const { db, logger, store } = deps;
  const tx = async <T>(fn: (client: TxClient) => Promise<T>): Promise<T> => {
    try {
      return await inTransaction(db, fn);
    } catch (error) {
      throw dbError(error);
    }
  };

  /** Takes a refused picture out of the store again. If the store cannot now, the record under its id, never stored, is what is left to find it by. */
  const unkeep = async (id: string): Promise<void> => {
    await store.delete(id).catch((error: unknown) => logger.warn({ picture_id: id, reason: StoreError.from(error).reason }, 'a refused picture may still be in the store'));
  };

  /** The five copies, and the picture at the end of the draft. Its errors are the database's own: the caller tells them apart. */
  const enter = (caller: Caller, itemId: string, id: string, sha256: Uint8Array, stored: Stored) =>
    inTransaction(db, async (client) => {
      const { item, base, onBehalfOf } = await editable(client, caller, itemId);
      const { version, from } = await openDraft(client, caller, item, base);
      await refuseTwiceOrFull(client, version.id, sha256);
      for (const copy of stored.copies) {
        await client.query(`INSERT INTO picture_rendition (picture_id, rendition, mime_type, width, height, size_bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [
          id,
          copy.rendition,
          copy.mimeType,
          copy.width,
          copy.height,
          copy.sizeBytes,
          copy.sha256,
        ]);
      }
      await client.query(`UPDATE picture SET stored_at = now(), pipeline_version = $2 WHERE id = $1`, [id, stored.pipelineVersion]);
      // The first free place after the last; the numbers are closed up first, as pictures taken out leave gaps.
      await client.query(`UPDATE picture_entry e SET position = o.at FROM (SELECT picture_id, row_number() OVER (ORDER BY position) AS at FROM picture_entry WHERE version_id = $1) o WHERE e.version_id = $1 AND e.picture_id = o.picture_id AND e.position <> o.at`, [version.id]);
      await client.query(
        `INSERT INTO picture_entry (version_id, picture_id, item_id, position, audience) SELECT $1, $2, $3, count(*) + 1, 'members' FROM picture_entry WHERE version_id = $1`,
        [version.id, id, item.id],
      );
      await touched(client, caller, item, version, { action: 'picture_added', subjectKind: 'picture', subjectId: id, from, payload: onBehalfOf ? { for_office: true } : {} });
      return (await versionOf(client, caller, item.id, version.id, true))!;
    });

  /** An edit's marks: who edited the version, when, and the audit row. */
  const touched = async (client: TxClient, caller: Caller, item: ItemRow, version: VersionRow, what: { action: string; subjectKind: string; subjectId: string; from: string; payload: Record<string, unknown> }): Promise<void> => {
    await addEditor(client, version.id, caller.subject as string);
    await client.query(`UPDATE content_version SET updated_at = clock_timestamp() WHERE id = $1`, [version.id]);
    await recordAudit(client, caller, {
      action: what.action,
      subjectKind: what.subjectKind,
      subjectId: what.subjectId,
      itemId: item.id,
      versionId: version.id,
      fromState: what.from,
      toState: 'draft',
      actingOfficeId: item.office_id,
      payload: what.payload,
    });
  };

  return {
    addPicture: async (requests, ctx) => {
      const caller = callerOf(ctx.values);
      const roles = requireUser(caller);
      if (!roles.admin && roles.offices.length === 0) throw roles.officer || roles.webmaster ? new ConnectError('not permitted', Code.PermissionDenied) : notFound();
      enterUpload(ctx.values, caller.subject as string);
      const { head, chunks, problem } = await incoming(requests);
      const id = randomUUID();
      await tx(async (client) => {
        const { item, base } = await editable(client, caller, head.itemId);
        await refuseTwiceOrFull(client, base.id, head.sha256);
        await client.query(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, $3, $4, $5)`, [id, item.id, head.sha256, head.sizeBytes.toString(), caller.subject]);
      });
      let stored: Stored;
      try {
        stored = await store.put({ id, sizeBytes: Number(head.sizeBytes), sha256: Buffer.from(head.sha256) }, chunks, ctx.signal);
      } catch (error) {
        const refused = StoreError.from(error);
        // The sender's own fault is not the store's.
        const ours = problem();
        // A connection that breaks looks like a file that ends too early, until the call is marked as over a moment later.
        if (ours !== undefined) await pause(50, undefined, { signal: ctx.signal }).catch(() => undefined);
        const left = ctx.signal.aborted || ours?.code === Code.Canceled;
        const reason = left ? 'SENDER_LEFT' : ours === undefined ? refused.reason : 'SENDER_WRONG';
        logger.info({ picture_id: id, size_bytes: Number(head.sizeBytes), reason }, 'a picture was not stored');
        if (MAY_BE_KEPT.has(refused.reason)) await unkeep(id);
        throw left ? uploadError(new StoreError('LEFT', true)) : (ours ?? uploadError(refused));
      }
      try {
        return { pictureId: id, working: await enter(caller, head.itemId, id, head.sha256, stored) };
      } catch (error) {
        // Nobody knows whether it is in the set, and what is deleted never comes back: so it stays.
        if (error instanceof CommitUnanswered) logger.warn({ picture_id: id }, 'a picture may be in the store without being in its set');
        else await unkeep(id);
        throw dbError(error);
      }
    },

    getPictureSet: async (request, ctx) => {
      const caller = callerOf(ctx.values);
      requireEditorReader(caller);
      return tx(async (client) => {
        const item = await loadItem(client, request.itemId);
        if (item.kind !== PICTURE_SET) throw notFound();
        const live = item.live_version_id === null ? undefined : await versionOf(client, caller, item.id, item.live_version_id, false);
        const working = item.working_version_id === null ? undefined : await versionOf(client, caller, item.id, item.working_version_id, true);
        if (live === undefined && working === undefined) throw notFound();
        return { ...(live === undefined ? {} : { live }), ...(working === undefined ? {} : { working }) };
      });
    },

    savePictureSet: async (request, ctx) => {
      const caller = callerOf(ctx.values);
      if (request.pictures.length > MAX_PICTURES) throw invalid(FULL);
      const entries = request.pictures.map((entry, at) => ({ id: entry.pictureId, values: entryValues(entry.facts, `Picture ${at + 1}`), places: entry.places.map(placeOf) }));
      if (new Set(entries.map((entry) => entry.id)).size !== entries.length) throw invalid('a picture is in the list twice');
      const spots = entries.flatMap((entry) => entry.places.map((one) => `${one.place}:${one.series_id ?? ''}`));
      if (new Set(spots).size !== spots.length) throw invalid('Two pictures are at the same place. Choose one of them.');
      return tx(async (client) => {
        const { item, base, onBehalfOf } = await editable(client, caller, request.itemId);
        const { rows: current } = await client.query<{ us: string }>(`SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS us FROM content_version WHERE id = $1`, [base.id]);
        if (request.base?.updatedAt === undefined) throw invalid('base is required');
        if (microsOf(request.base.updatedAt) !== current[0]!.us) throw precondition(STALE_BASE);
        const { version, from } = await openDraft(client, caller, item, base);
        const known = new Map(
          (await client.query<{ id: string; removed: boolean }>(`SELECT e.picture_id AS id, p.removed_at IS NOT NULL AS removed FROM picture_entry e JOIN picture p ON p.id = e.picture_id WHERE e.version_id = $1`, [version.id])).rows.map(
            (row) => [row.id, row.removed],
          ),
        );
        for (const [at, entry] of entries.entries()) {
          const removed = known.get(entry.id);
          if (removed === undefined) throw invalid(`Picture ${at + 1} is not in this set.`);
          if (removed) throw precondition(`Picture ${at + 1} was taken down. Take it out of the set.`);
        }
        // The order changes one row at a time; it is checked when all are written.
        await client.query(`SET CONSTRAINTS picture_entry_one_per_position DEFERRED`);
        await client.query(`DELETE FROM picture_place WHERE version_id = $1`, [version.id]);
        await client.query(`DELETE FROM picture_entry WHERE version_id = $1 AND NOT picture_id = ANY ($2::uuid[])`, [version.id, entries.map((entry) => entry.id)]);
        for (const [at, entry] of entries.entries()) {
          await client.query(`UPDATE picture_entry SET position = $3, ${FACT_COLUMNS.map((column, n) => `${column} = $${n + 4}`).join(', ')} WHERE version_id = $1 AND picture_id = $2`, [version.id, entry.id, at + 1, ...entry.values]);
          for (const place of entry.places) await client.query(`INSERT INTO picture_place (version_id, picture_id, place, series_id) VALUES ($1, $2, $3, $4)`, [version.id, entry.id, place.place, place.series_id]);
        }
        await touched(client, caller, item, version, { action: 'save', subjectKind: 'content_version', subjectId: version.id, from, payload: { pictures: entries.length, ...(onBehalfOf ? { for_office: true } : {}) } });
        return { working: (await versionOf(client, caller, item.id, version.id, true))! };
      });
    },
  } satisfies Partial<ServiceImpl<typeof PictureService>>;
}
