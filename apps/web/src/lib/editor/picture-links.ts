// The addresses of the officers' picture pages.
import type { EditorItem } from '../api/editor';
import { EDIT_LINKS } from './writer';

const HOME = '/officer-area/pictures';
export const PICTURE_LINKS = {
  list: HOME,
  create: `${HOME}/new`,
  rule: `${HOME}/rule`,
  set: (id: string) => `${HOME}/${id}`,
  add: (id: string) => `${HOME}/${id}/add`,
  preview: (id: string) => `${HOME}/${id}/preview`,
  /** On to the first picture with an open question. */
  next: (id: string) => `${HOME}/${id}?go=questions`,
  /** The questions about one picture. */
  picture: (id: string, picture: string) => `${HOME}/${id}/${picture}`,
  /** Taking one down for good; `set`: the set the officer came from. */
  takeDown: (picture: string, set?: string) => `${HOME}/take-down/${picture}${set === undefined ? '' : `?set=${set}`}`,
  /** Its bytes, for officers. */
  copy: (id: string, picture: string, size: '512' | '1024') => `${HOME}/${id}/${picture}/${size}`,
  /** Where the copies of one are, for the pages' own component (EventPicture). */
  copies: (id: string, picture: string) => `${HOME}/${id}/${picture}`,
} as const;

/** Where a piece in the officers' lists opens: a picture set on its own page, everything else in the editor. */
export const openLink = (item: Pick<EditorItem, 'id' | 'kind'>): string => (item.kind === 'picture_set' ? PICTURE_LINKS.set(item.id) : EDIT_LINKS.edit(item.id));

/** Said beside every way to add a picture. */
export const KEEP_COPY = 'Keep your own copy. We do not keep the original.';
/** Said while the sets are closed, or not known to be open: there is then no link to them, and no form for a new one. */
export const SETS_SOON = 'Event pictures come soon. No set can be started yet.';
/** Said on every page while the sets are closed, for one that was started before. */
export const SETS_CLOSED = 'Event pictures come soon. This set cannot be sent for approval yet.';
