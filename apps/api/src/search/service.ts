// ============================================================================
// ARCHIVE-SEARCH S3: SearchService.Search, the archive search's one read.
//
// THE AUDIENCE comes from the verified caller (auth/caller.ts) and from
// nothing in the request: no token reads the public's index, a member or an
// officer reads the members' index, and officers have none of their own. The
// tables are chosen by that audience (tables.ts); none has an audience column,
// so no condition can cross from one to the other.
//
// What makes a row a hit is in the statement (sql.ts): the ledger stands
// behind it for this audience now, and its item or edition is one the served
// reads would give. Then the lens is asked what the served reads ask it
// (content/files.ts servableFile, content/service.ts): a hit it hides is left
// out, an issue's label is its title as the lens gives it, and an item's slug
// is its id where the audience is not given the slug. That is not only a
// second check: a PDF of an item written for a named member has a copy and a
// ledger row for an audience whose policy hides the item itself, and only the
// lens says so, exactly as it does for ContentService.ReadFile.
//
// Read rule b is then asked again of the live code (P1d, D7a). The ledger's
// row says what was served when it was recorded; a lens or engine deployed
// since, or a mark or policy cell written by SQL with no re-record, leaves
// it, and the index row with it, standing for what is served no longer. So a
// page counts only while the copy the audience is served now (servedInputs,
// as readPdf picks it: the engine, the marks, the policy and the links as
// they are now) is made, ready, and has the sha the row was read from; and
// an item only while a render of its version now (renderVersion, the
// ledger's own) is the row's sha. Neither
// trusts version_rerecorded or rerecord_seq, so a reset sequence (D6a) makes
// no row a hit here, and every page hit is put to servableFile itself, the rule
// 0032's search_file_servable mirrors, with the lens run now (S2-N1). A row
// that fails is not current: the worker's boot sweep makes and reads the copy
// again (pdf/regenerate.ts sweepCopies; 0034 search_page_lacking for a new
// TEXT_VERSION), and the boot backfill re-records each item whose render now
// is not its ledger row's output, or not re-recorded since a policy cell was
// written (search/backfill.ts); until then it is not found. A row whose item
// has a mark written after it, or whose version was not re-recorded since a
// policy cell was written, never reaches this check: the statement refuses it
// (sql.ts), so the check's cost does not say that it matched, while the
// stamps it reads there rise (an owner can break that; see sql.ts).
//
// Each of these questions is asked for many hits at once (ARCH-SCALE), in the
// statements one hit takes: the last page of a common word stands on some
// hundred issues. A stored copy's bytes are hashed once and not at each search
// (copy-shas.ts), with the same answer.
//
// Hidden hits are left out BEFORE the page is cut, so neither the number of
// hits on a page nor has_more can say that something withheld matched. A
// search reads at most MAX_ROWS rows of the ranking to fill its page.
//
// One REPEATABLE READ, read-only transaction: the hits, the lens and the
// snippets are read from one snapshot.
//
// The answer has no total and does not repeat the query. The log line is the
// audience, the query's length and word count, the hits and the time: NEVER
// the query. No audit row: readers are not logged (0016).
//
// Limits: query.ts (what may be asked) and limits.ts (how often). Each search
// is one read-only transaction whose statements the database ends after two
// seconds, and the search itself starts no further statement once two seconds
// have gone; either is answered DEADLINE_EXCEEDED.
// ============================================================================
import { Code, ConnectError, type ConnectRouter, type HandlerContext } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { callerOf } from '../auth/caller.js';
import { KINDS } from '../content/enums.js';
import { servableFiles, servedCopies } from '../content/files.js';
import { itemHidden, slugFor } from '../content/redact.js';
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { renderVersions } from '../ledger/ledger.js';
import { localDateOf, protoDate } from '../events/zone.js';
import { type SearchHitSchema, type SearchResponseSchema, SearchService } from '../gen/nwfl/mensa/v1/search_pb.js';
import type { StructuredLogger } from '../platform/logger.js';
import { loadLens } from '../redaction/lens.js';
import { copyShas } from './copy-shas.js';
import { type SearchLimits, admission, limitsFrom } from './limits.js';
import { PAGE_SIZE, MAX_PAGE, pageNumber, parseQuery } from './query.js';
import { type SearchRow, type SnippetRow, searchSql, snippetSql } from './sql.js';
import type { SearchAudience } from './tables.js';

export interface SearchDeps {
  db: Db;
  logger: StructuredLogger;
  /** The limits to run with; production's (limits.ts) when not given. Tests lift the rate. */
  limits?: Partial<SearchLimits>;
  /** Milliseconds, for the limits and the log line. Tests pin it. */
  clock?: () => number;
  /** Whether a hit's row is what the audience is served now; the live code's answer (liveCurrency) when not given. Unit tests stand in for it. */
  current?: Currency;
}

/**
 * Read rule b asked again of the live code: whether each hit's row is what the audience is served now, in the order asked.
 * `check` throws once the search's time is up.
 */
export interface Currency {
  /** Pages: the copy the audience is served now is made, ready, and the one the row was read from (its sha). */
  pages(db: Query, audience: SearchAudience, rows: ReadonlyArray<{ fileId: string; sha: Buffer }>, check: () => void): Promise<boolean[]>;
  /** Items: a render of the version now is the sha the row was put with. */
  items(db: Query, audience: SearchAudience, rows: ReadonlyArray<{ versionId: string; sha: Buffer }>, check: () => void): Promise<boolean[]>;
}

/** The live code's answer, with what one process remembers of the copies it has hashed. */
export function liveCurrency(shas = copyShas()): Currency {
  return {
    async pages(db, audience, rows, check) {
      const served = await servedCopies(db, rows.map((row) => row.fileId), audience);
      check();
      const now = await shas.of(db, [...served].map(([fileId, hash]) => ({ fileId, hash })), check);
      return rows.map((row) => now.get(row.fileId)?.equals(row.sha) === true);
    },
    async items(db, audience, rows) {
      const now = await renderVersions(db, rows.map((row) => row.versionId), audience);
      return rows.map((row) => now.get(row.versionId)?.output?.equals(row.sha) === true);
    },
  };
}

type Hit = MessageInitShape<typeof SearchHitSchema>;
type Response = MessageInitShape<typeof SearchResponseSchema>;
type Query = Pick<Db, 'query'>;

/** Postgres's query_canceled: statement_timeout ended the statement. */
const CANCELED = '57014';
/** The search's own stop, between statements, read by the handler as the database's is. */
const overtime = (): Error => Object.assign(new Error('search ran over its time'), { code: CANCELED });
/** The most rows of the ranking one search reads: three times what ten full pages hold, for the hits the lens leaves out. */
export const MAX_ROWS = 3 * MAX_PAGE * PAGE_SIZE;

interface Shown {
  row: SearchRow;
  /** An issue's title, or an item's slug, as the lens gives it to this audience: read only for a hit that is answered. */
  label: () => string;
}

/**
 * The first `need` rows the lens does not hide from this audience and that are current, in order. The rows are asked about
 * in groups: as many as are still needed, then twice as many each time some were left out. No statement is started once
 * `late` says the time is up.
 */
async function shownTo(db: Query, audience: SearchAudience, rows: readonly SearchRow[], need: number, late: () => boolean, current: Currency): Promise<Shown[]> {
  const check = (): void => {
    if (late()) throw overtime();
  };
  const items = rows.filter((row) => row.kind === 'item');
  const lens = await loadLens(db, audience, { items: items.map((row) => row.id), versions: items.map((row) => row.version_id as string) });
  const files = new Map<string, { title: () => string | null } | null>();
  const fileKey = (row: SearchRow): string => `${row.id}:${row.sha.toString('hex')}`;
  const shown: Shown[] = [];
  let size = need;
  for (let at = 0; at < rows.length && shown.length < need; at += size, size *= 2) {
    const group = rows.slice(at, at + size);
    const asked = [...new Map(group.flatMap((row) => (row.kind === 'page' && !files.has(fileKey(row)) ? [[fileKey(row), row] as const] : [])))];
    if (asked.length > 0) {
      check();
      const servable = await servableFiles(db, asked.map(([, row]) => row.id), audience);
      const open = asked.filter(([, row]) => servable.has(row.id));
      if (open.length > 0) check();
      const now = open.length === 0 ? [] : await current.pages(db, audience, open.map(([, row]) => ({ fileId: row.id, sha: row.sha })), check);
      for (const [key] of asked) files.set(key, null);
      open.forEach(([key, row], n) => {
        if (now[n] === true) files.set(key, servable.get(row.id) as { title: () => string | null });
      });
    }
    const readable = group.filter((row) => row.kind === 'item' && !itemHidden({ id: row.id, on_behalf_of: row.on_behalf_of }, row.version_id as string, lens));
    const standing = new Set<SearchRow>();
    if (readable.length > 0) {
      check();
      const now = await current.items(db, audience, readable.map((row) => ({ versionId: row.version_id as string, sha: row.sha })), check);
      readable.forEach((row, n) => {
        if (now[n] === true) standing.add(row);
      });
    }
    for (const row of group) {
      if (row.kind === 'page') {
        const file = files.get(fileKey(row)) ?? null;
        if (file !== null) shown.push({ row, label: () => file.title() ?? '' });
      } else if (standing.has(row)) shown.push({ row, label: () => slugFor({ id: row.id, slug: row.slug as string }, lens) });
    }
  }
  return shown.slice(0, need);
}

const keyOf = (row: { kind: string; id: string; page: number }): string => `${row.kind}:${row.id}:${row.page}`;

function hitOf({ row, label: read }: Shown, snippet: string): Hit {
  const label = read();
  if (row.kind === 'page') return { hit: { case: 'issuePage', value: { fileId: row.id, issueLabel: label, page: row.page, snippet } } };
  return {
    hit: {
      case: 'newsItem',
      value: { slug: label, title: row.title as string, publishedOn: protoDate(localDateOf(row.published_at as Date)), snippet, kind: KINDS[row.item_kind as string] as number },
    },
  };
}

/** One page of hits for the audience, and whether a hit follows it. `late` says the search's time is up. */
async function searchPage(db: Query, audience: SearchAudience, text: string, page: number, late: () => boolean, current: Currency): Promise<{ hits: Hit[]; hasMore: boolean }> {
  const { rows } = await db.query<SearchRow>(searchSql(audience), [text, MAX_ROWS]);
  const shown = await shownTo(db, audience, rows, page * PAGE_SIZE + 1, late, current);
  const onPage = shown.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  if (onPage.length === 0) return { hits: [], hasMore: false };
  if (late()) throw overtime();
  const made = await db.query<SnippetRow>(snippetSql(audience), [text, onPage.map((hit) => hit.row.kind), onPage.map((hit) => hit.row.id), onPage.map((hit) => hit.row.page)]);
  const snippets = new Map(made.rows.map((row) => [keyOf(row), row.snippet]));
  return { hits: onPage.map((hit) => hitOf(hit, snippets.get(keyOf(hit.row)) ?? '')), hasMore: shown.length > page * PAGE_SIZE && page < MAX_PAGE };
}

export function searchHandlers(deps: SearchDeps): { search: (request: { query: string; page: number }, ctx: HandlerContext) => Promise<Response> } {
  const limits = limitsFrom(deps.limits);
  const clock = deps.clock ?? ((): number => performance.now());
  const gate = admission(limits, clock);
  const current = deps.current ?? liveCurrency();
  return {
    async search(request, ctx) {
      const caller = callerOf(ctx.values).audience;
      // Officers have no index: their search reads what members are given.
      const audience: SearchAudience = caller === 'public' ? 'public' : 'members';
      const query = parseQuery(request.query);
      const page = pageNumber(request.page);
      const leave = gate.enter();
      const started = clock();
      const sizes = { audience: caller, query_chars: query.chars, words: query.words };
      const ms = (): number => Math.round(clock() - started);
      try {
        const answer = await inTransaction(deps.db, async (tx) => {
          await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          await tx.query(`SELECT set_config('statement_timeout', $1, true)`, [String(limits.timeoutMs)]);
          return searchPage(tx, audience, query.text, page, () => clock() - started > limits.timeoutMs, current);
        });
        deps.logger.info({ ...sizes, hits: answer.hits.length, ms: ms() }, 'search');
        return answer;
      } catch (error) {
        if ((error as { code?: unknown }).code !== CANCELED) throw error;
        deps.logger.warn({ ...sizes, ms: ms() }, 'search timed out');
        throw new ConnectError('the search took too long', Code.DeadlineExceeded);
      } finally {
        leave();
      }
    },
  };
}

export function searchRoutes(deps: SearchDeps): (router: ConnectRouter) => void {
  return (router) => {
    router.service(SearchService, searchHandlers(deps));
  };
}
