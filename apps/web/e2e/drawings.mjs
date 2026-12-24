// @ts-check
// A made-up drawing, for the tests of event pictures: a table, plates and a window in flat colours, as a PNG. The
// site passes a picture's bytes on as they are, and a browser shows a PNG whatever kind of picture it is said to be.
import { crc32, deflateSync } from 'node:zlib';

/** @param {string} type @param {Buffer} data */
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, sum]);
}

/** @param {number} width @param {number} height @param {readonly [number, number, number]} cloth the table's colour, which tells one drawing from another */
export function drawing(width, height, cloth) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  /** @param {number} x @param {number} y both 0 to 1 */
  const colour = (x, y) => {
    for (const [cx, cy] of [[0.25, 0.72], [0.5, 0.78], [0.75, 0.72]]) {
      const far = Math.hypot((x - /** @type {number} */ (cx)) * (width / height), y - /** @type {number} */ (cy));
      if (far < 0.05) return [196, 120, 60];
      if (far < 0.09) return [250, 250, 245];
    }
    if (y > 0.58) return cloth;
    if (x > 0.36 && x < 0.64 && y > 0.1 && y < 0.45) return Math.abs(x - 0.5) < 0.006 || Math.abs(y - 0.275) < 0.008 ? [250, 250, 245] : [168, 206, 226];
    return [226, 214, 192];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) rows.set(colour(x / width, y / height), y * (width * 3 + 1) + 1 + x * 3);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
