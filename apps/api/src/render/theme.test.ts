// NEWS-RENDER R0, D1 and item 9 (the colour half): the theme tokens.
import { describe, expect, it } from 'vitest';
import { FONTS } from './fonts.js';
import { TEXT_ON, THEME, contrast } from './theme.js';

describe('THEME (D1)', () => {
  it('sets the body at 11 pt in Atkinson Hyperlegible, headings in Lexend, and a 9 pt floor', () => {
    expect(THEME).toMatchObject({ bodySize: 11, floorSize: 9 });
    expect(THEME.bodyFonts[0]).toBe('Atkinson Hyperlegible');
    expect(THEME.headingFonts[0]).toBe('Lexend');
    for (const size of [THEME.bodySize, THEME.boxTitleSize, THEME.titleSize]) expect(size).toBeGreaterThanOrEqual(THEME.floorSize);
  });

  it('falls back, in both lists, through the site\u2019s other family, then DejaVu Sans, then Noto Emoji: every vendored family, no other (A5)', () => {
    expect(THEME.bodyFonts).toEqual(['Atkinson Hyperlegible', 'Lexend', 'DejaVu Sans', 'Noto Emoji']);
    expect(THEME.headingFonts).toEqual(['Lexend', 'Atkinson Hyperlegible', 'DejaVu Sans', 'Noto Emoji']);
    expect(new Set(THEME.bodyFonts)).toEqual(new Set(FONTS.map((font) => font.family)));
  });

  it('keeps every text colour at 4.5:1 or more against what it is printed on', () => {
    for (const [fg, bg] of TEXT_ON) expect(contrast(THEME.colours[fg], THEME.colours[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
  });

  it('measures contrast as WCAG 2 does: black on white is 21:1, and the reference’s pure red is under 4.5:1', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrast('#FFFFFF', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#FF0000', '#FFFFFF')).toBeLessThan(4.5);
    expect(THEME.colours.banner).toBe('#B00000');
  });
});
