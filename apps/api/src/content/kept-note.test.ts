// L-ITEM fix round 2 (R1-N2): what a reviewer's note keeps, without a database. A note nobody can see is no
// note (it lifts no DROP); one of emoji, or of letters in any script, is kept. Written as escapes throughout.
import { describe, expect, it } from 'vitest';
import { BLANK, KEPT } from '../../test/helpers/seen-texts.js';
import { keptNote } from './link-gate.js';

describe('keptNote', () => {
  it.each(BLANK)('keeps a note made only of %s as no note', (_label, note) => {
    expect(keptNote(note)).toBeNull();
  });

  it.each(KEPT)('keeps a note of %s as it is', (_label, note) => {
    expect(keptNote(note)).toBe(note);
    expect(keptNote(` \u200b${note}\ufffc \u{1d159}\ufeff`)).toBe(`${note}\ufffc \u{1d159}`);
  });

  it('keeps the words of a note with hidden characters in and around them', () => {
    expect(keptNote(' \u202eFine\u200b by hand.\ufeff ')).toBe('Fine by hand.');
  });
});
