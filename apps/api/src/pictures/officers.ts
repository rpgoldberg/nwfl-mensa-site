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
//                  It may stand in for another picture of the set, which then leaves
//                  the draft: the new one has its position and its places.
//   TakeDownPicture  one picture, at once and for good; who may, and why, is decided
//                  in the database (picture_take_down) and said there in the audit
//                  trail. From its COMMIT on nobody is given the picture. Its file is
//                  deleted right after, without the officer waiting for it; what
//                  that cannot reach, the nightly clearing does (clearing.ts).
//   GetPictureSet  officers, the Admin and the Webmaster, through their lens. Of a
//                  picture taken down: when, by which office and why, never who.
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
import { recordAudit, traceId } from '../audit/audit.js';
import { type Caller, callerOf } from '../auth/caller.js';
import { requireEditorReader, requireOffice, requireUser, rolesOf } from '../auth/roles.js';
import { STALE_BASE, type ItemRow, type VersionRow, addEditor, loadItem, loadItemAs, loadVersion, microsOf, notFound, openDraft, requireWholeView, timestampOfMicros } from '../content/workflow.js';
import { itemHidden } from '../content/redact.js';
import { CommitUnanswered } from '../db/checkout.js';
import { dbError } from '../db/errors.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { PictureRemovalReason, type PictureService, type PictureSetVersion, PictureSetVersionSchema } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import { enterUpload } from '../grpc/picture-calls.js';
import { loadLens } from '../redaction/lens.js';
import { subjectKey } from '../redaction/render.js';
import { eraseInStore } from './erase.js';
import { type EntryRow, FACT_COLUMNS, type PlaceRow, entryValues, factsMessage, placeMessage, placeOf } from './facts.js';
import type { ReaderDeps } from './reader.js';
import { PICTURE_SET, PROBLEM_WORDS } from './set.js';
import { StoreError, type StoreReason, type Stored } from './store.js';
import { incoming, uploadError } from './upload.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

/** Whether the version already shows this very file, and has room for one more; `leaving` makes room. */
async function refuseTwiceOrFull(client: TxClient, versionId: string, sha256: Uint8Array, leaving: string | undefined): Promise<void> {
  const { rows } = await client.query<{ n: number; twice: boolean }>(
    `SELECT count(*)::int AS n, coalesce(bool_or(p.upload_sha256 = $2 AND p.removed_at IS NULL), false) AS twice FROM picture_entry e JOIN picture p ON p.id = e.picture_id WHERE e.version_id = $1 AND e.picture_id IS DISTINCT FROM $3::uuid`,
    [versionId, sha256, leaving ?? null],
  );
  if (rows[0]!.twice) throw twice();
  if (rows[0]!.n >= MAX_PICTURES) throw precondition(FULL);
}

/** The version that shows the picture to be replaced: the draft, or the live one when a draft made since left it behind. */
async function versionShowing(client: TxClient, item: ItemRow, picture: string): Promise<string> {
  const { rows } = await client.query<{ version_id: string }>(`SELECT version_id FROM picture_entry WHERE picture_id = $1 AND version_id = ANY ($2::uuid[]) ORDER BY version_id = $3 DESC LIMIT 1`, [
    UUID.test(picture) ? picture : null,
    [item.working_version_id, item.live_version_id],
    item.working_version_id,
  ]);
  if (rows[0] === undefined) throw invalid('The picture to replace is not in this set.');
  return rows[0].version_id;
}

/** Takes the old picture out of the draft; the position it leaves, and a way to give its places to the new one. */
async function makeWay(client: TxClient, draft: string, shown: string, old: string): Promise<{ position: number; placesTo: (picture: string) => Promise<unknown> }> {
  // Counted by those before it: the draft may have closed the gap already.
  const { rows } = await client.query<{ position: number; places: { place: string; series_id: string | null }[] }>(
    `SELECT 1 + (SELECT count(*)::int FROM picture_entry d JOIN picture_entry s ON s.picture_id = d.picture_id AND s.version_id = o.version_id WHERE d.version_id = $1 AND s.position < o.position) AS position,
            coalesce((SELECT jsonb_agg(jsonb_build_object('place', l.place, 'series_id', l.series_id)) FROM picture_place l WHERE l.version_id = o.version_id AND l.picture_id = o.picture_id), '[]') AS places
       FROM picture_entry o WHERE o.version_id = $2 AND o.picture_id = $3`,
    [draft, shown, old],
  );
  const { position, places } = rows[0]!;
  await client.query(`DELETE FROM picture_place WHERE version_id = $1 AND picture_id = $2`, [draft, old]);
  await client.query(`DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [draft, old]);
  return {
    position,
    // A place another picture was given in the draft since stays that one's.
    placesTo: (picture) =>
      client.query(
        `INSERT INTO picture_place (version_id, picture_id, place, series_id) SELECT $1, $2, w.place, w.series_id FROM jsonb_to_recordset($3::jsonb) AS w (place text, series_id uuid)
          WHERE NOT EXISTS (SELECT 1 FROM picture_place l WHERE l.version_id = $1 AND l.place = w.place AND l.series_id IS NOT DISTINCT FROM w.series_id)`,
        [draft, picture, JSON.stringify(places)],
      ),
  };
}

/** Why a picture is taken down, by the database's word. */
const REASONS: ReadonlyMap<PictureRemovalReason, string> = new Map([
  [PictureRemovalReason.ASKED, 'asked'],
  [PictureRemovalReason.NO_YES, 'no_yes'],
  [PictureRemovalReason.PRIVATE_DETAIL, 'private_detail'],
  [PictureRemovalReason.RIGHTS, 'rights'],
  [PictureRemovalReason.WRONG_PICTURE, 'wrong_picture'],
  [PictureRemovalReason.OTHER, 'other'],
]);
const REASON_SAID = new Map([...REASONS].map(([reason, word]) => [word, reason]));

/** Whether the caller is told why a picture was taken down: the set's own office, the Admin and the Webmaster are. It is often about a person. */
function toldWhy(caller: Caller, officeSlug: string): boolean {
  const { admin, webmaster, offices } = rolesOf(caller);
  return admin || webmaster || offices.includes(officeSlug);
}

/** A version's pictures as the caller reads them; undefined when their lens hides the set. `asked`: what is missing is said too. */
async function versionOf(client: TxClient, caller: Caller, item: ItemRow, versionId: string, asked: boolean): Promise<PictureSetVersion | undefined> {
  const itemId = item.id;
  const why = toldWhy(caller, item.office_slug);
  const lens = await loadLens(client, caller.audience, { items: [itemId], versions: [versionId] });
  if (itemHidden({ id: itemId, on_behalf_of: null }, versionId, lens)) return undefined;
  const text = (value: string): string => lens.text(value, [subjectKey('content_item', itemId)]);
  const { us, visibility } = (
    await client.query<{ us: string; visibility: string }>(`SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS us, visibility FROM content_version WHERE id = $1`, [versionId])
  ).rows[0]!;
  const { rows } = await client.query<EntryRow & { removed: boolean; width: number | null; height: number | null; places: PlaceRow[]; down: { us: string; office: string | null; reason: string } | null }>(
    `SELECT e.*, to_char(e.taken_month, 'YYYY-MM-DD') AS taken_month, to_char(e.consent_on, 'YYYY-MM-DD') AS consent_on, p.removed_at IS NOT NULL AS removed, r.width, r.height,
            coalesce((SELECT jsonb_agg(jsonb_build_object('place', l.place, 'series_id', l.series_id) ORDER BY l.place, l.series_id) FROM picture_place l
                       WHERE l.version_id = e.version_id AND l.picture_id = e.picture_id), '[]') AS places,
            CASE WHEN p.removal = 'taken_down' THEN (SELECT jsonb_build_object('us', (extract(epoch FROM a.at) * 1000000)::bigint::text, 'office', a.acting_office_id, 'reason', a.payload->>'reason') FROM audit_event a
                       WHERE a.subject_kind = 'picture' AND a.subject_id = p.id::text AND a.action = 'picture_taken_down' ORDER BY a.at LIMIT 1) END AS down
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
      ...(row.down ? { takenDownAt: timestampOfMicros(row.down.us), takenDownByOfficeId: row.down.office ?? '', takenDownReason: (why ? REASON_SAID.get(row.down.reason) : undefined) ?? PictureRemovalReason.UNSPECIFIED } : {}),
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
  const enter = (caller: Caller, itemId: string, id: string, sha256: Uint8Array, stored: Stored, replaces: string) =>
    inTransaction(db, async (client) => {
      const { item, base, onBehalfOf } = await editable(client, caller, itemId);
      const shown = replaces === '' ? undefined : await versionShowing(client, item, replaces);
      const { version, from } = await openDraft(client, caller, item, base);
      const way = shown === undefined ? undefined : await makeWay(client, version.id, shown, replaces);
      await refuseTwiceOrFull(client, version.id, sha256, undefined);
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
      if (way !== undefined) {
        // From the end to where the old one was; the others move up by one, checked when all are written.
        await client.query(`SET CONSTRAINTS picture_entry_one_per_position DEFERRED`);
        await client.query(`UPDATE picture_entry SET position = CASE WHEN picture_id = $2 THEN $3 ELSE position + 1 END WHERE version_id = $1 AND (picture_id = $2 OR position >= $3)`, [version.id, id, way.position]);
        await way.placesTo(id);
      }
      await touched(client, caller, item, version, { action: 'picture_added', subjectKind: 'picture', subjectId: id, from, payload: { ...(replaces === '' ? {} : { replaces }), ...(onBehalfOf ? { for_office: true } : {}) } });
      return (await versionOf(client, caller, item, version.id, true))!;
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
        if (head.replaces !== '') await versionShowing(client, item, head.replaces);
        await refuseTwiceOrFull(client, base.id, head.sha256, head.replaces === '' ? undefined : head.replaces);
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
        return { pictureId: id, working: await enter(caller, head.itemId, id, head.sha256, stored, head.replaces) };
      } catch (error) {
        // Nobody knows whether it is in the set, and what is deleted never comes back: so it stays.
        if (error instanceof CommitUnanswered) logger.warn({ picture_id: id }, 'a picture may be in the store without being in its set');
        else await unkeep(id);
        throw dbError(error);
      }
    },

    takeDownPicture: async (request, ctx) => {
      const caller = callerOf(ctx.values);
      const roles = requireUser(caller);
      if (!roles.officer && !roles.admin && !roles.webmaster) throw notFound();
      const reason = REASONS.get(request.reason);
      if (reason === undefined) throw invalid('Say why the picture is taken down.');
      const { pictureId } = request;
      if (!UUID.test(pictureId)) throw notFound();
      const down = await inTransaction(db, async (client) => (await client.query<{ done: boolean }>(`SELECT picture_take_down($1, $2, $3, $4, $5) AS done`, [pictureId, reason, caller.subject, [...caller.groups], traceId()])).rows[0]!.done).catch((error: unknown) => {
        // The reason and the caller were looked at above, so what it cannot use is the picture.
        throw (error as { code?: unknown }).code === '22023' ? notFound() : dbError(error);
      });
      if (down) void eraseInStore({ db, store }, pictureId).catch((error: unknown) => logger.warn({ picture_id: pictureId, reason: error instanceof StoreError ? error.reason : 'NOT_NOTED' }, 'a removed picture is still in the store'));
      return {};
    },

    getPictureSet: async (request, ctx) => {
      const caller = callerOf(ctx.values);
      requireEditorReader(caller);
      return tx(async (client) => {
        const item = await loadItem(client, request.itemId);
        if (item.kind !== PICTURE_SET) throw notFound();
        const live = item.live_version_id === null ? undefined : await versionOf(client, caller, item, item.live_version_id, false);
        const working = item.working_version_id === null ? undefined : await versionOf(client, caller, item, item.working_version_id, true);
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
        return { working: (await versionOf(client, caller, item, version.id, true))! };
      });
    },
  } satisfies Partial<ServiceImpl<typeof PictureService>>;
}
