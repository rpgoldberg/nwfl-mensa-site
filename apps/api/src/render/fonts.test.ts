// NEWS-RENDER R0, item 10 and D1: the vendored fonts, their licences, and what they can draw.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FONTS, FONTS_DIR, LICENCES, coverageOf, loadCoverage, readCmap } from './fonts.js';

/** An sfnt with one table, 'cmap', holding the given subtables (platform, encoding, bytes). */
function sfnt(subtables: Array<[number, number, Buffer]>): Buffer {
  const header = Buffer.alloc(4 + subtables.length * 8);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(subtables.length, 2);
  let offset = header.length;
  subtables.forEach(([platform, encoding, bytes], i) => {
    header.writeUInt16BE(platform, 4 + i * 8);
    header.writeUInt16BE(encoding, 6 + i * 8);
    header.writeUInt32BE(offset, 8 + i * 8);
    offset += bytes.length;
  });
  const cmap = Buffer.concat([header, ...subtables.map(([, , bytes]) => bytes)]);
  const dir = Buffer.alloc(12 + 16);
  dir.writeUInt32BE(0x00010000, 0);
  dir.writeUInt16BE(1, 4);
  dir.write('cmap', 12, 'latin1');
  dir.writeUInt32BE(28, 20);
  dir.writeUInt32BE(cmap.length, 24);
  return Buffer.concat([dir, cmap]);
}

/** A format 4 subtable: segments [start, end, delta, glyphs | null] (glyphs: an idRangeOffset array). */
function format4(segments: Array<[number, number, number, number[] | null]>): Buffer {
  const all = [...segments, [0xffff, 0xffff, 1, null] as [number, number, number, null]];
  const n = all.length;
  const glyphArrays = all.map(([, , , glyphs]) => glyphs ?? []);
  const size = 16 + n * 8 + glyphArrays.reduce((sum, g) => sum + g.length * 2, 0);
  const b = Buffer.alloc(size);
  b.writeUInt16BE(4, 0);
  b.writeUInt16BE(size, 2);
  b.writeUInt16BE(n * 2, 6);
  const ends = 14;
  const starts = ends + n * 2 + 2;
  const deltas = starts + n * 2;
  const ranges = deltas + n * 2;
  let glyphAt = ranges + n * 2;
  all.forEach(([start, end, delta, glyphs], i) => {
    b.writeUInt16BE(end, ends + i * 2);
    b.writeUInt16BE(start, starts + i * 2);
    b.writeUInt16BE(delta & 0xffff, deltas + i * 2);
    if (glyphs === null) {
      b.writeUInt16BE(0, ranges + i * 2);
    } else {
      b.writeUInt16BE(glyphAt - (ranges + i * 2), ranges + i * 2);
      for (const g of glyphs) {
        b.writeUInt16BE(g, glyphAt);
        glyphAt += 2;
      }
    }
  });
  return b;
}

/** A format 12 subtable: groups [start, end, startGlyph]. */
function format12(groups: Array<[number, number, number]>): Buffer {
  const b = Buffer.alloc(16 + groups.length * 12);
  b.writeUInt16BE(12, 0);
  b.writeUInt32BE(b.length, 4);
  b.writeUInt32BE(groups.length, 12);
  groups.forEach(([start, end, glyph], i) => {
    b.writeUInt32BE(start, 16 + i * 12);
    b.writeUInt32BE(end, 20 + i * 12);
    b.writeUInt32BE(glyph, 24 + i * 12);
  });
  return b;
}

describe('readCmap', () => {
  it('reads a format 4 subtable, by delta and by glyph array, and leaves out what maps to glyph 0', () => {
    const font = sfnt([[3, 1, format4([[0x41, 0x43, 10, null], [0x61, 0x63, 0, [5, 0, 7]], [0x30, 0x30, -0x30, null]])]]);
    expect([...readCmap(font)].sort((a, b) => a - b)).toEqual([0x41, 0x42, 0x43, 0x61, 0x63]);
  });

  it('prefers a format 12 subtable, which reaches beyond the BMP', () => {
    const font = sfnt([
      [3, 1, format4([[0x41, 0x41, 1, null]])],
      [3, 10, format12([[0x1f989, 0x1f98a, 3], [0x42, 0x42, 0]])],
    ]);
    expect([...readCmap(font)].sort((a, b) => a - b)).toEqual([0x1f989, 0x1f98a]);
  });

  it('takes a Unicode-platform subtable when there is no Windows one', () => {
    expect([...readCmap(sfnt([[0, 3, format4([[0x41, 0x41, 1, null]])]]))]).toEqual([0x41]);
  });

  it('refuses a font with no cmap, or none it can read', () => {
    const noCmap = sfnt([[3, 1, format4([])]]);
    noCmap.write('xxxx', 12, 'latin1');
    expect(() => readCmap(noCmap)).toThrow(/no cmap/);
    const format6 = Buffer.alloc(8);
    format6.writeUInt16BE(6, 0);
    expect(() => readCmap(sfnt([[3, 1, format6]]))).toThrow(/no Unicode cmap/);
    expect(() => readCmap(sfnt([[1, 0, format4([])]]))).toThrow(/no Unicode cmap/);
  });
});

describe('the vendored fonts (D1, item 10)', () => {
  it('holds exactly the fonts the manifest names, by sha256, each family beside its licence', () => {
    const files = readdirSync(FONTS_DIR).sort();
    const listed = [...FONTS.map((f) => f.file), ...new Set(FONTS.map((f) => f.licence))].sort();
    expect(files).toEqual(listed);
    for (const font of FONTS) {
      const sha = createHash('sha256').update(readFileSync(path.join(FONTS_DIR, font.file))).digest('hex');
      expect(sha, font.file).toBe(font.sha256);
    }
    for (const [licence, sha] of Object.entries(LICENCES)) expect(createHash('sha256').update(readFileSync(path.join(FONTS_DIR, licence))).digest('hex'), licence).toBe(sha);
    expect(new Set(FONTS.map((f) => f.family))).toEqual(new Set(['Atkinson Hyperlegible', 'Lexend', 'DejaVu Sans', 'Noto Emoji']));
  });

  it('draws Latin text, and through the fallbacks an owl, a smiley, a check mark, Hebrew and a family emoji', () => {
    const coverage = loadCoverage();
    expect(coverage.missing('Pensa Mensa, Zoë Ångström, 1–2 “quotes” …')).toEqual([]);
    expect(coverage.missing('\u{1f989} \u{1f600} ✓ עב \u{1f469}\u200d\u{1f469}\u200d\u{1f467} ❤\ufe0f Ạ')).toEqual([]);
  });

  it('leaves out what no shipped font has (CJK, Arabic in every DejaVu face)', () => {
    expect(loadCoverage().missing('kanji 漢 中 ا')).toEqual([0x627, 0x4e2d, 0x6f22]);
  });

  it('counts whitespace and default-ignorable characters as drawn: Typst sets them without a glyph', () => {
    expect(loadCoverage().missing('a\tb\u3000c\u2028d\u200de\ufe0ff\u2060g\u180bh')).toEqual([]);
  });

  it('except the two Typst measured as needing a glyph, and unassigned ones', () => {
    expect(loadCoverage().missing('\u1680 \u180f ⁥ \u{e0002}')).toEqual([0x1680, 0x180f, 0x2065, 0xe0002]);
  });

  it('draws a cluster only when one family has all of it (Typst falls back per cluster, through the font list)', () => {
    const coverage = loadCoverage();
    // Atkinson lacks U+0335; Lexend has Z and U+0335 both.
    expect(coverage.missing('Z\u0335')).toEqual([]);
    // Noto Emoji has the owl and no combining acute; the others have the acute and no owl.
    expect(coverage.missing('\u{1f989}\u0301')).toEqual([0x301, 0x1f989]);
    // A character no family has: that one is named.
    expect(coverage.missing('漢\u0301')).toEqual([0x6f22]);
  });

  it('is, for each family, what every face of it draws', () => {
    const regular = readFileSync(path.join(FONTS_DIR, 'DejaVuSans.ttf'));
    const oblique = readFileSync(path.join(FONTS_DIR, 'DejaVuSans-Oblique.ttf'));
    const arabic = 'ا';
    expect(coverageOf([{ family: 'DejaVu Sans', bytes: regular }]).missing(arabic)).toEqual([]);
    expect(coverageOf([{ family: 'DejaVu Sans', bytes: regular }, { family: 'DejaVu Sans', bytes: oblique }]).missing(arabic)).toEqual([0x627]);
    expect(coverageOf([]).missing('A')).toEqual([0x41]);
  });
});
