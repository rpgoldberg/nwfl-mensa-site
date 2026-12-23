// The id a form for something new carries (the API's new_id): made when the page is opened, kept while the form is
// shown again, and the new thing's own id once saved. So the same form sent twice makes one thing.
import { randomUUID } from 'node:crypto';

/** The form's hidden field. */
export const NEW_ID = 'new_id';
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The id the posted form carries; a fresh one for a page just opened, or a form that holds none. */
export function newIdOf(field?: (name: string) => string | undefined): string {
  const sent = field?.(NEW_ID) ?? '';
  return V4.test(sent) ? sent : randomUUID();
}

const plain = (text: string | undefined): string => (text ?? '').replace(/\r\n?/g, '\n').trim();
/** Whether every text typed is as it is stored; the API trims, and stores line breaks as LF. */
export const sameTexts = (pairs: readonly (readonly [string | undefined, string | undefined])[]): boolean => pairs.every(([typed, stored]) => plain(typed) === plain(stored));

/** For a form sent again as it was: it is there once. */
export const MADE_ONCE = 'This was already saved the first time you sent it. It is there once.';
/** For a form sent again with something else in it; the form then stands ready to add another. */
export const madeBefore = (title: string, noun: 'event' | 'item'): string =>
  `Nothing new was saved. You already used this form to add “${title}”. To change that one, open it. To add another ${noun}, use the button at the end of this form.`;
