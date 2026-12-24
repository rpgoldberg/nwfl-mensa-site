// COMPOSE C2: the layout choices the Editor keeps for later issues. On the layout page each piece's change is for this
// issue only (the default) or "From now on". A "From now on" change leaves the issue's own layout alone and goes to a
// page of its own (/officer-area/issues/<id>/keep), which shows what the choice does before it is saved: whose pieces it
// is for, where in the section they go, and this issue and the next open one, before and after. Several marked at once
// are shown one after the other. The saved choices are listed, each with "Remove", on /officer-area/issues/choices.
// No script: each step is a link or a form. The API decides again who may, and saves only what it last showed.
import { ApiNotFound, type Reader } from '../api/client';
import { type ChoiceAsked, type ChoicePreview, type EditorApi, type EditorItem, EditorRefused, type IssueOrderView, type KindName, NotAllowed, type PlacedPiece, type PrintedView, type SavedChoiceView, type SectionName, SignInAgain, type SizeName, type SpotView, VersionChanged } from '../api/editor';
import { ISSUE_LINKS } from './issue';
import { EDITION_SECTIONS, NOT_PLACED, SECTION_WORDS, SIZES, type SaveOutcome } from './layout';
import { unconfirmed } from '../not-confirmed';

type Field = (name: string) => string | undefined;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A piece marked "From now on", with the section and size chosen for it. */
export interface KeptPiece {
  id: string;
  section: SectionName;
  size: SizeName;
}
/** The preview page's two choices: for one office's pieces or every office's, and the place in the section. */
export interface KeepChoice {
  whose: 'office' | 'kind';
  at: string;
}
/** The most pieces one post may mark: an address stays short. */
const MAX_KEPT = 40;

export const KEEP_LINKS = {
  choices: '/officer-area/issues/choices',
  /** `saved`: something was saved on the way here. `last`: the id of the choice saved just before, in the same set. */
  keep: (editionId: string, pieces: readonly KeptPiece[], { chosen, saved, last }: { chosen?: KeepChoice; saved?: boolean; last?: string | null } = {}): string => {
    const query = new URLSearchParams(pieces.map((p) => ['piece', `${p.id}.${p.section}.${p.size}`]));
    if (chosen !== undefined) {
      query.set('for', chosen.whose);
      query.set('at', chosen.at);
    }
    if (saved) query.set('saved', '1');
    if (last) query.set('last', last);
    return `/officer-area/issues/${editionId}/keep?${query.toString()}`;
  },
};

const isSection = (value: string): value is SectionName => (EDITION_SECTIONS as readonly string[]).includes(value);
const isSize = (value: string): value is SizeName => (SIZES as readonly string[]).includes(value);
const titleOf = (item: EditorItem): string => item.working?.title ?? item.live?.title ?? item.slug;

export type SplitPost = { ok: true; keep: KeptPiece[]; /** Whether anything else in the post changes this issue's own layout. */ here: boolean; /** The post without the marked pieces, for the layout's own save. */ field: Field } | { ok: false; error: string };

/** C2-1: the layout form's post, parted: the pieces marked "From now on", and the rest, for this issue only. */
export function splitPost(pieces: readonly PlacedPiece[], field: Field): SplitPost {
  const keep: KeptPiece[] = [];
  let here = false;
  for (const piece of pieces) {
    const id = piece.item.id;
    const scope = field(`scope-${id}`) ?? 'issue';
    const now = piece.place?.section ?? NOT_PLACED;
    const section = field(`section-${id}`) ?? now;
    const size = field(`size-${id}`) ?? piece.place?.size ?? 'normal';
    if (scope === 'issue') {
      here ||= section !== now || size !== (piece.place?.size ?? 'normal');
      continue;
    }
    if (scope !== 'keep') return { ok: false, error: 'Choose "This issue only" or "From now on" for each piece.' };
    // Not placed, and no section chosen: the one it prints in, for a change of size alone.
    const chosen = section === NOT_PLACED ? piece.prints?.section : section;
    if (chosen === undefined) return { ok: false, error: `Choose a section for "${titleOf(piece.item)}" first.` };
    if (!isSection(chosen)) return { ok: false, error: 'Choose a section from the list for each piece.' };
    if (!isSize(size)) return { ok: false, error: 'Choose a size from the list for each piece.' };
    keep.push({ id, section: chosen, size });
  }
  if (keep.length === 0) return { ok: true, keep, here: true, field };
  if (keep.length > MAX_KEPT) return { ok: false, error: `Choose "From now on" for at most ${MAX_KEPT} pieces at a time.` };
  const marked = new Set(keep.map((p) => p.id));
  const move = field('move') ?? 'save';
  const moves = move !== 'save' && !marked.has(move.replace(/^(up|down):/, ''));
  return {
    ok: true,
    keep,
    here: here || moves,
    field: (name) => {
      if (name === 'move') return moves ? move : 'save';
      return marked.has(name.replace(/^(section|size)-/, '')) ? undefined : field(name);
    },
  };
}

/** The pieces in the preview page's address, or undefined when it has none or one it cannot read. */
export function keptPieces(values: readonly string[]): KeptPiece[] | undefined {
  if (values.length === 0 || values.length > MAX_KEPT) return undefined;
  const pieces: KeptPiece[] = [];
  for (const value of values) {
    const [id = '', section = '', size = ''] = value.split('.');
    if (!UUID.test(id) || !isSection(section) || !isSize(size)) return undefined;
    pieces.push({ id, section, size });
  }
  return pieces;
}

/** The page's two choices from its form or its address. */
export const parseKeep = (field: Field): KeepChoice => ({ whose: field('for') === 'kind' ? 'kind' : 'office', at: field('at') ?? '' });

const KINDS: Record<KindName, { all: string; the: string }> = {
  president_report: { all: "The President's report", the: "the President's report" },
  announcement: { all: 'Announcements', the: 'the announcements' },
  article: { all: 'News articles', the: 'the news articles' },
  treasurer_summary: { all: "The Treasurer's summary", the: "the Treasurer's summary" },
  document: { all: 'Documents', the: 'the documents' },
  page: { all: 'Pages', the: 'the pages' },
  minutes: { all: 'Minutes', the: 'the minutes' },
  // Never in an issue: here because every kind has its words.
  picture_set: { all: 'Event pictures', the: 'the event pictures' },
};

/** A place in the section as its radio button's value. */
export const spotValue = (spot: SpotView): string => (spot.at === 'kind' ? `kind:${spot.kind}` : spot.at === 'choice' ? `choice:${spot.id}` : spot.at);

/** The choice to preview or save; with no place said, or one it cannot read, the API gives the place. */
export function keepRequest(item: EditorItem, piece: KeptPiece, chosen: KeepChoice): ChoiceAsked {
  const [at, what = ''] = chosen.at.split(':');
  let spot: SpotView | undefined;
  if (at === 'usual' || at === 'first') spot = { at };
  else if (at === 'kind' && Object.hasOwn(KINDS, what)) spot = { at, kind: what as KindName };
  else if (at === 'choice' && UUID.test(what)) spot = { at, id: what, kind: item.kind, officeTitle: '' };
  return { kind: item.kind, officeId: chosen.whose === 'kind' ? '' : item.officeId, section: piece.section, size: piece.size, ...(spot === undefined ? {} : { spot }) };
}

/** Whose pieces a choice is for. */
export const whoseWords = (kind: KindName, officeTitle: string): string => `${KINDS[kind].all}${officeTitle === '' ? '' : ` from the ${officeTitle}`}`;

/** Where in its section a choice goes. */
export function spotWords(spot: SpotView): string {
  switch (spot.at) {
    case 'usual':
      return 'in the usual place';
    case 'first':
      return 'first there';
    case 'kind':
      return `after ${KINDS[spot.kind].the}`;
    case 'choice':
      return `after ${KINDS[spot.kind].the}${spot.officeTitle === '' ? '' : ` from the ${spot.officeTitle}`}`;
  }
}

/** A choice in one sentence. */
export const choiceLine = (choice: Omit<SavedChoiceView, 'id'>): string =>
  `${whoseWords(choice.kind, choice.officeTitle)}: ${SECTION_WORDS[choice.section]}, ${spotWords(choice.spot)}, ${choice.size} size.`;

/** F10: the choice takes the place of the one saved just before it, whose id is `last`. */
export const replacesLine = (choice: Pick<SavedChoiceView, 'id' | 'kind' | 'officeTitle'>, last: string | null): string | undefined =>
  choice.id !== '' && choice.id === last ? `This replaces the choice you just saved for ${KINDS[choice.kind].the.replace(/^the (?!President|Treasurer)/, '')}${choice.officeTitle === '' ? '' : ` from the ${choice.officeTitle}`}.` : undefined;

export interface Effect {
  changes: boolean;
  /** Each section that changes, whole, in print order. */
  sections: { section: string; before: string[]; after: string[] }[];
  notes: string[];
}

/** C2-5: what a choice does to one issue. */
export function effectOf(order: IssueOrderView): Effect {
  const said = (p: PrintedView): string => `${p.itemId === '' ? 'Minutes to come' : p.title}${p.size === 'normal' ? '' : ` (${p.size})`}`;
  const lines = (pieces: readonly PrintedView[], section: SectionName) => pieces.filter((p) => p.section === section);
  const key = (pieces: readonly PrintedView[]) => JSON.stringify(pieces.map((p) => [p.itemId, p.size]));
  const sections = [...EDITION_SECTIONS, 'back' as const].flatMap((section) => {
    const [before, after] = [lines(order.before, section), lines(order.after, section)];
    return key(before) === key(after) ? [] : [{ section: SECTION_WORDS[section], before: before.map(said), after: after.map(said) }];
  });
  const notes: string[] = [];
  const own = order.keepOwnPlace;
  if (own > 0) notes.push(own === 1 ? '1 piece keeps the place you gave it in this issue. To move it here too, use "This issue only".' : `${own} pieces keep the place you gave them in this issue. To move them here too, use "This issue only".`);
  const unseen = order.notShown;
  if (unseen > 0) notes.push(unseen === 1 ? '1 piece of this issue is not in your copy, so it is not shown here.' : `${unseen} pieces of this issue are not in your copy, so they are not shown here.`);
  return { changes: sections.length > 0, sections, notes };
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * What the choice does (C2-5). F4: when its place in the section is no longer offered, what the page needs to choose
 * again: the places there are now, for the same pieces, and why (`lost`).
 */
export async function lookKeep(api: EditorApi, reader: Reader, editionId: string, item: EditorItem, piece: KeptPiece, chosen: KeepChoice): Promise<{ preview: ChoicePreview; lost?: string }> {
  try {
    return { preview: await api.previewLayoutPreference(reader, editionId, keepRequest(item, piece, chosen)) };
  } catch (error) {
    if (!(error instanceof EditorRefused) || chosen.at === '') throw error;
    return { preview: await api.previewLayoutPreference(reader, editionId, keepRequest(item, piece, { ...chosen, at: '' })), lost: error.reason };
  }
}

/** F7: the id of the stored choice that is exactly this one, read from the API; none when it cannot be told. */
async function storedAs(api: EditorApi, reader: Reader, change: ChoiceAsked): Promise<string | undefined> {
  const { spot } = change;
  if (spot === undefined) return undefined;
  try {
    const { choices } = await api.listLayoutPreferences(reader);
    return choices.find((c) => c.kind === change.kind && c.officeId === change.officeId && c.section === change.section && c.size === change.size && spotValue(c.spot) === spotValue(spot))?.id;
  } catch {
    return undefined;
  }
}

/** Saves the choice the page showed, by its token; then the next marked piece, else the layout page, says it is saved. */
export async function runKeep(api: EditorApi, reader: Reader | undefined, editionId: string, change: ChoiceAsked, token: string, rest: readonly KeptPiece[]): Promise<SaveOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  const on = (last: string, said: 'kept' | 'already') => ({ redirect: rest.length > 0 ? KEEP_LINKS.keep(editionId, rest, { saved: true, last }) : `${ISSUE_LINKS.layout(editionId)}?saved=${said}` });
  try {
    return on(await api.saveLayoutPreference(reader, editionId, change, token), 'kept');
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof VersionChanged) {
      // The same form sent twice: the first one saved it.
      const stored = await storedAs(api, reader, change);
      if (stored !== undefined) return on(stored, 'already');
      return { status: 409, notice: 'Nothing is saved yet. Something changed since this page was shown. It now shows what your choice does: look at it, then save.' };
    }
    if (error instanceof ApiNotFound) return { status: 404, gone: true };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was saved: only the Newsletter Editor or the Admin can save a choice.' };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was saved: ${sentence(error.reason)}` };
    const look = { href: KEEP_LINKS.choices, label: 'Look at the saved choices' };
    return unconfirmed(error, look) ?? { status: 503, unavailable: true, notice: 'Nothing was saved: the site cannot keep a choice for later issues just now. Try again in a few minutes, or use "This issue only" on the layout page.' };
  }
}

/** Removes a saved choice, by the list's token; then the list again. */
export async function runRemove(api: EditorApi, reader: Reader | undefined, id: string, token: string): Promise<SaveOutcome> {
  if (reader === undefined) return { status: 401, signIn: true };
  try {
    await api.removeLayoutPreference(reader, id, token);
    return { redirect: `${KEEP_LINKS.choices}?removed=1` };
  } catch (error) {
    if (error instanceof SignInAgain) return { status: 401, signIn: true };
    if (error instanceof VersionChanged) return { status: 409, notice: 'Nothing was removed: the saved choices changed since you opened this page. It now shows them as they are.' };
    if (error instanceof ApiNotFound) return { status: 409, notice: 'Nothing was removed: that choice is already gone.' };
    if (error instanceof NotAllowed) return { status: 403, notice: 'Nothing was removed: only the Newsletter Editor or the Admin can remove a choice.' };
    if (error instanceof EditorRefused) return { status: 409, notice: `Nothing was removed: ${sentence(error.reason)}` };
    return unconfirmed(error, { href: KEEP_LINKS.choices, label: 'Look at the saved choices' }, 'removed') ?? { status: 503, unavailable: true, notice: 'Nothing was removed: the site could not reach its records just now. Try again in a few minutes.' };
  }
}

/** On the layout page, after a choice is saved. */
export const keptSaved = (params: URLSearchParams): string | undefined =>
  params.get('saved') === 'kept' ? 'Saved. The site uses this choice from now on, in every issue not frozen yet.' : params.get('saved') === 'already' ? 'This choice is already saved.' : undefined;

const SIGN_AGAIN = 'If a signed-off issue changes, it needs a new sign-off.';
/** F6: before the list of saved choices. */
export const REMOVE_NOTE = `Removing one changes every issue not frozen yet. ${SIGN_AGAIN}`;

/** On the list, after a removal. */
export const removedLine = (params: URLSearchParams): string | undefined =>
  params.get('removed') === '1' ? `The choice is removed. Its pieces go back to where they printed without it. ${SIGN_AGAIN}` : undefined;
