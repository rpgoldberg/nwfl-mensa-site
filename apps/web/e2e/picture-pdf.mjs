// @ts-check
// DARKPDF-IMAGES: a made-up one-page issue holding one picture of each kind the reader sorts for the dark view
// (public/scripts/viewer-picture.js), from e2e/picture-samples.mjs: a photo, a line chart, a light screenshot, a
// dark badge on white, a flyer with a QR code, and the badge again drawn at a slant. Never a real issue. Served
// by the stand-in API (e2e/api.mjs) to anyone and listed nowhere, for e2e/picture-looks.spec.ts.
import { deflateSync } from 'node:zlib';
import { badge, flyer, lineArt, photo, screenshot } from './picture-samples.mjs';

export const LOOKS_ID = 'f9000000-0000-4000-8000-000000009000';

/**
 * Where each picture sits on the 612 x 792 pt page: [x, y, width, height] of its upright box in points (y from
 * the foot), and `turn` in degrees about its middle.
 * @type {{ name: string, px: import('./picture-samples.mjs').Pixels, at: [number, number, number, number], turn?: number }[]}
 */
export const LOOKS = [
  { name: 'photo', px: photo(240, 180), at: [60, 520, 220, 165] },
  { name: 'chart', px: lineArt(240, 180), at: [330, 520, 220, 165] },
  { name: 'screenshot', px: screenshot(260, 180), at: [60, 300, 220, 152] },
  { name: 'badge', px: badge(200, 200), at: [350, 290, 170, 170] },
  { name: 'flyer', px: flyer(360, 240), at: [50, 60, 240, 160] },
  { name: 'turned', px: badge(200, 200), at: [380, 80, 120, 120], turn: 20 },
];

/** A point of a picture (fractions of its upright box, from its top left) as fractions of the page, from its top left. */
export function onPage(/** @type {string} */ name, /** @type {number} */ fx, /** @type {number} */ fy) {
  const look = /** @type {(typeof LOOKS)[number]} */ (LOOKS.find((l) => l.name === name));
  const [x, y, w, h] = look.at;
  return /** @type {[number, number]} */ ([(x + fx * w) / 612, 1 - (y + h - fy * h) / 792]);
}

export function picturesPdf() {
  /** @type {(string | Buffer)[]} */
  const objects = [];
  const add = (/** @type {string | Buffer} */ body) => objects.push(body) && objects.length;
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('<< /Type /Pages /Kids [4 0 R] /Count 1 >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const images = LOOKS.map((_, k) => `/Im${k} ${6 + k} 0 R`).join(' ');
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << ${images} >> >> /Contents 5 0 R >>`);
  const draws = LOOKS.map(({ at: [x, y, w, h], turn = 0 }, k) => {
    const t = (turn * Math.PI) / 180;
    const [a, b, c, d] = [w * Math.cos(t), w * Math.sin(t), -h * Math.sin(t), h * Math.cos(t)];
    const [cx, cy] = [x + w / 2, y + h / 2];
    const f = (/** @type {number} */ n) => n.toFixed(3);
    return `q ${f(a)} ${f(b)} ${f(c)} ${f(d)} ${f(cx - (a + c) / 2)} ${f(cy - (b + d) / 2)} cm /Im${k} Do Q`;
  }).join('\n');
  const stream = `${draws}\nBT /F1 22 Tf 0 0 0 rg 60 740 Td (Made-up pictures for the dark view) Tj ET\n`;
  add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`);
  for (const { px } of LOOKS) {
    const rgb = Buffer.alloc(px.width * px.height * 3);
    for (let p = 0; p < px.width * px.height; p++) rgb.set(px.data.subarray(p * 4, p * 4 + 3), p * 3);
    const packed = deflateSync(rgb);
    add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${px.width} /Height ${px.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, 'latin1'), packed, Buffer.from('\nendstream', 'latin1')]));
  }
  /** @type {Buffer[]} */
  const parts = [Buffer.from('%PDF-1.7\n', 'latin1')];
  let at = parts[0]?.length ?? 0;
  /** @type {number[]} */
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(at);
    const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), typeof body === 'string' ? Buffer.from(body, 'latin1') : body, Buffer.from('\nendobj\n', 'latin1')]);
    parts.push(chunk);
    at += chunk.length;
  });
  const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`;
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

export const LOOKS_PDF = picturesPdf();
