// ============================================================================
// ARCHIVE-SEARCH S3: the two statements a search runs.
//
// Each is built from the AUDIENCE alone, a closed set of two (tables.ts), and
// holds no word a visitor typed: the query and the limit are bound parameters,
// and the query is read only by websearch_to_tsquery.
//
// searchSql finds the hits, best first. A row is a hit only when all of this
// holds, here in the statement, whatever the index tables contain (plan
// section 1, read rules b and c):
//   b. the publication ledger's CURRENT output for the row's subject and THIS
//      audience is the sha the row was written for; for a page, the ledger
//      also says the audience is served a copy (never the original, whose
//      text is not redacted). A row left behind by a change the worker has
//      not caught up with, or planted in the wrong table, matches nothing.
//   c. the served reads' own conditions (content/files.ts servableFile,
//      content/service.ts): the live version of a published item this audience
//      may read (content/readable.ts), or, for a file, a published edition. Officers read the
//      members' index, so officers-only items are in no one's results.
//   A page must also have been read under this TEXT_VERSION (text.ts): a row
//   of another join rule is not current (P1d), and the worker's sweep reads
//   the copy again (0034 search_page_lacking).
//   And no row counts while its item has an active mark, in a category the
//   audience is not shown, written after the row: for an item, after the app
//   last re-recorded its version for the audience (0035 version_rerecorded.at;
//   search_item_put stamps it, changed or not); for a page, after the file's
//   newest ready copy was made, where a version's file takes its item's marks
//   and an edition's file the marks of every item it prints (0015
//   pdf_file_items). Nor does an item row count while its version has not been
//   re-recorded for the audience since the last write to a policy cell (0032
//   version_rerecorded.seq against policy_change_epoch, as
//   search_file_servable reads them): a cell written by SQL, or by the app
//   role through redaction_propose, re-records nothing. A mark or cell written
//   so (D7a) leaves such a row standing; it is refused here, in the statement,
//   so the live check (service.ts) never runs for it and a search's time does
//   not say that a word it withholds matched (challenge S3-1 S1, S3-2 S1).
//   That holds only until the next put for that version. search_item_put,
//   which the app role holds, stamps the re-record on any put whose sha is
//   still the ledger's current output, so after a mark written by SQL a put
//   of the stale row (by the app role, or a render taken before the mark and
//   put after it) brings the row back to the live check: time only, the check
//   still refuses it, and the next re-record replaces the row (S3 N1).
//   These read the stamps only to spare that check, and hold while the stamps
//   rise. An owner who resets rerecord_seq, or a ledger head stamp ahead of
//   the clock (0016 publication_ledger_stamp then gives two transactions one
//   stamp), can let a stale row reach the live check again (time only; the
//   check still refuses it) or keep a current one out (fail closed), never
//   make one a hit. No role the app or the worker holds can do either.
// Each hit also carries its row's own sha, for service.ts to ask the live
// code whether the row is still what the served read gives (P1d, D7a).
//
// For members, an issue's hits come from the members' file alone: a public
// file's pages are left out while the same version has a members' file the
// ledger says members are served a copy of.
//
// The conditions on a page are its FILE's, so they are asked once for each file
// found and never once a page (ARCH-SCALE): an issue has ten pages or more. A
// page is ranked only once its file has passed.
//
// Hits that match equally come newest first: a loaded newsletter issue by the
// month it is of (content/issue-order.ts), as the older ones were all loaded
// long after they were printed; anything else by when it was published.
//
// snippetSql makes the snippets, for the hits of the one page answered and no
// others: ts_headline over the row's own text in the audience's own table,
// read by the keys searchSql gave in the same snapshot (service.ts).
// ============================================================================
import { ISSUE_DATE } from '../content/issue-order.js';
import { readable } from '../content/readable.js';
import { TENANT } from '../redaction/policy.js';
import { SEARCH_AUDIENCES, SEARCH_TABLES, type SearchAudience } from './tables.js';
import { TEXT_VERSION } from './text.js';

/** Private-use characters around each word found. The site escapes the snippet, then turns only these into a highlight. */
export const SNIPPET_START = '';
export const SNIPPET_STOP = '';

export interface SearchRow {
  kind: 'page' | 'item';
  /** A page's file, or an item. */
  id: string;
  /** 1-based; 0 on an item. */
  page: number;
  /** An item's own columns; null on a page. */
  slug: string | null;
  title: string | null;
  item_kind: string | null;
  version_id: string | null;
  on_behalf_of: string | null;
  published_at: Date | null;
  /** The sha the row was put with: a page's copy, an item's render (the ledger's output then). */
  sha: Buffer;
}

export interface SnippetRow {
  kind: 'page' | 'item';
  id: string;
  page: number;
  snippet: string;
}

const current = (audience: SearchAudience, kind: 'stored_file' | 'content_version', subject: string, sha: string): string =>
  `l.tenant_id = '${TENANT}' AND l.subject_kind = '${kind}' AND l.subject_id = ${subject} AND l.audience = '${audience}' AND l.current_to IS NULL AND l.output_sha256 = ${sha}`;

/**
 * Whether an active mark on one of `items` (an SQL source `o (id)`) that this audience is not shown (its policy cell is not
 * 'show', as resolveAction reads it) was written after `since`. Such a mark is not in the row: the row is not the item as
 * read now, and is no row of the statement, so no live check runs for it and the time a search takes does not say that it
 * matched. Never null. The times are compared outside the read of the marks: PostgreSQL does not call a coalesce leakproof, so
 * as a condition on that read, row security (0037) would move it behind the others, and the plan would be another one.
 */
const markSince = (audience: SearchAudience, items: string, since: string): string =>
  `coalesce((SELECT max(m.created_at) FROM ${items} JOIN redaction_mark m ON m.content_item_id = o.id
            WHERE m.tenant_id = '${TENANT}' AND m.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM redaction_policy r
                               WHERE r.tenant_id = '${TENANT}' AND r.audience = '${audience}' AND r.category = m.category AND r.action = 'show'))
            > coalesce(${since}, '-infinity'::timestamptz), false)`;

/** An issue's own date as a time, for the order alone. */
const issueDate = `${ISSUE_DATE}::timestamp AT TIME ZONE 'UTC'`;

const QUERY = `websearch_to_tsquery('english', $1)`;

function tablesOf(audience: SearchAudience): { item: string; page: string } {
  if (!SEARCH_AUDIENCES.includes(audience)) throw new Error('no such search audience');
  return SEARCH_TABLES[audience];
}

/** The hits, best first, then newest first. $1 the query as parsed (query.ts), $2 the most rows to give. */
export function searchSql(audience: SearchAudience): string {
  const { item, page } = tablesOf(audience);
  const textVersion = String(Math.trunc(TEXT_VERSION));
  // Members only: the public file of a version that also has a members' file they are served a copy of.
  const membersCopyOnly =
    audience === 'public'
      ? ''
      : `AND NOT (f.audience <> 'members' AND EXISTS (
               SELECT 1 FROM stored_file m JOIN publication_ledger l ON l.tenant_id = '${TENANT}' AND l.subject_kind = 'stored_file'
                  AND l.subject_id = m.id AND l.audience = '${audience}' AND l.current_to IS NULL AND l.output_sha256 IS NOT NULL AND l.inputs ->> 'served' = 'copy'
                WHERE m.version_id = f.version_id AND m.audience = 'members' AND m.mime_type = 'application/pdf'))`;
  return `WITH q AS (
    -- No row when the query has nothing to look for (only stop words) or only leaves words out: then nothing is a hit.
    SELECT t.q FROM (SELECT ${QUERY} AS q) t WHERE numnode(t.q) > 0 AND querytree(t.q) <> 'T'
  ), found AS MATERIALIZED (
    SELECT p.file_id, p.page, p.served_sha256, p.tsv FROM q JOIN ${page} p ON p.tsv @@ q.q WHERE p.text_version = ${textVersion}
  ), given AS MATERIALIZED (
    SELECT p.file_id, p.served_sha256, coalesce(${issueDate}, v.published_at, e.period_start::timestamptz) AS dated
      FROM (SELECT DISTINCT file_id, served_sha256 FROM found) p
      JOIN stored_file f ON f.id = p.file_id AND f.mime_type = 'application/pdf'
      LEFT JOIN content_version v ON v.id = f.version_id
      LEFT JOIN content_item i ON i.live_version_id = v.id AND i.state = 'published' AND ${readable(audience)}
      LEFT JOIN edition e ON e.id = f.edition_id AND e.status = 'published'
     WHERE (i.id IS NOT NULL OR e.id IS NOT NULL)
       AND EXISTS (SELECT 1 FROM publication_ledger l WHERE ${current(audience, 'stored_file', 'p.file_id', 'p.served_sha256')} AND l.inputs ->> 'served' = 'copy')
       ${membersCopyOnly}
       AND NOT ${markSince(audience, `pdf_file_items(p.file_id) AS o (id)`, `(SELECT max(c.created_at) FROM pdf_copy c WHERE c.file_id = p.file_id AND c.status = 'ready')`)}
  )
  SELECT 'page' AS kind, p.file_id AS id, p.page AS page, ts_rank_cd(p.tsv, q.q) AS rank, g.dated,
         NULL::text AS slug, NULL::text AS title, NULL::text AS item_kind, NULL::uuid AS version_id, NULL::text AS on_behalf_of, NULL::timestamptz AS published_at,
         p.served_sha256 AS sha
    FROM q
   CROSS JOIN found p
    JOIN given g ON g.file_id = p.file_id AND g.served_sha256 = p.served_sha256
  UNION ALL
  SELECT 'item' AS kind, s.item_id AS id, 0 AS page, ts_rank_cd(s.tsv, q.q) AS rank, coalesce(${issueDate}, v.published_at) AS dated,
         i.slug, s.title, i.kind AS item_kind, s.version_id, v.on_behalf_of, v.published_at, s.rendered_sha256 AS sha
    FROM q
    JOIN ${item} s ON s.tsv @@ q.q
    JOIN content_item i ON i.id = s.item_id AND i.live_version_id = s.version_id AND i.state = 'published'
    JOIN content_version v ON v.id = s.version_id AND ${readable(audience)}
   WHERE EXISTS (SELECT 1 FROM publication_ledger l WHERE ${current(audience, 'content_version', 's.version_id', 's.rendered_sha256')})
     AND NOT ${markSince(audience, '(SELECT s.item_id) AS o (id)', `(SELECT c.at FROM version_rerecorded c WHERE c.version_id = s.version_id AND c.audience = '${audience}')`)}
     AND EXISTS (SELECT 1 FROM version_rerecorded c
                  WHERE c.version_id = s.version_id AND c.audience = '${audience}' AND c.seq > coalesce((SELECT e.seq FROM policy_change_epoch e), 0))
   ORDER BY rank DESC, dated DESC NULLS LAST, kind, id, page
   LIMIT $2`;
}

/**
 * A snippet for each hit named: $1 the query, then the hits' kinds, ids and pages as three arrays of one length.
 * The row is read by its key in this audience's table; marker characters already in its text are taken out first.
 */
export function snippetSql(audience: SearchAudience): string {
  const { item, page } = tablesOf(audience);
  const headline = (text: string): string =>
    `ts_headline('english', translate(${text}, '${SNIPPET_START}${SNIPPET_STOP}', ''), q.q, 'StartSel=${SNIPPET_START}, StopSel=${SNIPPET_STOP}, MaxFragments=2, MinWords=12, MaxWords=30')`;
  return `SELECT h.kind, h.id, h.page,
         CASE h.kind
           WHEN 'page' THEN (SELECT ${headline('p.text')} FROM ${page} p WHERE p.file_id = h.id AND p.page = h.page)
           ELSE (SELECT ${headline('s.text')} FROM ${item} s WHERE s.item_id = h.id)
         END AS snippet
    FROM unnest($2::text[], $3::uuid[], $4::integer[]) AS h(kind, id, page)
   CROSS JOIN (SELECT ${QUERY} AS q) q`;
}
