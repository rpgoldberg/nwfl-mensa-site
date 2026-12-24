// What the officers' pages of one picture set share: opening it as this officer may, and the words for a save that was not made.
import type { PictureSetVersion } from '../../gen/nwfl/mensa/v1/pictures_pb.js';
import type { Session } from '../../../server/session.mjs';
import { ApiNotFound, type Reader } from '../api/client';
import { DraftChanged, type EditorApi, type EditorItem, EditorRefused, NotAllowed, SignInAgain } from '../api/editor';
import type { OfficerPicturesApi } from '../api/officer-pictures';
import { type Look, unconfirmed } from '../not-confirmed';
import { PICTURE_LINKS } from './picture-links';
import { baseOf, versionIn } from './picture-set';
import { type RosterOffice, mayWriteFor, postingOffices } from './writer';

export interface OpenSet {
  view: 'set';
  item: EditorItem;
  title: string;
  roster: RosterOffice[];
  version: PictureSetVersion;
  base: string;
  /** Whether sets can be sent for approval at all; true when that could not be read, as the API says so again then. */
  open: boolean;
}
export interface Deps {
  editor: EditorApi | undefined;
  pictures: OfficerPicturesApi | undefined;
  reader: Reader | undefined;
}

/** The set for whoever writes for its office. Somebody else's, another kind of piece or no such one: not found, all alike. */
export async function openSet({ editor, pictures, reader }: Deps, session: Pick<Session, 'groups'>, id: string): Promise<OpenSet | { view: 'not_found' | 'sign_in' | 'unavailable' }> {
  if (editor === undefined || pictures === undefined) return { view: 'unavailable' };
  if (reader === undefined) return { view: 'sign_in' };
  try {
    const [roster, item] = await Promise.all([editor.offices(), editor.getWorkingItem(reader, id)]);
    if (item.kind !== 'picture_set' || !mayWriteFor(postingOffices(session.groups, roster), item)) return { view: 'not_found' };
    const [set, rule] = await Promise.all([pictures.set(reader, id), pictures.rule(reader).catch(() => undefined)]);
    const version = versionIn(set)!;
    return { view: 'set', item, title: (item.working ?? item.live)?.title ?? 'Pictures', roster, version, base: baseOf(version), open: rule?.setsOpen ?? true };
  } catch (error) {
    if (error instanceof ApiNotFound || error instanceof NotAllowed) return { view: 'not_found' };
    return { view: error instanceof SignInAgain ? 'sign_in' : 'unavailable' };
  }
}

/** For a button pressed as the set could not be opened: that nothing came of it. `done`: "changed" or "sent". */
export const nothingDone = (view: 'sign_in' | 'unavailable', done: 'changed' | 'sent'): NotSaved =>
  view === 'sign_in' ? { status: 401, text: `Your sign-in has run out. Nothing was ${done}.`, signIn: true } : { status: 503, text: `Nothing was ${done}: the site could not reach its records just now. Try again in a few minutes.` };
/** On the way back from a sign-in for a button pressed with no session at all (?done=not). */
export const hadRunOut = (nothing: string): string => `Your sign-in had run out, so ${nothing}. If you still want it, press the button again.`;

export interface NotSaved {
  status: number;
  text: string;
  look?: Look;
  signIn?: true;
  /** It may have been saved: nothing on the page may say that it was not. */
  unsure?: true;
}
const CHANGED = 'Nothing was saved: someone else changed this set since you opened it.';
/** `kept`: what was typed is still on the page. */
export function notSaved(error: unknown, id: string, kept = false): NotSaved {
  const still = kept ? ' Your answers are still here.' : '';
  const latest: Look = { href: PICTURE_LINKS.set(id), label: 'Open the latest version' };
  if (error instanceof SignInAgain) return { status: 401, text: `Your sign-in has run out, so nothing was saved.${still}`, signIn: true };
  if (error instanceof DraftChanged) return { status: 409, text: `${CHANGED}${still}`, look: latest };
  if (error instanceof EditorRefused) return { status: 400, text: `Nothing was saved: ${error.reason}` };
  if (error instanceof NotAllowed) return { status: 403, text: 'Nothing was saved: only the office of this set, or the Admin, can change it.' };
  if (error instanceof ApiNotFound) return { status: 404, text: 'Nothing was saved: this set is no longer there.' };
  const lost = unconfirmed(error, { href: PICTURE_LINKS.set(id), label: 'Look at the set' });
  if (lost) return { status: lost.status, text: lost.notice, look: lost.look, unsure: true };
  return { status: 503, text: `Nothing was saved: the site could not reach its records just now.${still} Try again in a few minutes.` };
}
/** The page showed another version than there is now: nothing is sent. */
export const changedSince = (id: string, kept = false): NotSaved => notSaved(new DraftChanged('SavePictureSet'), id, kept);
