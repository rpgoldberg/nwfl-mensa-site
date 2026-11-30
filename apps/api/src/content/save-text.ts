// ============================================================================
// The save rule for an item's text (PR2a; NEWS-SITE-ISSUE A5-A7, NEWS-RENDER
// N3): CreateItem and SaveDraft save every line break as LF (a CRLF or a lone
// CR pasted from Word is never refused), then refuse a title, summary, byline
// or text holding a character content/controls.ts refuses (the C0 and C1
// controls but tab and newline, and the bidi embeddings, overrides and
// isolates), with a message the officer can act on. Nothing is written.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import { refusedCharacter } from './controls.js';

export type TextField = 'title' | 'summary' | 'byline' | 'text';

const NAMES: Record<TextField, string> = { title: 'The title', summary: 'The summary', byline: 'The byline', text: 'The text' };

/** `text` with each CRLF and lone CR as LF. */
export const asLf = (text: string): string => text.replace(/\r\n?/g, '\n');

const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Refuses, InvalidArgument, the first field holding a refused character: its name, its line in the text, and the code point. */
export function refuseHidden(fields: ReadonlyArray<readonly [TextField, string]>): void {
  for (const [field, value] of fields) {
    const cp = refusedCharacter(value);
    if (cp === null) continue;
    // The first refused character is the first of its kind in the value, so indexOf finds it.
    const where = field === 'text' ? ` on line ${value.slice(0, value.indexOf(String.fromCodePoint(cp))).split('\n').length}` : ' in it';
    throw new ConnectError(`${NAMES[field]} has a hidden character${where} (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`, Code.InvalidArgument);
  }
}
