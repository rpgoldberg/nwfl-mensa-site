// ============================================================================
// COMPOSE C1: an issue's minutes, as its members' copy prints them. Read by
// the issue checks (issue-checks.ts) and the freeze (editions.ts, C1-6): one
// rule for "the minutes are in", so the page and the freeze never disagree.
// ============================================================================
import type { Db } from '../db/pool.js';
import { type PinnedRow, type ReadAs, editionItems, hiddenFrom, inPrintOrder, itemTree, lensOf, proofItems, readable } from '../newsletter/export.js';
import type { EditionRow } from './editions.js';
import type { Tree } from './tree.js';

type Queryable = Pick<Db, 'query'>;
const OPEN = new Set(['planning', 'collecting', 'drafting']);

/**
 * The minutes pieces of an edition as `as` reads it ('proof': an open one's proof, waiting pieces included; 'frozen':
 * an open one as its freeze would pin it; 'now': a frozen one's pins), in print order, as the members' copy prints
 * them: through its lens, never a piece it may not read.
 */
export async function minutesOf(db: Queryable, edition: EditionRow, as: ReadAs): Promise<{ rows: PinnedRow[]; trees: Tree[] }> {
  const all = as === 'proof' && OPEN.has(edition.status) ? await proofItems(db, edition) : await editionItems(db, edition, as === 'frozen');
  const minutes = all.filter((row) => row.kind === 'minutes');
  const lens = await lensOf(db, 'members', minutes);
  const rows = inPrintOrder(
    minutes.filter((row) => readable(row, 'members')).filter((row) => !hiddenFrom(lens, row)),
    lens,
  );
  return { rows, trees: rows.map((row) => itemTree(row, 'members', lens)) };
}

/** Whether the edition prints minutes as it stands: an open one as its freeze would pin it, a frozen one by its pins. */
export const printsMinutes = async (db: Queryable, edition: EditionRow): Promise<boolean> =>
  (await minutesOf(db, edition, OPEN.has(edition.status) ? 'frozen' : 'now')).rows.length > 0;
