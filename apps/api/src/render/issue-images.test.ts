// NEWS-RENDER R1 (S9): a stored picture is printed as a fresh PNG of its pixels: no EXIF, GPS, XMP or text
// chunk of the upload survives; blur and hide follow the image policy. Every picture here is made up.
import { deflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { BLUR_MAX } from '../pdf/images.js';
import { MAX_PIXELS, MAX_SIDE, decodeJpeg, decodePng, encodePng, printImage } from './issue-images.js';

const EXIF_CANARY = 'GPSCanaryExif7731';
const XMP_CANARY = 'XmpCanaryCreator5521';
const TEXT_CANARY = 'PngTextCanary9043';

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Buffer): number => {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = (width: number, height: number, colour: number, depth = 8, interlace = 0): Buffer => {
  const h = Buffer.alloc(13);
  h.writeUInt32BE(width, 0);
  h.writeUInt32BE(height, 4);
  h[8] = depth;
  h[9] = colour;
  h[12] = interlace;
  return chunk('IHDR', h);
};

/** A PNG of `rows` (each row: its filter byte, then the filtered samples), with extra chunks before IDAT. */
function png(width: number, height: number, colour: number, rows: number[][], extra: Buffer[] = [], options: { depth?: number; interlace?: number; plte?: Buffer } = {}): Buffer {
  return Buffer.concat([
    SIGNATURE,
    ihdr(width, height, colour, options.depth, options.interlace),
    ...(options.plte === undefined ? [] : [chunk('PLTE', options.plte)]),
    ...extra,
    chunk('IDAT', deflateSync(Buffer.from(rows.flat()))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The chunk types of a PNG, in order. */
function chunkTypes(bytes: Buffer): string[] {
  const types: string[] = [];
  for (let at = 8; at + 8 <= bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    types.push(bytes.toString('latin1', at + 4, at + 8));
    at += 12 + length;
  }
  return types;
}

/** A 4 x 2 RGB picture, filter 0 rows. */
const RGB_ROWS = [
  [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120],
  [0, 200, 190, 180, 170, 160, 150, 140, 130, 120, 110, 100, 90],
];
const RGB_PIXELS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 200, 190, 180, 170, 160, 150, 140, 130, 120, 110, 100, 90];

const tagged = (): Buffer[] => [
  chunk('tEXt', Buffer.from(`Comment\0${TEXT_CANARY}`, 'latin1')),
  chunk('eXIf', Buffer.from(`MM\0*GPSLatitude ${EXIF_CANARY}`, 'latin1')),
  chunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta><dc:creator>${XMP_CANARY}</dc:creator></x:xmpmeta>`, 'latin1')),
];

/** A JPEG with an EXIF segment (GPS) and an XMP segment after its JFIF header. */
function taggedJpeg(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4, 0);
  for (let p = 0; p < width * height; p++) data.set([30 + (p % 7) * 20, 120, 200 - (p % 5) * 30, 255], p * 4);
  const plain = Buffer.from(jpeg.encode({ data, width, height }, 90).data);
  const segment = (marker: number, payload: string): Buffer => {
    const body = Buffer.from(payload, 'latin1');
    const head = Buffer.from([0xff, marker, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
  };
  const exif = segment(0xe1, `Exif\0\0MM\0*GPSLatitude ${EXIF_CANARY}`);
  const xmp = segment(0xe1, `http://ns.adobe.com/xap/1.0/\0<x:xmpmeta><dc:creator>${XMP_CANARY}</dc:creator></x:xmpmeta>`);
  return Buffer.concat([plain.subarray(0, 2), exif, xmp, plain.subarray(2)]);
}

describe('printImage (S9): a fresh PNG, nothing of the upload but its pixels', () => {
  it('drops the text, EXIF and XMP chunks of a PNG and keeps its pixels exactly', () => {
    const source = png(4, 2, 2, RGB_ROWS, tagged());
    expect(source.includes(EXIF_CANARY)).toBe(true);
    const out = printImage(source, 'image/png', 'show') as Buffer;
    expect(chunkTypes(out)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const canary of [EXIF_CANARY, XMP_CANARY, TEXT_CANARY, 'GPS', 'xmpmeta']) expect(out.includes(canary)).toBe(false);
    expect(decodePng(out)).toEqual({ width: 4, height: 2, channels: 3, data: Uint8Array.from(RGB_PIXELS) });
  });

  it('drops the EXIF (GPS) and XMP segments of a JPEG: the PNG holds its decoded pixels only', () => {
    const source = taggedJpeg(16, 8);
    expect(source.includes(EXIF_CANARY) && source.includes(XMP_CANARY)).toBe(true);
    const out = printImage(source, 'image/jpeg', 'show') as Buffer;
    expect(chunkTypes(out)).toEqual(['IHDR', 'IDAT', 'IEND']);
    for (const canary of [EXIF_CANARY, XMP_CANARY, 'Exif', 'GPS', 'xmpmeta', 'adobe']) expect(out.includes(canary)).toBe(false);
    const pixels = decodePng(out);
    expect(pixels).toMatchObject({ width: 16, height: 8, channels: 3 });
    expect(pixels?.data).toEqual(decodeJpeg(source)?.data);
  });

  it('blurs to at most BLUR_MAX pixels a side, and hides as nothing', () => {
    const big = png(48, 32, 0, Array.from({ length: 32 }, (_, y) => [0, ...Array.from({ length: 48 }, (_, x) => (x * 5 + y * 3) & 0xff)]));
    const blurred = decodePng(printImage(big, 'image/png', 'blur') as Buffer);
    expect(blurred).toMatchObject({ width: BLUR_MAX, height: 16, channels: 1 });
    expect(printImage(big, 'image/png', 'hide')).toBeNull();
    expect(printImage(taggedJpeg(8, 8), 'image/jpeg', 'hide')).toBeNull();
  });

  it('prints nothing for another type, or bytes that are not what they claim', () => {
    expect(printImage(png(4, 2, 2, RGB_ROWS), 'image/gif', 'show')).toBeNull();
    expect(printImage(png(4, 2, 2, RGB_ROWS), 'image/jpeg', 'show')).toBeNull();
    expect(printImage(taggedJpeg(4, 4), 'image/png', 'show')).toBeNull();
  });
});

describe('decodePng: 8-bit, non-interlaced, every colour type and filter', () => {
  it('reads filters 1 to 4 (sub, up, average, paeth) back to the samples', () => {
    // One grey row of 4, then the same samples under each filter, each row against the one above.
    const samples = [[10, 20, 40, 80], [12, 18, 44, 70], [200, 100, 50, 25], [9, 9, 250, 1], [128, 64, 32, 16]];
    const filtered = (type: number, row: number[], above: number[]): number[] =>
      row.map((v, x) => {
        const a = x > 0 ? (row[x - 1] as number) : 0;
        const b = above[x] as number;
        const c = x > 0 ? (above[x - 1] as number) : 0;
        const p = a + b - c;
        const pred = type === 1 ? a : type === 2 ? b : type === 3 ? Math.floor((a + b) / 2) : Math.abs(p - a) <= Math.abs(p - b) && Math.abs(p - a) <= Math.abs(p - c) ? a : Math.abs(p - b) <= Math.abs(p - c) ? b : c;
        return (v - pred) & 0xff;
      });
    const rows = samples.map((row, y) => (y === 0 ? [0, ...row] : [y, ...filtered(y, row, samples[y - 1] as number[])]));
    expect(decodePng(png(4, 5, 0, rows))).toEqual({ width: 4, height: 5, channels: 1, data: Uint8Array.from(samples.flat()) });
  });

  it('lays grey+alpha and RGBA over white, and looks palette indices up', () => {
    expect(decodePng(png(2, 1, 4, [[0, 0, 255, 0, 0]]))?.data).toEqual(Uint8Array.from([0, 255]));
    expect(decodePng(png(1, 1, 6, [[0, 100, 50, 0, 128]]))?.data).toEqual(Uint8Array.from([177, 152, 127]));
    const plte = Buffer.from([255, 0, 0, 0, 0, 255]);
    expect(decodePng(png(2, 1, 3, [[0, 1, 0]], [], { plte }))).toEqual({ width: 2, height: 1, channels: 3, data: Uint8Array.from([0, 0, 255, 255, 0, 0]) });
  });

  it.each([
    ['a 16-bit picture', png(1, 1, 0, [[0, 0, 0]], [], { depth: 16 })],
    ['an interlaced one', png(1, 1, 0, [[0, 0]], [], { interlace: 1 })],
    ['an unknown colour type', png(1, 1, 5, [[0, 0]])],
    ['an unknown filter', png(2, 1, 0, [[7, 1, 2]])],
    ['a palette index past the palette', png(1, 1, 3, [[0, 2]], [], { plte: Buffer.from([1, 2, 3]) })],
    ['a palette picture with no palette', png(1, 1, 3, [[0, 0]])],
    ['samples short of the header', png(4, 2, 2, [RGB_ROWS[0] as number[]])],
    ['a chunk cut short', png(4, 2, 2, RGB_ROWS).subarray(0, 40)],
    ['no IDAT', Buffer.concat([SIGNATURE, ihdr(1, 1, 0), chunk('IEND', Buffer.alloc(0))])],
    ['an IHDR of the wrong length', Buffer.concat([SIGNATURE, chunk('IHDR', Buffer.alloc(12)), chunk('IEND', Buffer.alloc(0))])],
    ['no signature', Buffer.from('not a picture')],
    ['an IDAT that is not deflate', Buffer.concat([SIGNATURE, ihdr(1, 1, 0), chunk('IDAT', Buffer.from('xx')), chunk('IEND', Buffer.alloc(0))])],
  ])('reads nothing from %s', (_what, bytes) => {
    expect(decodePng(bytes)).toBeNull();
  });

  it(`refuses from the header alone a side over ${MAX_SIDE} or more than ${MAX_PIXELS} pixels, before any inflating`, () => {
    // The IDAT is not deflate at all: were it inflated, the error would come from there.
    const header = (w: number, h: number): Buffer => Buffer.concat([SIGNATURE, ihdr(w, h, 0), chunk('IDAT', Buffer.from('xx')), chunk('IEND', Buffer.alloc(0))]);
    expect(decodePng(header(MAX_SIDE + 1, 1))).toBeNull();
    expect(decodePng(header(1, MAX_SIDE + 1))).toBeNull();
    expect(decodePng(header(MAX_SIDE, MAX_SIDE))).toBeNull();
    expect(decodePng(header(0, 1))).toBeNull();
  });

  it(`S-2: with an IDAT that inflates correctly, ${MAX_SIDE} pixels a side is read and one more is refused from the header`, () => {
    const grey = (w: number, h: number): Buffer => Buffer.concat([SIGNATURE, ihdr(w, h, 0), chunk('IDAT', deflateSync(Buffer.alloc(h * (w + 1)))), chunk('IEND', Buffer.alloc(0))]);
    expect(decodePng(grey(MAX_SIDE, 1))).toMatchObject({ width: MAX_SIDE, height: 1, channels: 1 });
    expect(decodePng(grey(1, MAX_SIDE))).toMatchObject({ width: 1, height: MAX_SIDE, channels: 1 });
    expect(decodePng(grey(MAX_SIDE + 1, 1))).toBeNull();
    expect(decodePng(grey(1, MAX_SIDE + 1))).toBeNull();
  });

  it('S-2: a 20000 x 20000 PNG of valid deflate (about 400 MB of pixels from a small file) is refused before it is inflated', () => {
    const ihdrOnly = ihdr(20_000, 20_000, 0);
    // The IDAT really inflates to the header's size: only the header check can refuse it quickly.
    const bomb = Buffer.concat([SIGNATURE, ihdrOnly, chunk('IDAT', deflateSync(Buffer.alloc(20_000 * 20_001), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
    expect(bomb.length).toBeLessThan(1_000_000);
    const started = Date.now();
    expect(decodePng(bomb)).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('refuses a bomb: an IDAT that inflates past what the header allows', () => {
    const bomb = Buffer.concat([SIGNATURE, ihdr(10, 10, 0), chunk('IDAT', deflateSync(Buffer.alloc(50_000_000))), chunk('IEND', Buffer.alloc(0))]);
    expect(decodePng(bomb)).toBeNull();
  });
});

describe('decodeJpeg', () => {
  it('reads nothing from bytes that are not a JPEG, or one over the side cap', () => {
    expect(decodeJpeg(Buffer.from('not a jpeg'))).toBeNull();
    const wide = Buffer.from(jpeg.encode({ data: Buffer.alloc((MAX_SIDE + 8) * 1 * 4, 128), width: MAX_SIDE + 8, height: 1 }, 50).data);
    expect(decodeJpeg(wide)).toBeNull();
  });
});

describe('encodePng', () => {
  it('writes grey and RGB pictures that read back the same', () => {
    const grey = { width: 3, height: 2, channels: 1 as const, data: Uint8Array.from([1, 2, 3, 4, 5, 6]) };
    expect(decodePng(encodePng(grey))).toEqual(grey);
    const rgb = { width: 4, height: 2, channels: 3 as const, data: Uint8Array.from(RGB_PIXELS) };
    expect(decodePng(encodePng(rgb))).toEqual(rgb);
  });
});
