// Tiny made-up pictures for the picture tests: generated here, never a real one. Each has a true header (its type and
// its size) and little or nothing behind it, which is all the fake picture store reads. No decoder should be given one,
// but for png() at a small size, which is whole.
import { crc32, deflateSync } from 'node:zlib';

const ascii = (text: string): Buffer => Buffer.from(text, 'latin1');
const u32 = (n: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
};
const u16 = (n: number): Buffer => u32(n).subarray(2);

const pngChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([ascii(type), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
};
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngOf = (width: number, height: number, extra: Buffer[]): Buffer => {
  // Grey, 8 bits. A large one claims its size and carries one row.
  const rows = width * height > 1_000_000 ? 1 : height;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([8, 0, 0, 0, 0])])),
    ...extra,
    pngChunk('IDAT', deflateSync(Buffer.alloc(rows * (width + 1), 0x80).fill(0, 0, 1))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

/** A PNG of the size asked, with `comment` planted in a text field when given. */
export const png = (width: number, height: number, comment?: string): Buffer =>
  pngOf(width, height, comment === undefined ? [] : [pngChunk('tEXt', ascii(`Comment\0${comment}`))]);

/** An APNG: an acTL chunk before the picture data. */
export const animatedPng = (width: number, height: number): Buffer => pngOf(width, height, [pngChunk('acTL', Buffer.concat([u32(2), u32(0)]))]);

/** A JPEG's header: its start, a comment, a frame of the size asked, its end. */
export const jpeg = (width: number, height: number, comment = 'made up'): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xfe]),
    u16(comment.length + 2),
    ascii(comment),
    Buffer.from([0xff, 0xc0]),
    u16(11),
    Buffer.from([8]),
    u16(height),
    u16(width),
    Buffer.from([1, 1, 0x11, 0]),
    Buffer.from([0xff, 0xd9]),
  ]);

const riff = (type: string, data: Buffer): Buffer => {
  const size = (n: number): Buffer => u32(n).reverse();
  return Buffer.concat([ascii('RIFF'), size(4 + 8 + data.length), ascii('WEBP'), ascii(type), size(data.length), data]);
};
const vp8x = (width: number, height: number, flags: number): Buffer => {
  const data = Buffer.alloc(10);
  data[0] = flags;
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riff('VP8X', data);
};
export const webp = (width: number, height: number): Buffer => vp8x(width, height, 0);
/** The two plain kinds, with no extended header: a lossy one, as most programs write, and a lossless one. */
export const lossyWebp = (width: number, height: number): Buffer => riff('VP8 ', Buffer.concat([Buffer.from([0x10, 0, 0, 0x9d, 0x01, 0x2a]), Buffer.from([width & 0xff, width >> 8, height & 0xff, height >> 8])]));
export const losslessWebp = (width: number, height: number): Buffer => {
  const data = Buffer.alloc(5);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return riff('VP8L', data);
};
/** A WebP whose header says it moves (the animation flag). */
export const animatedWebp = (width: number, height: number): Buffer => vp8x(width, height, 0x02);

/** A HEIC's file type and its picture size box; `brand` makes it another member of the family. */
export const heic = (width: number, height: number, brand = 'heic'): Buffer =>
  Buffer.concat([u32(24), ascii('ftyp'), ascii(brand), u32(0), ascii('mif1'), ascii(brand), u32(20), ascii('ispe'), u32(0), u32(width), u32(height)]);
