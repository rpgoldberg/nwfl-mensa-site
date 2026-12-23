// @ts-check
// DARKPDF-IMAGES: made-up pictures, never from a real issue, for the reader's picture sorting
// (public/scripts/viewer-picture.js): its unit tests (test/viewer-picture.test.ts) read them as pixels, and
// the browser spec (e2e/picture-looks.spec.ts) draws them in a PDF (e2e/synthetic-pdf.mjs picturesPdf).
// Each is RGBA, 8 bits a channel, fully opaque, made from a fixed seed so every run is the same.

/** @typedef {{ width: number, height: number, data: Uint8ClampedArray }} Pixels */

/** @param {number} width @param {number} height @param {[number, number, number]} rgb @returns {Pixels} */
export function blank(width, height, rgb = [255, 255, 255]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) data.set([...rgb, 255], p * 4);
  return { width, height, data };
}

/** A small fixed-seed random number source (mulberry32). @param {number} seed */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {Pixels} px @param {number} x @param {number} y @param {[number, number, number]} rgb @param {number} [a] coverage 0..1 */
function blend(px, x, y, rgb, a = 1) {
  if (x < 0 || y < 0 || x >= px.width || y >= px.height || a <= 0) return;
  const i = (y * px.width + x) * 4;
  for (let c = 0; c < 3; c++) px.data[i + c] = Math.round((px.data[i + c] ?? 0) * (1 - a) + (rgb[c] ?? 0) * a);
}

/** A filled disc, its edge anti-aliased. @param {Pixels} px @param {number} cx @param {number} cy @param {number} r @param {[number, number, number]} rgb */
function disc(px, cx, cy, r, rgb) {
  for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++)
    for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      blend(px, x, y, rgb, Math.min(1, Math.max(0, r - d + 0.5)));
    }
}

/** A line of `w` pixels, anti-aliased. @param {Pixels} px @param {number} x0 @param {number} y0 @param {number} x1 @param {number} y1 @param {number} w @param {[number, number, number]} rgb */
function line(px, x0, y0, x1, y1, w, rgb) {
  const [minX, maxX] = [Math.min(x0, x1) - w - 1, Math.max(x0, x1) + w + 1];
  const [minY, maxY] = [Math.min(y0, y1) - w - 1, Math.max(y0, y1) + w + 1];
  const len = Math.hypot(x1 - x0, y1 - y0) || 1;
  for (let y = Math.floor(minY); y <= maxY; y++)
    for (let x = Math.floor(minX); x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x + 0.5 - x0) * (x1 - x0) + (y + 0.5 - y0) * (y1 - y0)) / (len * len)));
      const d = Math.hypot(x + 0.5 - (x0 + t * (x1 - x0)), y + 0.5 - (y0 + t * (y1 - y0)));
      blend(px, x, y, rgb, Math.min(1, Math.max(0, w / 2 - d + 0.5)));
    }
}

/** A photo: smooth colour fields and grain, no white anywhere. @param {number} width @param {number} height */
export function photo(width = 240, height = 180, seed = 7) {
  const next = random(seed);
  const px = blank(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const n = (next() - 0.5) * 40;
      const r = 120 + 80 * Math.sin(x / 23) + n;
      const g = 110 + 60 * Math.cos(y / 17) + n;
      const b = 90 + 50 * Math.sin((x + y) / 31) + n;
      px.data.set([r, g, b, 255], (y * width + x) * 4);
    }
  return px;
}

/** A photo set on a wide white mat: a solid block of photo in a white frame. */
export function matted(width = 240, height = 200) {
  const px = blank(width, height);
  const inner = photo(width - 80, height - 80, 11);
  for (let y = 0; y < inner.height; y++) px.data.set(inner.data.subarray(y * inner.width * 4, (y + 1) * inner.width * 4), ((y + 40) * width + 40) * 4);
  return px;
}

/** Ink on white: a line chart, its axes, a thin grid and a few thin coloured lines, with JPEG-like grain on the paper. */
export function lineArt(width = 240, height = 180, seed = 3) {
  const next = random(seed);
  const px = blank(width, height);
  for (let p = 0; p < width * height; p++) {
    const v = 255 - Math.floor(next() * 10);
    px.data.set([v, v, v, 255], p * 4);
  }
  for (let k = 1; k < 6; k++) line(px, 20, k * 28, width - 10, k * 28, 1, [200, 200, 200]);
  line(px, 20, 10, 20, height - 20, 2, [0, 0, 0]);
  line(px, 20, height - 20, width - 10, height - 20, 2, [0, 0, 0]);
  const pts = [20, 140, 60, 100, 100, 120, 140, 60, 180, 80, 220, 30];
  for (let k = 0; k + 3 < pts.length; k += 2) line(px, pts[k] ?? 0, pts[k + 1] ?? 0, pts[k + 2] ?? 0, pts[k + 3] ?? 0, 2, [20, 40, 160]);
  for (let k = 0; k + 3 < pts.length; k += 2) line(px, pts[k] ?? 0, (pts[k + 1] ?? 0) + 25, pts[k + 2] ?? 0, (pts[k + 3] ?? 0) + 25, 2, [190, 30, 30]);
  return px;
}

/** A light screenshot: a pale grey window, a white panel, rows of dark text-like strokes and a thin rule. */
export function screenshot(width = 260, height = 180, seed = 5) {
  const next = random(seed);
  const px = blank(width, height, [242, 242, 244]);
  for (let y = 24; y < height - 10; y++) for (let x = 10; x < width - 10; x++) blend(px, x, y, [255, 255, 255]);
  line(px, 10, 22, width - 10, 22, 1, [180, 180, 185]);
  for (let row = 0; row < 9; row++) {
    const y = 36 + row * 15;
    let x = 18;
    while (x < width - 40) {
      const w = 6 + Math.floor(next() * 28);
      for (let k = 0; k < w; k += 3) line(px, x + k, y, x + k, y + 7, 1, [30, 30, 35]);
      x += w + 6;
    }
  }
  return px;
}

/** A dark badge on white: a navy disc with a gold ring, and white letter strokes inside it (white the edge cannot reach). */
export function badge(width = 220, height = 220) {
  const px = blank(width, height);
  const [cx, cy, r] = [width / 2, height / 2, Math.min(width, height) * 0.38];
  disc(px, cx, cy, r, [20, 30, 90]);
  disc(px, cx, cy, r * 0.82, [200, 160, 40]);
  disc(px, cx, cy, r * 0.74, [20, 30, 90]);
  line(px, cx - r * 0.35, cy - r * 0.3, cx - r * 0.35, cy + r * 0.3, 6, [255, 255, 255]);
  line(px, cx - r * 0.35, cy, cx + r * 0.05, cy, 6, [255, 255, 255]);
  line(px, cx + r * 0.25, cy - r * 0.3, cx + r * 0.25, cy + r * 0.3, 6, [255, 255, 255]);
  return px;
}

/** The modules of a made-up QR-style symbol (its three finder patterns real, the rest random): true is dark. */
function modules(size = 25, seed = 9) {
  const next = random(seed);
  const m = Array.from({ length: size }, () => Array.from({ length: size }, () => next() < 0.5));
  /** @param {number} ox @param {number} oy */
  const finder = (ox, oy) => {
    for (let y = -1; y <= 7; y++)
      for (let x = -1; x <= 7; x++) {
        const row = m[oy + y];
        if (row === undefined || ox + x < 0 || ox + x >= size) continue;
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        row[ox + x] = x >= 0 && y >= 0 && x <= 6 && y <= 6 && ring !== 2;
      }
  };
  finder(0, 0);
  finder(size - 7, 0);
  finder(0, size - 7);
  return m;
}

/** A QR code on its white quiet zone (4 modules), `scale` pixels a module. */
export function qr(scale = 6, size = 25) {
  const side = (size + 8) * scale;
  const px = blank(side, side);
  modules(size).forEach((row, y) =>
    row.forEach((dark, x) => {
      if (!dark) return;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) blend(px, (x + 4) * scale + dx, (y + 4) * scale + dy, [0, 0, 0]);
    }),
  );
  return px;
}

/** A flyer: ink on white (text-like strokes) with a small QR code on its own quiet zone in a corner. */
export function flyer(width = 360, height = 240, seed = 13) {
  const next = random(seed);
  const px = blank(width, height);
  for (let row = 0; row < 12; row++) {
    const y = 14 + row * 17;
    let x = 14;
    while (x < width - 140) {
      const w = 6 + Math.floor(next() * 28);
      for (let k = 0; k < w; k += 3) line(px, x + k, y, x + k, y + 8, 1, [25, 25, 30]);
      x += w + 6;
    }
  }
  const code = qr(3, 25);
  const [ox, oy] = [width - code.width - 6, height - code.height - 6];
  for (let y = 0; y < code.height; y++) px.data.set(code.data.subarray(y * code.width * 4, (y + 1) * code.width * 4), ((y + oy) * width + ox) * 4);
  return px;
}

/** Thick strokes on white: neither thin ink nor a solid badge, which the sorting must leave as it is. */
export function thickStrokes(width = 240, height = 180) {
  const px = blank(width, height);
  for (let k = 0; k < 6; k++) line(px, 20 + k * 36, 20, 20 + k * 36, height - 20, 7, [30, 30, 30]);
  line(px, 20, height / 2, width - 20, height / 2, 7, [30, 30, 30]);
  return px;
}

/** Part solid, part strokes: a dark block and as much ink again in thin lines, which the sorting cannot call either way. */
export function mixed(width = 240, height = 180) {
  const px = blank(width, height);
  for (let y = 20; y < 80; y++) for (let x = 20; x < 80; x++) blend(px, x, y, [30, 30, 30]);
  for (let k = 0; k < 10; k++) line(px, 100, 20 + k * 15, 230, 20 + k * 15, 2, [30, 30, 30]);
  for (let k = 0; k < 4; k++) line(px, 20, 100 + k * 18, 90, 100 + k * 18, 2, [30, 30, 30]);
  return px;
}

/** A picture scaled down by `factor` (at least 1), each pixel the average of those it covers, as a browser draws it smaller. */
export function shrink(/** @type {Pixels} */ px, /** @type {number} */ factor) {
  const [w, h] = [Math.max(1, Math.round(px.width / factor)), Math.max(1, Math.round(px.height / factor))];
  const out = blank(w, h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sum = [0, 0, 0];
      let n = 0;
      for (let sy = Math.floor(y * factor); sy < Math.min(px.height, Math.floor((y + 1) * factor)); sy++)
        for (let sx = Math.floor(x * factor); sx < Math.min(px.width, Math.floor((x + 1) * factor)); sx++) {
          for (let c = 0; c < 3; c++) sum[c] = (sum[c] ?? 0) + (px.data[(sy * px.width + sx) * 4 + c] ?? 0);
          n++;
        }
      out.data.set([...sum.map((v) => v / Math.max(1, n)), 255], (y * w + x) * 4);
    }
  return out;
}
