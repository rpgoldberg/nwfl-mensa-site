// PR2a's save rule over content/controls.ts: line breaks saved as LF, and the officer's message for a
// refused character, naming the field, the line in the text, and the code point.
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { asLf, refuseHidden } from './save-text.js';

const refusal = (run: () => void): ConnectError => {
  try {
    run();
  } catch (error) {
    return error as ConnectError;
  }
  throw new Error('not refused');
};

describe('asLf', () => {
  it('turns CRLF and a lone CR into LF, and leaves LF alone', () => {
    expect(asLf('a\r\nb\rc\nd\r\n\r\n')).toBe('a\nb\nc\nd\n\n');
    expect(asLf('plain')).toBe('plain');
  });
});

describe('refuseHidden', () => {
  it('passes text with none, tabs, newlines, joiners and bidi marks', () => {
    expect(() => refuseHidden([['title', 'A\tb \u200d\u200c\u200e\u200f\u061c\ufeff'], ['text', 'one\ntwo']])).not.toThrow();
  });

  it('refuses the first field with a hidden character, InvalidArgument, in words for the officer', () => {
    const error = refusal(() => refuseHidden([['title', 'fine'], ['summary', 'bad\u202ehere'], ['byline', '\u0007']]));
    expect(error.code).toBe(Code.InvalidArgument);
    expect(error.rawMessage).toBe('The summary has a hidden character in it (U+202E) that cannot be saved. Delete it, or type that part again by hand.');
  });

  it('names the line of the text, counting from 1', () => {
    expect(refusal(() => refuseHidden([['text', 'one\ntwo\nthr\u0085ee']])).rawMessage).toBe(
      'The text has a hidden character on line 3 (U+0085) that cannot be saved. Delete it, or type that part again by hand.',
    );
    expect(refusal(() => refuseHidden([['text', '\u2066first']])).rawMessage).toMatch(/^The text has a hidden character on line 1 \(U\+2066\)/);
  });
});

describe('refuseHidden on the other printed text (FIX-PR2A-1)', () => {
  it.each([
    ['issueTitle', 'The issue title'],
    ['statusNote', 'The note shown on the calendar'],
    ['venueName', 'The venue name'],
    ['venueAddress', 'The venue address'],
    ['venueCity', 'The venue city'],
  ] as const)('names %s in words for the officer', (field, words) => {
    expect(refusal(() => refuseHidden([[field, 'a\u202eb']])).rawMessage).toBe(
      `${words} has a hidden character in it (U+202E) that cannot be saved. Delete it, or type that part again by hand.`,
    );
  });

  it.each([
    ['details', 'The details'],
    ['description', 'The description'],
  ] as const)('names the line of %s, as for the text', (field, words) => {
    expect(refusal(() => refuseHidden([[field, 'one\ntw\u0007o']])).rawMessage).toBe(
      `${words} has a hidden character on line 2 (U+0007) that cannot be saved. Delete it, or type that part again by hand.`,
    );
  });
});
