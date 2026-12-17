// ============================================================================
// PUBLISH-TRUTH: THE rule for which published versions a site read may give an
// audience. Every public read takes it from here and from nowhere else: the
// published items (service.ts itemQuery, so the ledger and the search index
// too), an item's files and the links in them (files.ts servableFile) and the
// search's hits (search/sql.ts). The officers' screens and the newsletter's
// reads do not use it: they read what the workflow holds.
//
//   1. The piece is for the website: its "Website" box is ticked. For every
//      audience, officers included: a newsletter-only piece is read on the
//      officers' screens, not on the site. The column is never null and is
//      true when nobody chose (0003).
//   2. An officers-only piece is for officers.
//   3. A members-only piece is for members and officers. The public is given
//      only its title and summary, and only for a newsletter article, which
//      /news lists to the public with a box in place of its text (D1). A
//      members-only piece of any other kind is not named to the public at all.
// ============================================================================
import type { Audience } from '../auth/caller.js';

/** The kinds whose members-only pieces the public is told of, by title and summary (D1). */
const TEASED = `'article'`;

const OFFICERS_ONLY = `v.visibility <> 'officers'`;

/** The rule as SQL, over `i` (content_item) and `v` (its version read). */
export function readable(audience: Audience): string {
  if (audience === 'officers') return 'v.target_website';
  if (audience === 'members') return `v.target_website AND ${OFFICERS_ONLY}`;
  return `v.target_website AND ${OFFICERS_ONLY} AND (v.visibility = 'public' OR i.kind = ${TEASED})`;
}

/**
 * The rule as it stood before PUBLISH-TRUTH, for one use: the ledger rendering again a row recorded then
 * (ledger.ts renderVersion), so the proof of what was given stays provable. A row recorded since for a
 * version no one may read says so itself (its item_state is null).
 */
export const onceReadable = (audience: Audience): string => (audience === 'officers' ? 'true' : OFFICERS_ONLY);
