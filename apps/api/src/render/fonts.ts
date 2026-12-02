// ============================================================================
// NEWS-RENDER R0, D1 and item 10: the fonts the renderer ships, and what they
// can draw.
//
// D1: Atkinson Hyperlegible for the body (designed for low-vision readers) and
// Lexend for headings, the site's own two families (SIL Open Font License
// 1.1). A5: two fallback families after them, DejaVu Sans (Bitstream Vera
// licence and public domain) and monochrome Noto Emoji (OFL). Each family's
// licence file sits beside its fonts. Typst reads only these
// (--ignore-system-fonts; the image's Typst is built without embedded fonts,
// and TYPST_IGNORE_EMBEDDED_FONTS turns off those of the release binary CI
// tests with: typst.ts).
//   - Atkinson Hyperlegible: google/fonts ofl/atkinsonhyperlegible at
//     5e5a3e04a1af8effa6e5708e4e963a49faff93ab (the four static faces).
//   - Lexend: googlefonts/lexend fonts/lexend/ttf at
//     7894f02b2e7eabc48595f1d4eff3b17b48c6e651 (SemiBold, the site's heading
//     weight, and Bold).
//   - DejaVu Sans 2.37: dejavu-fonts-ttf-2.37.tar.bz2 (sha256 fa9ca4d1...),
//     the four DejaVuSans faces and LICENSE.
//   - Noto Emoji: google/fonts ofl/notoemoji at
//     8b0a1d0f5983c89bc2b93f1b5fb55f9e252744b5 (NotoEmoji[wght].ttf).
//
// Item 10: the fallbacks draw what they can; a character none draws is
// printed as a visible marker, [U+XXXX], and named in a glyph-missing warning
// that the proof shows (and the freeze refuses, R5). With --pdf-standard ua-1
// Typst refuses to build with a missing glyph, so a gap is never silent.
//
// The table is read from the shipped files themselves (their cmaps) when the
// renderer first needs it, so it cannot drift from the fonts in the image.
// For each family it is what EVERY face draws (DejaVu Sans Oblique lacks the
// Arabic its Regular has). A grapheme cluster is drawn when ONE family draws
// all of it: Typst falls back per cluster through the font list (the template
// names all four, theme.ts), and a cluster split over two families fails
// the ua-1 build. Whitespace and default-ignorable characters (joiners,
// variation selectors) count as drawn, being set without a glyph, all but
// NEED_A_GLYPH and any unassigned one. The full-coverage render test
// (test/render/render-items.test.ts, item 10) holds all of this to the real
// binary.
// ============================================================================
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/api/render/fonts from src/render or dist/render alike. */
export const FONTS_DIR = fileURLToPath(new URL('../../render/fonts', import.meta.url));

export type FontFamily = 'Atkinson Hyperlegible' | 'Lexend' | 'DejaVu Sans' | 'Noto Emoji';

export interface VendoredFont {
  file: string;
  family: FontFamily;
  sha256: string;
  licence: string;
}

export const FONTS: readonly VendoredFont[] = [
  { file: 'AtkinsonHyperlegible-Regular.ttf', family: 'Atkinson Hyperlegible', sha256: '7fb917c89019896d0b52ee84b7cbb3304c18cb90b19a62f5e32712bd23e97669', licence: 'OFL-Atkinson-Hyperlegible.txt' },
  { file: 'AtkinsonHyperlegible-Bold.ttf', family: 'Atkinson Hyperlegible', sha256: '5a3b0c8cc8ca545155150b4512a1fa248298df121c50d6557e651e61fbdab92f', licence: 'OFL-Atkinson-Hyperlegible.txt' },
  { file: 'AtkinsonHyperlegible-Italic.ttf', family: 'Atkinson Hyperlegible', sha256: '021beda4d3c6edfc78872e436d74009f9a1bcb294331908fe5747c61d3dcc514', licence: 'OFL-Atkinson-Hyperlegible.txt' },
  { file: 'AtkinsonHyperlegible-BoldItalic.ttf', family: 'Atkinson Hyperlegible', sha256: '7a46f1b0ef2f64b61065c1a6b5a11fcb9b019b44062d88ba121a083cc39e86bf', licence: 'OFL-Atkinson-Hyperlegible.txt' },
  { file: 'Lexend-SemiBold.ttf', family: 'Lexend', sha256: '204875848cc7981290a75f8be0e64b335b6d8f6ec6cc3ea05d907a37adab8b7b', licence: 'OFL-Lexend.txt' },
  { file: 'Lexend-Bold.ttf', family: 'Lexend', sha256: '4509838acc21f2c066e9874c9c5eb52b9b8cdac1771a9c1fe9e7e2cda41ce082', licence: 'OFL-Lexend.txt' },
  { file: 'DejaVuSans.ttf', family: 'DejaVu Sans', sha256: '7da195a74c55bef988d0d48f9508bd5d849425c1770dba5d7bfc6ce9ed848954', licence: 'LICENSE-DejaVu.txt' },
  { file: 'DejaVuSans-Bold.ttf', family: 'DejaVu Sans', sha256: 'e6476c1b80502924294eed40894c5b18e06c181444ca953e5334262df9c27724', licence: 'LICENSE-DejaVu.txt' },
  { file: 'DejaVuSans-Oblique.ttf', family: 'DejaVu Sans', sha256: '4af75fa16ee6d3ad43e1ecec41862c24954af26a55c6bb1ebb27bd486a50f5f4', licence: 'LICENSE-DejaVu.txt' },
  { file: 'DejaVuSans-BoldOblique.ttf', family: 'DejaVu Sans', sha256: 'eb436dca0c2594b73d8b603b892e374fdfd8d885d25ffb4f18df4c4c0b49e50f', licence: 'LICENSE-DejaVu.txt' },
  { file: 'NotoEmoji-wght.ttf', family: 'Noto Emoji', sha256: 'de6c18832938afc99caf132b39d6a30a19bac7f2e812e28db2535b4608d27551', licence: 'OFL-Noto-Emoji.txt' },
];

/** Each licence file, by sha256: the upstream text as shipped. */
export const LICENCES: Readonly<Record<string, string>> = {
  'OFL-Atkinson-Hyperlegible.txt': 'f32d22b3908fcad2c86a74000614ec22e6a7f66ea7e867e616026a27aebdc143',
  'OFL-Lexend.txt': '5da8505887d0fa7fe963445fd58852707fda34adfeb65af25c99d152bab285bd',
  'LICENSE-DejaVu.txt': '7a083b136e64d064794c3419751e5c7dd10d2f64c108fe5ba161eae5e5958a93',
  'OFL-Noto-Emoji.txt': '500bb1ccf43df7bbb522112f9133a52b16e1c35e809632f5d8609b179152de5b',
};

/** The code points a font's cmap maps to a glyph other than 0, from format 12 if it has one, else format 4. */
export function readCmap(font: Buffer): Set<number> {
  const tables = font.readUInt16BE(4);
  let cmap = -1;
  for (let i = 0; i < tables; i++) {
    if (font.toString('latin1', 12 + i * 16, 16 + i * 16) === 'cmap') cmap = font.readUInt32BE(20 + i * 16);
  }
  if (cmap < 0) throw new Error('the font has no cmap table');
  const subtables = new Map<string, number>();
  for (let i = 0; i < font.readUInt16BE(cmap + 2); i++) {
    const at = cmap + 4 + i * 8;
    const offset = cmap + font.readUInt32BE(at + 4);
    subtables.set(`${font.readUInt16BE(at)}/${font.readUInt16BE(at + 2)}/${font.readUInt16BE(offset)}`, offset);
  }
  const wide = subtables.get('3/10/12') ?? subtables.get('0/4/12');
  if (wide !== undefined) return format12(font, wide);
  const bmp = subtables.get('3/1/4') ?? subtables.get('0/3/4');
  if (bmp !== undefined) return format4(font, bmp);
  throw new Error('the font has no Unicode cmap it can read');
}

function format12(font: Buffer, at: number): Set<number> {
  const out = new Set<number>();
  for (let i = 0; i < font.readUInt32BE(at + 12); i++) {
    const group = at + 16 + i * 12;
    const start = font.readUInt32BE(group);
    const glyph = font.readUInt32BE(group + 8);
    for (let cp = start; cp <= font.readUInt32BE(group + 4); cp++) if (glyph + cp - start !== 0) out.add(cp);
  }
  return out;
}

function format4(font: Buffer, at: number): Set<number> {
  const out = new Set<number>();
  const segments = font.readUInt16BE(at + 6) / 2;
  const ends = at + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const ranges = deltas + segments * 2;
  for (let i = 0; i < segments; i++) {
    const start = font.readUInt16BE(starts + i * 2);
    const end = font.readUInt16BE(ends + i * 2);
    const delta = font.readUInt16BE(deltas + i * 2);
    const range = font.readUInt16BE(ranges + i * 2);
    for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
      let glyph: number;
      if (range === 0) glyph = (cp + delta) & 0xffff;
      else {
        const raw = font.readUInt16BE(ranges + i * 2 + range + (cp - start) * 2);
        glyph = raw === 0 ? 0 : (raw + delta) & 0xffff;
      }
      if (glyph !== 0) out.add(cp);
    }
  }
  return out;
}

/** What the shipped fonts can draw. */
export interface Coverage {
  /** The code points of `text` in clusters no one family draws, each once, ascending (see the header for which). */
  missing(text: string): number[];
}

const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });
const WITHOUT_GLYPH = /[\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;
const UNASSIGNED = /\p{Cn}/u;
/**
 * Whitespace and default-ignorable characters Typst 0.15.1 does NOT set without a glyph: each failed the
 * ua-1 build (measured one by one over all 409 such characters outside the fonts, after a letter, after a
 * space, at a paragraph's start and end, bold, italic and in a Lexend heading). U+FEFF Typst refuses
 * outright in a PDF/UA document; the normaliser removes it (content/controls.ts).
 */
const NEED_A_GLYPH: ReadonlySet<number> = new Set([0x1680, 0x180f, 0xfeff]);
const drawnWithoutGlyph = (ch: string, cp: number): boolean => WITHOUT_GLYPH.test(ch) && !UNASSIGNED.test(ch) && !NEED_A_GLYPH.has(cp);

/** The coverage of these fonts: per family, what every face draws; a cluster drawn when one family draws all of it. */
export function coverageOf(fonts: ReadonlyArray<{ family: string; bytes: Buffer }>): Coverage {
  const faces = new Map<string, Array<Set<number>>>();
  for (const font of fonts) faces.set(font.family, [...(faces.get(font.family) ?? []), readCmap(font.bytes)]);
  const families = [...faces.values()].map(([first, ...rest]) => new Set([...(first as Set<number>)].filter((cp) => rest.every((cmap) => cmap.has(cp)))));
  const anywhere = (cp: number): boolean => families.some((family) => family.has(cp));
  return {
    missing(text) {
      const out = new Set<number>();
      for (const { segment } of GRAPHEMES.segment(text)) {
        const cps = [...segment].flatMap((ch) => {
          const cp = ch.codePointAt(0) as number;
          return drawnWithoutGlyph(ch, cp) ? [] : [cp];
        });
        if (cps.length === 0 || families.some((family) => cps.every((cp) => family.has(cp)))) continue;
        const nowhere = cps.filter((cp) => !anywhere(cp));
        for (const cp of nowhere.length > 0 ? nowhere : cps) out.add(cp);
      }
      return [...out].sort((a, b) => a - b);
    },
  };
}

/** The coverage of the vendored fonts (FONTS, in FONTS_DIR). */
export function loadCoverage(dir: string = FONTS_DIR): Coverage {
  return coverageOf(FONTS.map((font) => ({ family: font.family, bytes: readFileSync(path.join(dir, font.file)) })));
}
