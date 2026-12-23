// ============================================================================
// Pictures for readers, and for officers before they are published.
//
//   ReadPicture       anyone. The database is asked at every read whether this
//                     reader may have this picture now (picture_servable), with
//                     the audience the token gives and nothing from the request.
//                     Not theirs, taken down, not published, closed, unknown or
//                     no id at all: one answer, NOT_FOUND, in the same words,
//                     after the same one query. It is asked again once the store
//                     has answered: a picture taken down meanwhile does not go out.
//   GetPlacedPicture  anyone: of the published sets with a picture at the place
//                     for this reader, that of the one FIRST published last, so a
//                     correction of an older set moves nothing. Its texts go
//                     through the reader's lens. Who took it is not said: a name is for officers.
//   PreviewPicture    officers, the Admin and the Webmaster: a picture of a set's
//                     live or working version, unless it was taken down.
//
// One copy is held in memory per call, whole and checked against the sha256
// recorded when it was stored (store.ts), at most MAX_COPY_BYTES of it.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { type Audience, callerOf } from '../auth/caller.js';
import { requireEditorReader } from '../auth/roles.js';
import { itemHidden } from '../content/redact.js';
import type { Db } from '../db/pool.js';
import { protoDate } from '../events/zone.js';
import { PictureInfoSchema, type PictureService, PictureSize, PlacedPictureSchema } from '../gen/nwfl/mensa/v1/pictures_pb.js';
import type { StructuredLogger } from '../platform/logger.js';
import { loadLens } from '../redaction/lens.js';
import { subjectKey } from '../redaction/render.js';
import { CROPS, placeOf } from './facts.js';
import { type Copy, type CopyName, MAX_COPY_BYTES, type PictureStore, StoreError } from './store.js';

const CHUNK = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Asked for when what was sent is no id: the same query, and never a picture. */
const NO_ID = '00000000-0000-0000-0000-000000000000';

const SIZES = new Map<PictureSize, CopyName>([
  [PictureSize.WEBP_512, 'webp_512'],
  [PictureSize.WEBP_1024, 'webp_1024'],
  [PictureSize.WEBP_1600, 'webp_1600'],
  [PictureSize.JPEG_1024, 'jpeg_1024'],
]);

export interface ReaderDeps {
  db: Db;
  logger: StructuredLogger;
  store: PictureStore;
}

interface CopyRow {
  rendition: CopyName;
  mime_type: string;
  width: number;
  height: number;
  size_bytes: string;
  sha256: Buffer;
  members_only: boolean;
}

const notFound = (): ConnectError => new ConnectError('picture not found', Code.NotFound);
/** Officers are members; picture_servable knows the public and members. */
const readerOf = (audience: Audience): 'public' | 'members' => (audience === 'public' ? 'public' : 'members');
const idOf = (value: string): string => (UUID.test(value) ? value : NO_ID);

function sizeOf(size: PictureSize): CopyName {
  const name = SIZES.get(size);
  if (name === undefined) throw new ConnectError('no such size', Code.InvalidArgument);
  return name;
}

const COPY = `r.rendition, r.mime_type, r.width, r.height, r.size_bytes::text AS size_bytes, r.sha256`;

export function readerHandlers(deps: ReaderDeps) {
  const { db, logger, store } = deps;

  /** The info, then the bytes; none when the reader has them already. `find` gives the copy if this reader may have it now. */
  async function* sent(id: string, find: () => Promise<CopyRow | undefined>, known: Uint8Array, ctx: HandlerContext) {
    const row = await find();
    if (row === undefined) throw notFound();
    const copy: Copy = { rendition: row.rendition, mimeType: row.mime_type, width: row.width, height: row.height, sizeBytes: Number(row.size_bytes), sha256: row.sha256 };
    const unchanged = known.length === 32 && row.sha256.equals(known);
    const info = (membersOnly: boolean) => create(PictureInfoSchema, { mimeType: copy.mimeType, width: copy.width, height: copy.height, sizeBytes: BigInt(copy.sizeBytes), sha256: copy.sha256, membersOnly, unchanged });
    if (unchanged) {
      yield { part: { case: 'info' as const, value: info(row.members_only) } };
      return;
    }
    let bytes: Buffer;
    try {
      if (copy.sizeBytes > MAX_COPY_BYTES) throw new StoreError('WRONG_ANSWER', true);
      bytes = await store.read(id, copy, ctx.signal);
    } catch (error) {
      const { reason } = StoreError.from(error);
      if (reason === 'LEFT') throw new ConnectError('the call is over', Code.Canceled);
      logger.warn({ picture_id: id, rendition: copy.rendition, reason }, 'a picture could not be read from the store');
      throw reason === 'NOT_FOUND' ? notFound() : new ConnectError('the picture is not available just now', Code.Unavailable);
    }
    // The store took its time: may this reader still have it, and is it still for everyone?
    const now = await find();
    if (now === undefined) throw notFound();
    yield { part: { case: 'info' as const, value: info(now.members_only) } };
    for (let at = 0; at < bytes.length; at += CHUNK) {
      // A reader who left, or the server's drain deadline, stops it between chunks.
      ctx.signal.throwIfAborted();
      yield { part: { case: 'chunk' as const, value: bytes.subarray(at, at + CHUNK) } };
    }
  }

  return {
    async *readPicture(request, ctx) {
      const reader = readerOf(callerOf(ctx.values).audience);
      const name = sizeOf(request.size);
      const id = idOf(request.pictureId);
      const find = async (): Promise<CopyRow | undefined> =>
        (
          await db.query<CopyRow>(
            `SELECT ${COPY}, NOT picture_servable(r.picture_id, 'public') AS members_only FROM picture_rendition r
              WHERE r.picture_id = $1 AND r.rendition = $2 AND picture_servable(r.picture_id, $3)`,
            [id, name, reader],
          )
        ).rows[0];
      yield* sent(id, find, request.knownSha256, ctx);
    },

    async *previewPicture(request, ctx) {
      const caller = callerOf(ctx.values);
      requireEditorReader(caller);
      const name = sizeOf(request.size);
      const id = idOf(request.pictureId);
      const find = async (): Promise<CopyRow | undefined> => {
        const { rows } = await db.query<CopyRow & { item_id: string; version_id: string }>(
          `SELECT ${COPY}, true AS members_only, i.id AS item_id, e.version_id
           FROM picture p JOIN content_item i ON i.id = p.item_id JOIN picture_entry e ON e.picture_id = p.id AND e.version_id IN (i.live_version_id, i.working_version_id)
           JOIN picture_rendition r ON r.picture_id = p.id AND r.rendition = $2
          WHERE p.id = $1 AND p.stored_at IS NOT NULL AND p.removed_at IS NULL ORDER BY e.version_id = i.working_version_id DESC LIMIT 1`,
        [id, name],
      );
        const row = rows[0];
        if (row === undefined) return undefined;
        const lens = await loadLens(db, caller.audience, { items: [row.item_id], versions: [row.version_id] });
        return itemHidden({ id: row.item_id, on_behalf_of: null }, row.version_id, lens) ? undefined : row;
      };
      yield* sent(id, find, new Uint8Array(), ctx);
    },

    getPlacedPicture: async (request, ctx) => {
      const { audience } = callerOf(ctx.values);
      const { place, series_id } = placeOf(request);
      // A published set's pictures all have their texts and month (picture_set_problems), and picture_servable keeps back
      // a set this reader's lens hides, so the first one left is the one. Each set
      // counts from the first time a version of it was published.
      const { rows } = await db.query<{ picture_id: string; item_id: string; version_id: string; caption: string; alt_text: string; taken_month: string; crop: string; members_only: boolean; copies: { rendition: string; width: number; height: number }[] }>(
        `SELECT e.picture_id, i.id AS item_id, v.id AS version_id, e.caption, e.alt_text, to_char(e.taken_month, 'YYYY-MM-DD') AS taken_month, e.crop,
                NOT picture_servable(e.picture_id, 'public') AS members_only,
                (SELECT jsonb_agg(jsonb_build_object('rendition', r.rendition, 'width', r.width, 'height', r.height)) FROM picture_rendition r WHERE r.picture_id = e.picture_id) AS copies
           FROM picture_place l
           JOIN content_item i ON i.live_version_id = l.version_id
           JOIN content_version v ON v.id = l.version_id
           JOIN picture_entry e ON e.version_id = l.version_id AND e.picture_id = l.picture_id
          WHERE l.place = $1 AND l.series_id IS NOT DISTINCT FROM $2::uuid AND picture_servable(e.picture_id, $3)
          ORDER BY (SELECT min(f.published_at) FROM content_version f WHERE f.item_id = i.id) DESC, i.id LIMIT 1`,
        [place, series_id, readerOf(audience)],
      );
      const row = rows[0];
      if (row === undefined) return {};
      const lens = await loadLens(db, audience, { items: [row.item_id], versions: [row.version_id] });
      const text = (value: string): string => lens.text(value, [subjectKey('content_item', row.item_id)]);
      return {
        picture: create(PlacedPictureSchema, {
          pictureId: row.picture_id,
          caption: text(row.caption),
          altText: text(row.alt_text),
          takenMonth: protoDate(row.taken_month),
          crop: CROPS[row.crop]!,
          membersOnly: row.members_only,
          copies: [...SIZES].flatMap(([size, name]) => row.copies.filter((copy) => copy.rendition === name).map((copy) => ({ size, width: copy.width, height: copy.height }))),
        }),
      };
    },
  } satisfies Partial<ServiceImpl<typeof PictureService>>;
}
