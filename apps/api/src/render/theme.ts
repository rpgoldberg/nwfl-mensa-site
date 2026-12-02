// ============================================================================
// NEWS-RENDER R0, D1: the issue's look as tokens, handed to the template in
// its data (prepare.ts), so a change of look is a change here only.
//   - Atkinson Hyperlegible for the body, Lexend for headings, each falling
//     back to the other, then DejaVu Sans, then Noto Emoji (fonts.ts, A5);
//   - body text 11 pt, and nothing under 9 pt (the reference prints 7-8 pt
//     fine print and 8 pt calendars);
//   - banner red #B00000: the reference's pure red on white is under 4.5:1 at
//     13 pt bold. Every text colour here keeps at least 4.5:1 against the
//     background it is printed on (theme.test.ts, item 9).
// ============================================================================

export const THEME = {
  /** Typst's font lists: it falls back per cluster through them (fonts.ts). */
  bodyFonts: ['Atkinson Hyperlegible', 'Lexend', 'DejaVu Sans', 'Noto Emoji'],
  headingFonts: ['Lexend', 'Atkinson Hyperlegible', 'DejaVu Sans', 'Noto Emoji'],
  /** Points. */
  bodySize: 11,
  /** Points: the floor, nothing printed smaller. */
  floorSize: 9,
  boxTitleSize: 12,
  titleSize: 16,
  colours: {
    text: '#000000',
    paper: '#FFFFFF',
    banner: '#B00000',
    link: '#0000EE',
    boxTitleFill: '#D9D9D9',
  },
} as const;

/** The text colours and what each is printed on. */
export const TEXT_ON: ReadonlyArray<readonly [keyof typeof THEME.colours, keyof typeof THEME.colours]> = [
  ['text', 'paper'],
  ['text', 'boxTitleFill'],
  ['banner', 'paper'],
  ['link', 'paper'],
];

const channel = (hex: string, at: number): number => {
  const c = parseInt(hex.slice(at, at + 2), 16) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const luminance = (hex: string): number => 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);

/** WCAG 2 contrast ratio of two #RRGGBB colours. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
