// NEWS-RENDER R2: the Editor's layout page (/officer-area/issues/<id>/layout). Two forms, each posted whole,
// with no script: the issue's layout (each piece's section and size, and Move up / Move down buttons within
// its section; no dragging), and the pieces printed in every issue (pages on the cover or the back). A post
// changes the page's own copy as read from the API, numbers each section from 1, and sends the whole list
// with the token the API gave the page: a page opened before someone else's save saves nothing. The API
// decides again who may (the Editor and the Admin) and when (while the issue is open).
import { ApiNotFound, type Reader } from '../api/client';
import { type EditorApi, type EditorItem, EditorRefused, NotAllowed, type Place, type PlacedPiece, type SectionName, SignInAgain, type SizeName, VersionChanged } from '../api/editor';
import { ISSUE_LINKS } from './issue';
import { type Look, unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;

/** An edition's sections, in print order. */
export const EDITION_SECTIONS: readonly SectionName[] = ['cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler'];
/** Where a piece printed in every issue goes. */
export const STANDING_SECTIONS: readonly SectionName[] = ['cover', 'back'];
export const SIZES: readonly SizeName[] = ['small', 'normal', 'large'];

export const SECTION_WORDS: Record<SectionName, string> = {
  cover: 'Page 1 (the cover)',
  front: 'Front pages',
  column: 'Columns',
  article: 'Articles',
  flyer: 'Flyer',
  notes: 'Event notes',
  end: 'End pages',
  filler: 'Filler',
  back: 'Back pages',
};
export const SIZE_WORDS: Record<SizeName, string> = { small: 'Small', normal: 'Normal', large: 'Large' };

/** The layout form's "Not placed yet" choice. */
export const NOT_PLACED = 'none';
/** The standing form's "Take it out" choice. */
export const TAKE_OUT = 'remove';

/** One line of the page's list. */
export interface LayoutRow {
  id: string;
  title: string;
  section: SectionName | typeof NOT_PLACED;
  size: SizeName;
  /** Not first or last in its section: a Move up or Move down button. */
  up: boolean;
  down: boolean;
  /** Picked for the issue, not published yet: the freeze leaves it out unless it is published first. */
  waiting: boolean;
  /** C1-7: where it prints in the proof (printsLine). */
  prints: string;
}

const titleOf = (item: EditorItem): string => item.working?.title ?? item.live?.title ?? item.slug;

/** The list the page shows, in the API's order (print order, then the pieces not placed yet). */
export function layoutRows(pieces: readonly PlacedPiece[]): LayoutRow[] {
  return pieces.map((piece, i) => {
    const section = piece.place?.section ?? NOT_PLACED;
    const same = (other: PlacedPiece | undefined) => section !== NOT_PLACED && other?.place?.section === section;
    return {
      id: piece.item.id,
      title: titleOf(piece.item),
      section,
      size: piece.place?.size ?? 'normal',
      up: same(pieces[i - 1]),
      down: same(pieces[i + 1]),
      waiting: piece.item.state !== 'published',
      prints: printsLine(piece),
    };
  });
}

/** C1-7: a turn as people say it: 1st, 2nd, 3rd, 4th, 11th, 21st. */
export function turnWord(turn: number): string {
  const teen = turn % 100 >= 11 && turn % 100 <= 13;
  const end = teen ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[turn % 10] ?? 'th';
  return `${turn}${end}`;
}

/** C1-7: where a piece prints in the proof of the reader's copy, placed or not, in one sentence. */
export function printsLine(piece: PlacedPiece): string {
  if (piece.prints === undefined) return 'Not printed in the proof of your copy as it stands.';
  const where = `${SECTION_WORDS[piece.prints.section]}, ${turnWord(piece.prints.turn)} there.`;
  if (piece.byChoice) return `Placed by your saved choice: it prints in ${where}`;
  return piece.place === undefined ? `Not placed yet: the site prints it in ${where}` : `Prints in ${where}`;
}

type Plan = { ok: true; places: Place[] } | { ok: false; error: string };

const MOVES = 'Use the buttons on this page.';

interface Entry {
  id: string;
  section: SectionName | typeof NOT_PLACED | typeof TAKE_OUT;
  size: SizeName;
  /** Whether it was in this section before the post: a newcomer goes to the section's end. */
  stays: boolean;
  rank: number;
}

/**
 * The places after a post: each entry's chosen section and size, a newcomer at its section's end, the one move
 * applied within its section, and each section numbered from 1 in `order`. Entries not placed (or taken out) are left out.
 */
function arrange(entries: Entry[], move: string | undefined, order: readonly SectionName[]): Plan {
  const sorted = [...entries].sort((a, b) => Number(!a.stays) - Number(!b.stays) || a.rank - b.rank);
  if (move !== undefined && move !== 'save') {
    const match = /^(up|down):(.+)$/.exec(move);
    const moved = match ? sorted.find((e) => e.id === match[2]) : undefined;
    if (match === null || moved === undefined) return { ok: false, error: MOVES };
    if (moved.section === NOT_PLACED || moved.section === TAKE_OUT) return { ok: false, error: 'Choose a section for that piece first.' };
    const peers = sorted.filter((e) => e.section === moved.section);
    const at = peers.indexOf(moved);
    const other = peers[match[1] === 'up' ? at - 1 : at + 1];
    if (other !== undefined) {
      const [i, j] = [sorted.indexOf(moved), sorted.indexOf(other)];
      [sorted[i], sorted[j]] = [other, moved];
    }
  }
  const places: Place[] = [];
  for (const section of order) {
    sorted.filter((e) => e.section === section).forEach((e, i) => places.push({ itemId: e.id, section, position: i + 1, size: e.size }));
  }
  return { ok: true, places };
}

function sizeOf(field: Field, name: string, current: SizeName): SizeName | undefined {
  const value = field(name);
  if (value === undefined) return current;
  return (SIZES as readonly string[]).includes(value) ? (value as SizeName) : undefined;
}

/** The layout form's post: each piece's section ("none": not placed) and size, then a move or a save. */
export function planLayout(pieces: readonly PlacedPiece[], field: Field): Plan {
  const entries: Entry[] = [];
  for (const [rank, piece] of pieces.entries()) {
    const id = piece.item.id;
    const current = piece.place?.section ?? NOT_PLACED;
    const chosen = field(`section-${id}`) ?? current;
    if (chosen !== NOT_PLACED && !(EDITION_SECTIONS as readonly string[]).includes(chosen)) return { ok: false, error: 'Choose a section from the list for each piece.' };
    const size = sizeOf(field, `size-${id}`, piece.place?.size ?? 'normal');
    if (size === undefined) return { ok: false, error: 'Choose a size from the list for each piece.' };
    entries.push({ id, section: chosen as Entry['section'], size, stays: chosen === current, rank });
  }
  return arrange(entries, field('move'), EDITION_SECTIONS);
}

/** The standing form's post: each page's section ("remove": take it out) and size, one page added, then a move or a save. */
export function planStanding(standing: readonly PlacedPiece[], pageItems: readonly EditorItem[], field: Field): Plan {
  const sectionError = { ok: false as const, error: 'Choose the cover or the back for each piece.' };
  const entries: Entry[] = [];
  for (const [rank, piece] of standing.entries()) {
    const id = piece.item.id;
    const current = piece.place?.section ?? 'back';
    const chosen = field(`section-${id}`) ?? current;
    if (chosen !== TAKE_OUT && !(STANDING_SECTIONS as readonly string[]).includes(chosen)) return sectionError;
    const size = sizeOf(field, `size-${id}`, piece.place?.size ?? 'normal');
    if (size === undefined) return { ok: false, error: 'Choose a size from the list for each piece.' };
    entries.push({ id, section: chosen as Entry['section'], size, stays: chosen === current, rank });
  }
  const add = field('add') ?? '';
  if (add !== '') {
    if (!pageItems.some((i) => i.id === add)) return { ok: false, error: 'Choose a page from the list.' };
    const section = field('add-section') ?? 'back';
    if (!(STANDING_SECTIONS as readonly string[]).includes(section)) return sectionError;
    entries.push({ id: add, section: section as SectionName, size: 'normal', stays: false, rank: entries.length });
  }
  return arrange(entries, field('move'), STANDING_SECTIONS);
}

export type SaveOutcome = { redirect: string } | { status: number; notice?: string; look?: Look; signIn?: true; gone?: true; unavailable?: true };

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Either form's save, with the page's token; then the page again, saying what was saved. */
export async function runLayoutSave(api: EditorApi, reader: Reader | undefined, editionId: string, what: 'layout' | 'standing', token: string, places: readonly Place[]): Promise<SaveOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    if (what === 'layout') await api.saveEditionLayout(reader, editionId, token, places);
    else await api.saveStandingPieces(reader, token, places);
    return { redirect: `${ISSUE_LINKS.layout(editionId)}?saved=${what}` };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof VersionChanged) {
      return { status: 409, notice: 'Nothing was saved: someone else changed it since you opened this page. It now shows the layout as it is; make your change again.' };
    }
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was saved: only the Newsletter Editor or the Admin can set the layout.' };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was saved: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: ISSUE_LINKS.layout(editionId), label: 'Look at the layout' }) ?? { status: 503, unavailable: true, notice: 'Nothing was saved: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

/** After a save's redirect (?saved=). */
export function savedLine(params: URLSearchParams): string | undefined {
  const saved = params.get('saved');
  if (saved === 'layout') return 'The layout is saved.';
  if (saved === 'standing') return 'The pieces printed in every issue are saved.';
  return undefined;
}
