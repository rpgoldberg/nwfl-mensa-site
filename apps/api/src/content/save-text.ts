// ============================================================================
// The save rule for an item's text (PR2a; NEWS-SITE-ISSUE A5-A7, NEWS-RENDER
// N3): CreateItem and SaveDraft save every line break as LF (a CRLF or a lone
// CR pasted from Word is never refused), then refuse a title, summary, byline
// or text holding a character content/controls.ts refuses (the C0 and C1
// controls but tab and newline, and the bidi embeddings, overrides and
// isolates), with a message the officer can act on. Nothing is written.
// FIX-PR2A-1: the same rule holds for the other text the issue prints: an
// edition's title; an event's or a series' title, details, description and
// calendar note; a venue's name, address and city. NEWS-RENDER R2: a
// venue's phone. R3a: the period of the issue's figures.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import { refusedCharacter } from './controls.js';

export type TextField =
  | 'title'
  | 'summary'
  | 'byline'
  | 'text'
  // FIX-PR2A-1: the other text the issue prints (an edition, an event or series, a venue).
  | 'issueTitle'
  | 'details'
  | 'description'
  | 'statusNote'
  | 'venueName'
  | 'venueAddress'
  | 'venueCity'
  // NEWS-RENDER R2: a business venue's phone.
  | 'venuePhone'
  // NEWS-RENDER R3a: the period of the Treasurer's report or the membership figures.
  | 'period'
  // NEWS-RENDER R5b-2: a sign-off's send-back note (A26 S4).
  | 'signoffNote'
  // Event pictures.
  | 'caption'
  | 'altText'
  | 'credit';

const NAMES: Record<TextField, string> = {
  title: 'The title',
  summary: 'The summary',
  byline: 'The byline',
  text: 'The text',
  issueTitle: 'The issue title',
  details: 'The details',
  description: 'The description',
  statusNote: 'The note shown on the calendar',
  venueName: 'The venue name',
  venueAddress: 'The venue address',
  venueCity: 'The venue city',
  venuePhone: 'The venue phone',
  period: 'The period',
  signoffNote: 'The note',
  caption: 'The caption',
  altText: 'The description of the picture',
  credit: 'The name of who took it',
};

/** The fields of several lines: their message names the line. */
const LINED = new Set<TextField>(['text', 'details', 'description', 'signoffNote']);

/** `text` with each CRLF and lone CR as LF. */
export const asLf = (text: string): string => text.replace(/\r\n?/g, '\n');

const hex = (cp: number): string => `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;

/** Refuses, InvalidArgument, the first field holding a refused character: its name, its line in the text, and the code point. */
export function refuseHidden(fields: ReadonlyArray<readonly [TextField, string]>): void {
  for (const [field, value] of fields) {
    const cp = refusedCharacter(value);
    if (cp === null) continue;
    // The first refused character is the first of its kind in the value, so indexOf finds it.
    const where = LINED.has(field) ? ` on line ${value.slice(0, value.indexOf(String.fromCodePoint(cp))).split('\n').length}` : ' in it';
    throw new ConnectError(`${NAMES[field]} has a hidden character${where} (${hex(cp)}) that cannot be saved. Delete it, or type that part again by hand.`, Code.InvalidArgument);
  }
}
