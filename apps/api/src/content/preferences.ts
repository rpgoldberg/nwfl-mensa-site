// ============================================================================
// COMPOSE C2: the layout choices the Editor keeps for later issues ("From now
// on"), as plain rules over their rows (0045 layout_preference). Where a piece
// prints is decided in render/issue-input.ts alone (choiceFor, unplacedOrder,
// placeFor); here is only what a save or a removal makes of the rows.
//
// A choice is put FIRST in its section, after one of the section's usual kinds,
// after another choice there, or at its own kind's USUAL place (a change of
// size alone). Its rank says so: the usual rank of the kind it comes after (0
// for first) plus its turn among the choices there, from 1; at the usual place,
// its kind's rank itself. A save numbers the choices of its section again in
// their own order, so there is always room and no other piece moves; a removal
// takes one row away and changes no other.
// ============================================================================
import { KIND_ORDER } from '../newsletter/export.js';
import { RANK_STEP, SECTION_OF_KIND, type SavedChoice, type Section, type Size, usualRank } from '../render/issue-input.js';

/** A row of layout_preference. */
export interface ChoiceRow extends SavedChoice {
  id: string;
}
/** Whose pieces a choice is for. */
export type ChoiceKey = Pick<SavedChoice, 'kind' | 'office_id'>;
/** Where in its section: at its kind's usual place, first, after a usual kind, or after another choice. */
export type Where = { at: 'usual' } | { at: 'first' } | { at: 'kind'; kind: string } | { at: 'choice'; id: string };
/** A "From now on" change. */
export interface Change extends ChoiceKey {
  section: Section;
  size: Size;
  where: Where;
}

/** A choice at its kind's usual place. */
const atUsual = (row: Pick<SavedChoice, 'rank'>): boolean => row.rank % RANK_STEP === 0;
const sameKey = (a: ChoiceKey, b: ChoiceKey): boolean => a.kind === b.kind && a.office_id === b.office_id;
const sectionOf = (kind: string): Section | undefined => SECTION_OF_KIND[kind];

/** The spots of a section for a choice with this key, in print order, each with its rank. The key's own row is no spot. */
function ranked(rows: readonly ChoiceRow[], key: ChoiceKey, section: Section): { where: Where; rank: number }[] {
  const others = rows.filter((row) => !sameKey(row, key));
  const spots: { where: Where; rank: number }[] = [];
  for (const kind of KIND_ORDER) {
    // A kind whose every piece follows a choice elsewhere has nothing left at its usual place.
    const all = others.find((row) => row.kind === kind && row.office_id === null);
    const gone = (kind === key.kind && key.office_id === null) || (all !== undefined && !(all.section === section && atUsual(all)));
    if (sectionOf(kind) === section && !gone) spots.push({ where: { at: 'kind', kind }, rank: usualRank(kind) });
  }
  for (const row of others) if (row.section === section && !atUsual(row)) spots.push({ where: { at: 'choice', id: row.id }, rank: row.rank });
  return [{ where: { at: 'first' }, rank: 0 }, ...spots.sort((a, b) => a.rank - b.rank)];
}

/** Where a choice with this key can go in a section, in print order. */
export const spotsOf = (rows: readonly ChoiceRow[], key: ChoiceKey, section: Section): Where[] => [
  ...(sectionOf(key.kind) === section ? [{ at: 'usual' } as const] : []),
  ...ranked(rows, key, section).map((spot) => spot.where),
];

/** Where a saved choice stands, as the spot it comes after. */
export function whereOf(rows: readonly ChoiceRow[], row: ChoiceRow): Where {
  if (atUsual(row)) return { at: 'usual' };
  return (ranked(rows, row, row.section).findLast((spot) => spot.rank < row.rank) as { where: Where }).where;
}

const sameWhere = (a: Where, b: Where): boolean => a.at === b.at && (a.at !== 'kind' || a.kind === (b as { kind: string }).kind) && (a.at !== 'choice' || a.id === (b as { id: string }).id);

export const NO_SUCH_SPOT = 'That place in the section is no longer there. Choose the place again.';

/** The rows after a save: the key's row replaced or added (as `id`), its section's choices numbered again in order. */
export function withChoice(rows: readonly ChoiceRow[], change: Change, id: string): { ok: true; rows: ChoiceRow[] } | { ok: false; why: string } {
  const { kind, office_id, section, size, where } = change;
  if (!spotsOf(rows, change, section).some((spot) => sameWhere(spot, where))) return { ok: false, why: NO_SUCH_SPOT };
  const made = (rank: number): ChoiceRow => ({ id: rows.find((row) => sameKey(row, change))?.id ?? id, kind, office_id, section, rank, size });
  const others = rows.filter((row) => !sameKey(row, change));
  if (where.at === 'usual') return { ok: true, rows: [...others, made(usualRank(kind))] };
  const after = (ranked(rows, change, section).find((spot) => sameWhere(spot.where, where)) as { rank: number }).rank;
  const base = Math.floor(after / RANK_STEP) * RANK_STEP;
  const group = others.filter((row) => row.section === section && !atUsual(row) && row.rank > base && row.rank < base + RANK_STEP).sort((a, b) => a.rank - b.rank);
  const mine = made(0);
  const turn = group.filter((row) => row.rank <= after).length;
  const ranks = new Map([...group.slice(0, turn), mine, ...group.slice(turn)].map((row, i) => [row.id, base + i + 1]));
  return { ok: true, rows: [...others, mine].map((row) => ({ ...row, rank: ranks.get(row.id) ?? row.rank })) };
}

/** The rows after a removal. */
export const withoutChoice = (rows: readonly ChoiceRow[], id: string): ChoiceRow[] => rows.filter((row) => row.id !== id);
