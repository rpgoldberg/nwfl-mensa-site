// ============================================================================
// NEWS-RENDER R1 (S9): a stored picture as the issue prints it. Every picture
// is decoded and written again as a plain PNG (IHDR, IDAT, IEND and nothing
// else), so no EXIF, GPS, XMP, comment, text chunk or thumbnail of the
// upload reaches either copy; Typst passes a picture's bytes through as they
// are given. The audience's image policy (0012's "image" cell, through the
// lens) decides what is drawn:
//
//   show   the picture's pixels;
//   blur   pdf/images.ts's blur (at most BLUR_MAX pixels on the long side,
//          box-blurred), the one the PDF copies use;
//   hide   nothing: the caller drops the picture from the tree.
//
// Read: JPEG (jpeg-js, already in the tree) and 8-bit, non-interlaced PNG
// (grey, RGB, palette, each with or without alpha; alpha is laid over white).
// Anything else, a picture over MAX_SIDE on a side or MAX_PIXELS in all, or
// one that does not decode, is not drawn (null): the renderer then names it
// in an image-refused warning. The size is read from the header before any
// pixel is decoded.
// ============================================================================
import { deflateSync, inflateSync } from 'node:zlib';
import jpeg from 'jpeg-js';
import { type ImageAction, type Pixels, blurred } from '../pdf/images.js';

export const MAX_SIDE = 4000;
export const MAX_PIXELS = 20_000_000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const fits = (width: number, height: number): boolean => width >= 1 && height >= 1 && width <= MAX_SIDE && height <= MAX_SIDE && width * height <= MAX_PIXELS;

/** Laid over white: an alpha of 0 is white, 255 the colour itself. */
const overWhite = (value: number, alpha: number): number => Math.round((value * alpha + 255 * (255 - alpha)) / 255);

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** The scanlines unfiltered (PNG filter types 0-4), or null for an unknown filter. */
function unfilter(raw: Buffer, width: number, height: number, bpp: number): Uint8Array | null {
  const stride = width * bpp;
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const type = raw[y * (stride + 1)] as number;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? (out[y * stride + x - bpp] as number) : 0;
      const b = y > 0 ? (out[(y - 1) * stride + x] as number) : 0;
      const c = x >= bpp && y > 0 ? (out[(y - 1) * stride + x - bpp] as number) : 0;
      const v = line[x] as number;
      let value: number;
      if (type === 0) value = v;
      else if (type === 1) value = v + a;
      else if (type === 2) value = v + b;
      else if (type === 3) value = v + Math.floor((a + b) / 2);
      else if (type === 4) value = v + paeth(a, b, c);
      else return null;
      out[y * stride + x] = value & 0xff;
    }
  }
  return out;
}

/** An 8-bit non-interlaced PNG's pixels as grey or RGB, or null. */
export function decodePng(bytes: Uint8Array): Pixels | null {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let at = 8;
  let header: { width: number; height: number; type: number } | undefined;
  let palette: Buffer | undefined;
  const data: Buffer[] = [];
  while (at + 8 <= buf.length) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + length);
    if (body.length !== length) return null;
    at += 12 + length;
    if (type === 'IHDR') {
      if (length !== 13) return null;
      const [depth, colour, compression, filter, interlace] = [body[8], body[9], body[10], body[11], body[12]];
      if (depth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0 || CHANNELS[colour as number] === undefined) return null;
      header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), type: colour as number };
      if (!fits(header.width, header.height)) return null;
    } else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') data.push(body);
    else if (type === 'IEND') break;
  }
  if (header === undefined || data.length === 0) return null;
  const { width, height, type } = header;
  const bpp = CHANNELS[type] as number;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(data), { maxOutputLength: height * (width * bpp + 1) });
  } catch {
    return null;
  }
  if (raw.length !== height * (width * bpp + 1)) return null;
  const samples = unfilter(raw, width, height, bpp);
  if (samples === null) return null;
  if (type === 0) return { width, height, channels: 1, data: samples };
  if (type === 2) return { width, height, channels: 3, data: samples };
  const rgb = new Uint8Array(width * height * (type === 4 ? 1 : 3));
  for (let p = 0; p < width * height; p++) {
    if (type === 4) rgb[p] = overWhite(samples[p * 2] as number, samples[p * 2 + 1] as number);
    else if (type === 6) for (let k = 0; k < 3; k++) rgb[p * 3 + k] = overWhite(samples[p * 4 + k] as number, samples[p * 4 + 3] as number);
    else {
      const index = samples[p] as number;
      if (palette === undefined || (index + 1) * 3 > palette.length) return null;
      rgb.set(palette.subarray(index * 3, index * 3 + 3), p * 3);
    }
  }
  return { width, height, channels: type === 4 ? 1 : 3, data: rgb };
}

/** A JPEG's pixels as RGB, or null. jpeg-js refuses a frame over MAX_PIXELS before it allocates the pixels. */
export function decodeJpeg(bytes: Uint8Array): Pixels | null {
  try {
    const image = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: MAX_PIXELS / 1e6, maxMemoryUsageInMB: 256 });
    if (!fits(image.width, image.height)) return null;
    const data = new Uint8Array(image.width * image.height * 3);
    for (let p = 0; p < image.width * image.height; p++) data.set(image.data.subarray(p * 4, p * 4 + 3), p * 3);
    return { width: image.width, height: image.height, channels: 3, data };
  } catch {
    return null;
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])));
  return Buffer.concat([head, body, crc]);
}

/** Pixels as a PNG of IHDR, IDAT and IEND only. */
export function encodePng(pixels: Pixels): Buffer {
  const { width, height, channels, data } = pixels;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export type PrintMime = 'image/png' | 'image/jpeg';

/**
 * The picture as printed under `action`: a fresh PNG of its pixels (show) or of their blur (blur); null
 * when it is hidden, of another type, too large, or does not decode.
 */
export function printImage(bytes: Uint8Array, mime: string, action: ImageAction): Buffer | null {
  if (action === 'hide') return null;
  const pixels = mime === 'image/png' ? decodePng(bytes) : mime === 'image/jpeg' ? decodeJpeg(bytes) : null;
  if (pixels === null) return null;
  return encodePng(action === 'blur' ? blurred(pixels) : pixels);
}
