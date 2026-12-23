// ============================================================================
// ContentService reads (R2, R5, R22, R26): the roster, published items and
// published editions. The officers' workflow is in workflow.ts and editions.ts.
//
// The body a caller gets is decided HERE, from the audience the verified token
// gave (auth/caller.ts), in one place: itemMessage().
//   public   reads public_ast ONLY (the column body_ast is never selected for
//            it), filtered again on the way out; a members item gives just its
//            title, summary and one placeholder; an officers item is NOT_FOUND.
//   members  reads body_ast with members passages kept (marked, not hidden).
//   officers as members, plus officers items and the content hash.
// Which items it gets at all is readable.ts's: none whose "Website" box is not
// ticked, and for the public no members item but a newsletter article.
// Then the lens (REDACT R2a, content/redact.ts): marked passages in the title,
// summary, body, file names and on-behalf-of name are withheld per the policy,
// and an item the lens hides is not found, nor listed.
// The content hash covers members passages, so it is returned to officers
// only: with the public text and the canonical form in a public repository, a
// short members passage (a gate code) could be recovered from it by trial.
// ============================================================================
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import { type Audience, callerOf } from '../auth/caller.js';
import type { Db } from '../db/pool.js';
import type { StructuredLogger } from '../platform/logger.js';
import { ContentItemSchema, type ContentItem, ContentService, ContentVersionSchema, ItemState, PublishedItemOrder, StoredFileSchema } from '../gen/nwfl/mensa/v1/content_pb.js';
import { type Office, OfficeSchema } from '../gen/nwfl/mensa/v1/roster_pb.js';
import { protoDate, todayIn } from '../events/zone.js';
import { decodeToken, encodeToken, isIsoDate, isMicroTimestamp, isUuid, pageSize } from '../grpc/paging.js';
import {
  FILE_AUDIENCES,
  FILE_ROLES,
  ITEM_VISIBILITIES,
  KINDS,
  KIND_NAMES,
  OFFICE_KINDS,
  STATES,
  TERM_STATUSES,
  VERSION_STATUSES,
} from './enums.js';
import { type Tree, filterForPublic, normalizeTree, toProtoDocument } from './tree.js';
import { EDITION_SELECT, type EditionRow, editionHandlers, editionMessages } from './editions.js';
import { figureHandlers } from './figures.js';
import { issueCheckHandlers } from './issue-checks.js';
import { layoutHandlers } from './layout.js';
import { preferenceHandlers } from './layout-preferences.js';
import { proofHandlers } from './proofs.js';
import { signoffHandlers } from './signoff.js';
import { workflowHandlers } from './workflow.js';
import { linkGateHandlers } from './link-gate.js';
import { fileHandlers } from './files.js';
import { linkHandlers } from './link-target.js';
import { loadLens } from '../redaction/lens.js';
import { type Lens, subjectKey } from '../redaction/render.js';
import { bylineFor, itemHidden, slugFor } from './redact.js';
import { ISSUE_DATE, isExtra } from './issue-order.js';
import { readable } from './readable.js';

export interface ContentDeps {
  db: Db;
  logger: StructuredLogger;
  now: () => Date;
}

/** Which file audiences each caller audience may list. */
const FILE_AUDIENCES_FOR: Record<Audience, string[]> = {
  public: ['public'],
  members: ['public', 'members'],
  officers: ['public', 'members', 'officers'],
};

/** In the order by issue date, the date of anything that is no loaded issue: before every issue. */
const NO_ISSUE = '1000-01-01';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ItemRow {
  id: string;
  slug: string;
  kind: string;
  office_id: string;
  state: string;
  withdrawn_at: Date | null;
  version_id: string;
  n: number;
  status: string;
  title: string;
  summary: string | null;
  visibility: string;
  body: unknown;
  content_hash: Buffer | null;
  target_website: boolean;
  target_newsletter: boolean;
  target_email: boolean;
  edition_id: string | null;
  print_as_is: boolean;
  on_behalf_of: string | null;
  ready_at: Date | null;
  approved_at: Date;
  /** When it went live (0029): set on every published or superseded version, equal to approved_at on those from before 0029. */
  published_at: Date;
  /** published_at to the microsecond, for the page token: a JS Date keeps milliseconds only. */
  published_key: string;
  /** The issue's own date where the read orders by it, else NO_ISSUE: for the page token. */
  issued: string;
}

interface FileRow {
  id: string;
  version_id: string;
  filename: string;
  mime_type: string;
  size_bytes: string;
  sha256: Buffer;
  audience: string;
  role: string;
  public_copy_of: string | null;
}

/**
 * The SELECT for published items, by audience. The body column is chosen here
 * and nowhere else: the public never selects body_ast, and never loads a
 * members item's body at all. `versions: 'any'` joins every version of the
 * item, not only the live one (the publication ledger, ledger/ledger.ts).
 * `issued`: the date a list by issue date puts before the publication, as SQL.
 */
export function itemQuery(audience: Audience, versions: 'live' | 'any' = 'live', issued = `date '${NO_ISSUE}'`): { select: string; visible: string } {
  const body = audience === 'public' ? `CASE WHEN v.visibility = 'public' THEN v.public_ast END` : 'v.body_ast';
  return {
    select: `SELECT i.id, i.slug, i.kind, i.office_id, i.state, i.withdrawn_at,
       v.id AS version_id, v.n, v.status, v.title, v.summary, v.visibility, ${body} AS body, v.content_hash,
       v.target_website, v.target_newsletter, v.target_email, v.edition_id, v.print_as_is, v.on_behalf_of,
       v.ready_at, v.approved_at, v.published_at,
       to_char(v.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS published_key,
       to_char(${issued}, 'YYYY-MM-DD') AS issued
     FROM content_item i JOIN content_version v ON ${versions === 'live' ? 'v.id = i.live_version_id' : 'v.item_id = i.id'}`,
    visible: readable(audience),
  };
}

const PLACEHOLDER: Tree = { blocks: [{ type: 'redacted' }] };

/** THE body decision for a caller (see the header). */
export function bodyFor(audience: Audience, visibility: string, stored: unknown): Tree {
  if (audience !== 'public') return normalizeTree(stored);
  if (visibility !== 'public') return PLACEHOLDER;
  return filterForPublic(normalizeTree(stored));
}

/** Built from the lens's view only: no stored text leaves without passing it. Call after itemHidden. */
function itemMessage(row: ItemRow, audience: Audience, files: FileRow[], lens: Lens): ContentItem {
  if (row.state === 'withdrawn') {
    return create(ContentItemSchema, {
      id: row.id,
      slug: slugFor(row, lens),
      kind: KINDS[row.kind],
      officeId: row.office_id,
      state: ItemState.WITHDRAWN,
      ...(row.withdrawn_at !== null ? { withdrawnAt: timestampFromDate(row.withdrawn_at) } : {}),
    });
  }
  const subjects = [subjectKey('content_item', row.id)];
  // The hash covers what was withheld, so it goes only where nothing was.
  const hashed = audience === 'officers' && row.content_hash !== null && !lens.affected(subjects) && (row.on_behalf_of === null || lens.action('member_name') === 'show');
  return create(ContentItemSchema, {
    id: row.id,
    slug: slugFor(row, lens),
    kind: KINDS[row.kind],
    officeId: row.office_id,
    state: STATES[row.state],
    live: create(ContentVersionSchema, {
      id: row.version_id,
      itemId: row.id,
      number: row.n,
      status: VERSION_STATUSES[row.status],
      title: lens.text(row.title, subjects),
      summary: lens.text(row.summary ?? '', subjects),
      visibility: ITEM_VISIBILITIES[row.visibility],
      body: toProtoDocument(lens.tree(bodyFor(audience, row.visibility, row.body), subjects)),
      ...(hashed ? { contentHash: row.content_hash as Buffer } : {}),
      targets: { website: row.target_website, newsletter: row.target_newsletter, email: row.target_email },
      editionId: row.edition_id ?? '',
      printAsIs: row.print_as_is,
      onBehalfOf: bylineFor(row.on_behalf_of, subjects, lens),
      ...(row.ready_at !== null ? { readyAt: timestampFromDate(row.ready_at) } : {}),
      approvedAt: timestampFromDate(row.approved_at),
      // EDITOR A1: when the version went live, sent only where it is not also the approval time. Every version from
      // before 0029 (backfilled equal) and every loaded issue (approved and published in one transaction) is dated by
      // approvedAt, as before, so their ledger rows (a hash over this message) still re-render byte for byte.
      ...(row.published_at.getTime() !== row.approved_at.getTime() ? { publishedAt: timestampFromDate(row.published_at) } : {}),
      files: files
        .filter((file) => file.version_id === row.version_id)
        .map((file) =>
          create(StoredFileSchema, {
            id: file.id,
            filename: lens.text(file.filename, subjects),
            mimeType: file.mime_type,
            sizeBytes: BigInt(file.size_bytes),
            sha256: file.sha256,
            audience: FILE_AUDIENCES[file.audience],
            role: FILE_ROLES[file.role],
            publicCopyOf: file.public_copy_of ?? '',
          }),
        ),
    }),
  });
}

type Query = Pick<Db, 'query'>;

async function filesFor(db: Query, rows: ItemRow[], audience: Audience): Promise<FileRow[]> {
  const versions = rows.filter((row) => row.state !== 'withdrawn').map((row) => row.version_id);
  if (versions.length === 0) return [];
  const { rows: files } = await db.query<FileRow>(
    `SELECT id, version_id, filename, mime_type, size_bytes::text AS size_bytes, sha256, audience, role, public_copy_of
     FROM stored_file WHERE version_id = ANY($1) AND audience = ANY($2) ORDER BY filename, id`,
    [versions, FILE_AUDIENCES_FOR[audience]],
  );
  return files;
}

/**
 * THE published item one audience is given for this row, or null when the lens hides it. The read
 * path and the publication ledger both call this, so the ledger hashes exactly what a read returns.
 */
export async function publishedItem(db: Query, audience: Audience, row: ItemRow, lens: Lens): Promise<ContentItem | null> {
  return (await publishedItems(db, audience, [row], lens)).get(row.version_id) ?? null;
}

/** publishedItem, for several rows under one lens that covers them all (ARCH-SCALE), by version id; a hidden one is not in the map. */
export async function publishedItems(db: Query, audience: Audience, rows: readonly ItemRow[], lens: Lens): Promise<Map<string, ContentItem>> {
  const shown = rows.filter((row) => !itemHidden(row, row.version_id, lens));
  const files = shown.length === 0 ? [] : await filesFor(db, shown, audience);
  return new Map(shown.map((row) => [row.version_id, itemMessage(row, audience, files, lens)]));
}

/** The active offices with the terms current on `date` (an ISO date). Role aliases only once verified (R2). */
export async function rosterAsOf(db: Pick<Db, 'query'>, date: string): Promise<Office[]> {
  const [offices, terms] = await Promise.all([
    db.query<{ id: string; slug: string; title: string; kind: string; sort_order: number; role_alias: string | null; active: boolean }>(
      `SELECT id, slug, title, kind, sort_order, active,
         CASE WHEN role_alias_verified_on IS NOT NULL THEN role_alias END AS role_alias
       FROM office WHERE active ORDER BY sort_order, title`,
    ),
    db.query<{ id: string; office_id: string; holder_display_name: string | null; starts_on: string; ends_on: string | null; status: string }>(
      `SELECT id, office_id, holder_display_name, starts_on::text AS starts_on, ends_on::text AS ends_on, status
       FROM office_term WHERE starts_on <= $1 AND (ends_on IS NULL OR ends_on >= $1) ORDER BY starts_on, id`,
      [date],
    ),
  ]);
  return offices.rows.map((office) =>
    create(OfficeSchema, {
      id: office.id,
      slug: office.slug,
      title: office.title,
      kind: OFFICE_KINDS[office.kind],
      sortOrder: office.sort_order,
      roleAlias: office.role_alias ?? '',
      active: office.active,
      terms: terms.rows
        .filter((term) => term.office_id === office.id)
        .map((term) => ({
          id: term.id,
          officeId: term.office_id,
          holderDisplayName: term.holder_display_name ?? '',
          startsOn: protoDate(term.starts_on),
          ...(term.ends_on !== null ? { endsOn: protoDate(term.ends_on) } : {}),
          status: TERM_STATUSES[term.status],
        })),
    }),
  );
}

/** The first and the last day of the years asked for; null for an end left open. */
function issueYears(from: number, to: number): [string | null, string | null] {
  for (const year of [from, to]) if (year < 0 || year > 9999) throw new ConnectError('an issue year is from 1 to 9999', Code.InvalidArgument);
  if (from !== 0 && to !== 0 && from > to) throw new ConnectError('issue_year_from is after issue_year_to', Code.InvalidArgument);
  const day = (year: number, rest: string) => (year === 0 ? null : `${String(year).padStart(4, '0')}-${rest}`);
  return [day(from, '01-01'), day(to, '12-31')];
}

export function contentRoutes(deps: ContentDeps): (router: ConnectRouter) => void {
  const { db } = deps;
  const audienceOf = (ctx: HandlerContext): Audience => callerOf(ctx.values).audience;

  /** A page token's key; a refused token is logged as a warning, by list only, never by its content. */
  const pageKey = (list: string, token: string, checks: ReadonlyArray<(part: string) => boolean>): string[] | undefined => {
    try {
      return decodeToken(list, token, checks);
    } catch (error) {
      deps.logger.warn({ list }, 'invalid page token');
      throw error;
    }
  };

  return (router) => {
    router.service(ContentService, {
      // The officers' workflow (A4b): writes, working reads and the history.
      ...workflowHandlers({ db, logger: deps.logger, now: deps.now }),
      ...linkGateHandlers({ db, logger: deps.logger, now: deps.now }),
      ...editionHandlers({ db, logger: deps.logger }),
      ...layoutHandlers({ db, logger: deps.logger }),
      ...preferenceHandlers({ db, logger: deps.logger }),
      ...proofHandlers({ db, logger: deps.logger }),
      ...figureHandlers({ db, logger: deps.logger }),
      ...issueCheckHandlers({ db }),
      ...signoffHandlers({ db, logger: deps.logger }),
      ...fileHandlers({ db, logger: deps.logger }),
      ...linkHandlers({ db }),
      getRoster: async () => ({ offices: await rosterAsOf(db, todayIn(deps.now())) }),

      getPublishedItem: async (request, ctx) => {
        const audience = audienceOf(ctx);
        const query = itemQuery(audience);
        // By slug, or by id: an audience that may not see an item's slug is given its id instead.
        const byId = UUID.test(request.slug);
        const { rows } = await db.query<ItemRow>(
          `${query.select} WHERE (i.slug = $1 OR ($2 AND i.id::text = $1)) AND i.state IN ('published', 'withdrawn') AND ${query.visible}
           ORDER BY (i.id::text = $1) DESC LIMIT 1`,
          [request.slug, byId],
        );
        const row = rows[0];
        const lens = await loadLens(db, audience, { items: rows.map((found) => found.id), versions: rows.map((found) => found.version_id) }, { uniform: true });
        // Not there, for this audience: an item the lens hides, and an item asked for by a slug the
        // audience may not see (so a guessed slug confirms nothing). Each is answered exactly as a
        // slug that never existed, after the same queries (uniform). By its id, the item is found.
        const item = row === undefined || (row.id !== request.slug && slugFor(row, lens) !== row.slug) ? null : await publishedItem(db, audience, row, lens);
        if (item === null) throw new ConnectError('item not found', Code.NotFound);
        return { item };
      },

      listPublishedItems: async (request, ctx) => {
        const audience = audienceOf(ctx);
        const size = pageSize(request.pageSize);
        // By issue date (ARCH-SCALE), the date goes before the publication in the order, and in a page token of its own kind.
        const byIssue = request.order === PublishedItemOrder.ISSUE_DATE;
        if (!byIssue && request.order !== PublishedItemOrder.UNSPECIFIED) throw new ConnectError('unknown order', Code.InvalidArgument);
        const issued = byIssue ? `coalesce(${ISSUE_DATE}, date '${NO_ISSUE}')` : `date '${NO_ISSUE}'`;
        const decoded = byIssue ? pageKey('items-by-issue', request.pageToken, [isIsoDate, isMicroTimestamp, isUuid]) : pageKey('items', request.pageToken, [isMicroTimestamp, isUuid]);
        const after = decoded === undefined || byIssue ? decoded : [NO_ISSUE, ...decoded];
        if (request.officeId !== '' && !UUID.test(request.officeId)) throw new ConnectError('office_id is not an id', Code.InvalidArgument);
        // The issues of some years, by the same date; NULL for an open end. With neither end, no item is left out.
        const [from, to] = issueYears(request.issueYearFrom, request.issueYearTo);
        const query = itemQuery(audience, 'live', issued);
        // Items the lens hides are skipped, and the next page starts after the last item SHOWN, so
        // a page token never carries a hidden item's key. A page is filled from as many reads as it
        // takes; each read moves past every row it saw.
        const kept: ItemRow[] = [];
        const keyOf = (row: ItemRow): [string, string, string] => [row.issued, row.published_key, row.id];
        const lenses = new Map<string, Lens>();
        let cursor: readonly string[] | undefined = after;
        for (;;) {
          const { rows } = await db.query<ItemRow>(
            `${query.select}
             WHERE i.state = 'published' AND ${query.visible}
               AND ($1::text IS NULL OR i.kind = $1)
               AND ($2::uuid IS NULL OR i.office_id = $2)
               AND ($7::date IS NULL OR ${ISSUE_DATE} >= $7)
               AND ($8::date IS NULL OR ${ISSUE_DATE} <= $8)
               AND ($3::timestamptz IS NULL OR (${issued}, v.published_at, i.id) < ($6::date, $3, $4::uuid))
             ORDER BY ${issued} DESC, v.published_at DESC, i.id DESC
             LIMIT $5`,
            [KIND_NAMES.get(request.kind) ?? null, request.officeId === '' ? null : request.officeId, cursor?.[1] ?? null, cursor?.[2] ?? null, size + 1, cursor?.[0] ?? null, from, to],
          );
          const lens = await loadLens(db, audience, { items: rows.map((row) => row.id), versions: rows.map((row) => row.version_id) });
          for (const row of rows) {
            if (itemHidden(row, row.version_id, lens)) continue;
            kept.push(row);
            lenses.set(row.id, lens);
          }
          const last = rows.at(-1);
          if (rows.length <= size || kept.length > size || last === undefined) break;
          cursor = keyOf(last);
        }
        const page = kept.slice(0, size);
        const last = page.at(-1);
        const files = await filesFor(db, page, audience);
        return {
          items: page.map((row) => {
            const item = itemMessage(row, audience, files, lenses.get(row.id) as Lens);
            if (row.issued !== NO_ISSUE) Object.assign(item, { issueMonth: row.issued.slice(0, 7), issueExtra: isExtra(row.slug) });
            return item;
          }),
          nextPageToken: kept.length > size && last !== undefined ? (byIssue ? encodeToken('items-by-issue', keyOf(last)) : encodeToken('items', [last.published_key, last.id])) : '',
        };
      },

      listPublishedEditions: async (request) => {
        const size = pageSize(request.pageSize);
        const after = pageKey('editions', request.pageToken, [isIsoDate, isUuid]);
        const { rows } = await db.query<EditionRow>(
          `${EDITION_SELECT}
           WHERE e.status = 'published' AND ($1::date IS NULL OR (e.period_start, e.id) < ($1, $2::uuid))
           ORDER BY e.period_start DESC, e.id DESC
           LIMIT $3`,
          [after?.[0] ?? null, after?.[1] ?? null, size + 1],
        );
        const page = rows.slice(0, size);
        const last = page.at(-1);
        return {
          editions: await editionMessages(db, page),
          nextPageToken: rows.length > size && last !== undefined ? encodeToken('editions', [last.period_start, last.id]) : '',
        };
      },
    });
  };
}
