// @ts-check
// A person as a page may name them to its own scripts: a short tag made from their subject, never the
// subject itself. The tab keeps an officer's unsent text and answers under it (public/scripts/tab-copies.js).
import { createHash } from 'node:crypto';

/** @param {string} subject the session's sub */
export const personTag = (subject) => createHash('sha256').update(`nwfl-tab:${subject}`).digest('hex').slice(0, 16);
