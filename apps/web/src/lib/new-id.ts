// The id a form for something new carries (the API's new_id), and the new thing's own id once saved: the same form sent
// twice makes one thing. It is in the form's address (?form=<id>), so a reload and the browser's Back hold the same one,
// with no script; a page opened without one goes on to an address with a fresh one.
import { createHash, randomUUID } from 'node:crypto';

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const freshId = (): string => randomUUID();
/**
 * The id a used form goes on with, made of the used one, the person, the day (Central) and what they typed: a browser's
 * Back may ask for that page again, and it then holds the same next id, so a press on each adds one. Another day, or
 * other words, is another thing to add, with an id of its own at once.
 */
export function nextId(used: string, person: string, today: string, typed: object): string {
  const bytes = createHash('sha256').update(JSON.stringify([used, person, today, typed])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
/** The id in a form's address, if it holds one. */
export function idIn(url: URL): string | undefined {
  const id = url.searchParams.get('form') ?? '';
  return V4.test(id) ? id : undefined;
}
/** The address of the form at `path` with this id: where it is shown, and where it posts. */
export const formAt = (path: string, id: string): string => `${path}?form=${id}`;
/** A form just opened: on to its own address, which nothing keeps. */
export const openForm = (path: string): Response => new Response(null, { status: 303, headers: { Location: formAt(path, freshId()), 'Cache-Control': 'private, no-store' } });

const plain = (text: string | undefined): string => (text ?? '').replace(/\r\n?/g, '\n').trim();
/** Whether every text typed is as it is stored; the API trims, and stores line breaks as LF. */
export const sameTexts = (pairs: readonly (readonly [string | undefined, string | undefined])[]): boolean => pairs.every(([typed, stored]) => plain(typed) === plain(stored));

/** For a form sent again as it was: it is there once. */
export const MADE_ONCE = 'This was already saved the first time you sent it. It is there once.';
/** For a form sent again with something else in it; the form then stands ready to add another. */
export const madeBefore = (title: string, noun: 'event' | 'item'): string =>
  `Nothing new was saved. You already used this form to add “${title}”. What you typed is still here. To change that one, open it. To add this as a new ${noun}, press the button at the end of the form.`;
/** For a form whose id something else has (the API's one refusal, FormUsed); it then stands ready with a fresh one. */
export const USED_BEFORE = 'Nothing is saved yet: this form was used before. What you typed is still here. To add it as a new entry, press the button at the end of the form.';
/** Where to look for something new whose save was not confirmed: the save may still be under way, so what to do if it is not there. */
export const NOT_THERE = 'If that page is not found, press the button again: it will not be added twice.';
