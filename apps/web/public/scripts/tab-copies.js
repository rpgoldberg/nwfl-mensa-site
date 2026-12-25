// What an officer typed and has not saved stays in this tab's sessionStorage (editor.js: an item's text;
// review.js: notes and answers), so that they find it again after a sign-in that ran out. Each entry's
// name carries a short tag of the person it belongs to (server/person.mjs). On every page, through
// account-menu.js:
//   - a page opened signed in (the header carries data-person) drops the entries of anybody else, and
//     any with no person in their name. Signed out, a page drops nothing: the text waits for its writer;
//   - Sign out drops them all, as the form is sent.
// Loaded as a same-origin module (CSP script-src 'self'); no inline script.

/** The two kinds of entry: src/lib/editor/writer.ts draftKey and reviewKey. */
const KINDS = ['nwfl-draft:', 'nwfl-review:'];

/** @typedef {Pick<Storage, 'length' | 'key' | 'removeItem'>} Tab */

/** Every name in the tab's storage; none when the browser will not give it. @param {() => Pick<Storage, 'length' | 'key'>} tab */
function names(tab) {
  try {
    const storage = tab();
    return Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '');
  } catch {
    return [];
  }
}

/** Drops both kinds of entry, all but those of `person`. @param {() => Tab} tab @param {string} [person] */
function drop(tab, person) {
  for (const name of names(tab)) {
    const kind = KINDS.find((k) => name.startsWith(k));
    if (kind !== undefined && (person === undefined || !name.startsWith(`${kind}${person}:`))) tab().removeItem(name);
  }
}

/**
 * The name an item's entry is already under, for a page that cannot know the person (their sign-in ran
 * out); '' when there is none.
 * @param {() => Pick<Storage, 'length' | 'key'>} tab @param {string} kind @param {string} item
 */
export const keptKey = (tab, kind, item) => (item === '' ? '' : (names(tab).find((name) => name.startsWith(kind) && name.endsWith(`:${item}`)) ?? ''));

/** @param {Pick<Document, 'querySelector' | 'addEventListener'>} doc @param {() => Tab} tab */
export function wireTabCopies(doc, tab) {
  const person = /** @type {HTMLElement | null} */ (doc.querySelector('[data-person]'))?.dataset['person'];
  if (person) drop(tab, person);
  doc.addEventListener('submit', (event) => {
    if (/** @type {Element} */ (event.target).getAttribute('action')?.startsWith('/sign-out')) drop(tab);
  });
}

if (typeof document !== 'undefined') wireTabCopies(document, () => window.sessionStorage);
