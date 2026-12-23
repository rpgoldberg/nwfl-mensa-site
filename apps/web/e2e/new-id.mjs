// @ts-check
// new_id as the API answers it (its db/new-id.ts), for the stand-in's three calls that make something: a form sent
// twice makes one, and says so the second time. A title that ends in ANSWER_LOST is saved, and its answer then lost
// (UNKNOWN), as when the database does not say whether it saved.
import { Code, ConnectError } from '@connectrpc/connect';

export const ANSWER_LOST = '(answer lost)';
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** What was made with an id of its form's own, by whom. @type {Map<string, { kind: string, sub: string }>} */
const made = new Map();

/**
 * @template T
 * @param {string} kind @param {string} id the request's new_id @param {string} sub the caller @param {string} title
 * @param {(id: string | undefined) => T} make @param {(id: string) => T} stored
 * @returns {{ is: T, already: boolean }}
 */
export function once(kind, id, sub, title, make, stored) {
  if (id === '') return { is: make(undefined), already: false };
  if (!V4.test(id)) throw new ConnectError('new_id is not a version 4 id', Code.InvalidArgument);
  const before = made.get(id);
  if (before !== undefined) {
    if (before.kind !== kind || before.sub !== sub) throw new ConnectError('this form cannot be sent again: open the page again and start from there', Code.FailedPrecondition);
    return { is: stored(id), already: true };
  }
  const is = make(id);
  made.set(id, { kind, sub });
  if (title.trim().endsWith(ANSWER_LOST)) throw new ConnectError('the database did not say whether the change was saved: check before you try again', Code.Unknown);
  return { is, already: false };
}
