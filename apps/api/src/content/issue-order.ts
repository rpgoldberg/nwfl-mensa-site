// ============================================================================
// ARCH-SCALE: a loaded newsletter issue and the date it is of, as SQL.
//
// The older issues are loaded years after they were printed, so when an issue
// went live says nothing of its age. Its own date is the first month it
// covers, which the issue loader writes in its slug: pensa-mensa-YYYY-MM
// (load/load.ts issueContract). Anything after a further hyphen is allowed,
// for a second document of the same month. The slug is read here to order and
// to group, and to tell whoever may list the issue its month, never to decide who
// may read anything.
//
// An issue the loader set aside when it loaded a newer copy in its place is
// withdrawn by the loader itself, which withdraws an item for no other reason;
// the audit log, which no role can change (0004), says so (replaced.ts, whose
// setAside asks the same of one item).
// ============================================================================
import { LOADER } from './replaced.js';

const PERIOD = '^pensa-mensa-([0-9]{4}-(?:0[1-9]|1[0-2]))(?:-|$)';

/** The first day of the issue's first month, over `i` (content_item); NULL for anything that is not a loaded issue. */
export const ISSUE_DATE = `(CASE WHEN i.kind = 'document' THEN to_date(substring(i.slug FROM '${PERIOD}') || '-01', 'YYYY-MM-DD') END)`;

/** Whether a loaded issue's slug is that of an extra of its month (load/issue.ts issueContract). */
export const isExtra = (slug: string): boolean => /^pensa-mensa-[0-9]{4}-[0-9]{2}-/.test(slug);

/** Whether the loader set the item (`i`) aside for a newer copy of the same issue. */
export const SET_ASIDE = `EXISTS (SELECT 1 FROM audit_event r WHERE r.subject_kind = 'content_item' AND r.subject_id = i.id::text AND r.action = 'withdraw' AND r.actor_kind = 'system' AND r.actor_sub = '${LOADER}')`;
