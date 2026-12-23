// DARKPDF-IMAGES (the editor's pick D-1 to D-6): in the dark view the page is
// recoloured and each picture is laid over it as printed (viewer-tone.js), so a picture whose own pixels carry
// a white background shows as a bright white block on the dark page. With the site's READER_PICTURES flag on
// (data-pictures="sort" on the viewer), each picture is sorted once, after its page is drawn, from a sample of
// its drawn pixels (scaled down, yet fine enough to find a QR code: MIN_SCALE):
//   photo  (D-1) shown as printed, never a negative;
//   ink    (D-2) ink on white, a chart, a drawing, a light screenshot: recoloured as the page is;
//   badge  (D-3) a solid mass on white (a badge, a logo, a photo on a white mat): only the white that reaches
//          the picture's edge becomes the page's dark, with a soft edge; nothing the badge encloses and none of
//          its ink is changed;
//   qr     (D-4) anything else with a QR code's finder pattern in it: as printed, so it still scans;
//   cover  (D-5) a picture drawn at a slant, whose box holds paper too: as printed.
// The drawn pixels do not show a picture's own transparency or a clip: such a picture is sorted by how it looks
// on the page. Anything unsure, any error (a canvas the browser will not read back, no memory) and a slow device: as printed.
// site.css applies the looks in the dark tone alone, with Light pages off; light and high contrast are as they
// were (D-6). With the flag off, nothing here runs.

/** The longest side, in pixels, a picture is scaled down to before it is sorted, unless MIN_SCALE asks for more... */
export const SAMPLE = 384;
/** ...up to this. */
export const SAMPLE_MAX = 768;
/**
 * The fewest pixels a point of the page a picture is sorted at: a QR code printed 0.75 inch wide with 33 modules
 * then has two pixels a module, enough to find it. A page drawn smaller (a whole page fitted on a small screen
 * of one pixel a pixel) is not sorted at all until it is drawn larger: a QR code there could not be seen.
 */
export const MIN_SCALE = 1.25;
/** A picture taking this long to sort (ms) is left as printed, and so is every later one on this viewer. */
export const SLOW_MS = 120;
/** On a picture recoloured as the page is (site.css). */
export const INK = 'viewer-photo--ink';
/** On a badge's copy with its edge white made the page's dark, and on the badge it stands in for (site.css). */
export const CUT = 'viewer-photo--cut';
export const HAS_CUT = 'viewer-photo--has-cut';

/** Near white: every channel at least this light... */
const WHITE_MIN = 224;
/** ...and this close to grey. */
const WHITE_CHROMA = 24;
/** The darkest pixel near the edge white must be at least this dark (luminance) to be read as the ink of a soft edge. */
const INK_MAX = 150;
/** What the dark view's recolouring keeps of a channel (site.css invert(0.94)): c becomes 0.06 c + 0.94 (255 - c)... */
const DARKEN = 0.06;
/** ...so white paper becomes this. */
const PAGE_DARK = DARKEN * 255;
/** A QR finder's dark runs average darker than this, its light runs lighter than LIGHT_RUN. */
const DARK_RUN = 96;
const LIGHT_RUN = 160;

/** @typedef {{ width: number, height: number, data: Uint8ClampedArray | Uint8Array }} Pixels */
/** @typedef {'photo' | 'ink' | 'badge' | 'qr' | 'cover'} Kind */

/**
 * Each pixel's luminance (0 to 255) and whether it is near white, in one pass written out in full: this runs once,
 * cold, on a phone, where a function called for every pixel costs more than the work it does.
 *
 * @param {ArrayLike<number>} d RGBA
 * @param {number} n pixels
 */
function masks(d, n) {
  const gray = new Uint8Array(n);
  const white = new Uint8Array(n);
  let whites = 0;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const r = /** @type {number} */ (d[i]);
    const g = /** @type {number} */ (d[i + 1]);
    const b = /** @type {number} */ (d[i + 2]);
    gray[p] = (77 * r + 150 * g + 29 * b) >> 8;
    const lo = r < g ? (r < b ? r : b) : g < b ? g : b;
    const hi = r > g ? (r > b ? r : b) : g > b ? g : b;
    if (lo >= WHITE_MIN && hi - lo <= WHITE_CHROMA) {
      white[p] = 1;
      whites++;
    }
  }
  return { gray, white, whites };
}

/**
 * Five runs a QR finder's line crosses, dark-light-dark-light-dark, in the proportions 1:1:3:1:1, with
 * a slack of half a module (and a pixel) for a drawing scaled down. The unit, or 0 when they are not.
 *
 * @param {number[]} r the five lengths
 */
function finderUnit(r) {
  const total = r.reduce((s, n) => s + n, 0);
  if (total < 9) return 0;
  const u = total / 7;
  const near = (/** @type {number} */ n, /** @type {number} */ want) => Math.abs(n - want * u) <= Math.max(u * 0.5, 1) * (want === 3 ? 1.6 : 1);
  return near(/** @type {number} */ (r[0]), 1) && near(/** @type {number} */ (r[1]), 1) && near(/** @type {number} */ (r[2]), 3) && near(/** @type {number} */ (r[3]), 1) && near(/** @type {number} */ (r[4]), 1) ? u : 0;
}

/**
 * Whether a grey picture holds a QR code's finder pattern: five runs across a row in the proportions
 * 1:1:3:1:1, clean dark and light, and the same five down the column through their middle.
 *
 * @param {Uint8Array} gray luminance, a byte a pixel
 * @param {number} w
 * @param {number} h
 */
export function hasFinder(gray, w, h) {
  const dark = (/** @type {number} */ x, /** @type {number} */ y) => /** @type {number} */ (gray[y * w + x]) < 128;
  /** The five runs down column x through (x, y), the middle one holding it. @param {number} x @param {number} y */
  const down = (x, y) => {
    const runs = [0, 0, 0, 0, 0];
    let i = y;
    for (const [k, want] of /** @type {[number, boolean][]} */ ([[2, true], [1, false], [0, true]])) {
      while (i >= 0 && dark(x, i) === want) {
        runs[k] = /** @type {number} */ (runs[k]) + 1;
        i--;
      }
    }
    i = y + 1;
    for (const [k, want] of /** @type {[number, boolean][]} */ ([[2, true], [3, false], [4, true]])) {
      while (i < h && dark(x, i) === want) {
        runs[k] = /** @type {number} */ (runs[k]) + 1;
        i++;
      }
    }
    return runs;
  };
  // A row's runs: where each starts, how long, and the sum of its grey; dark runs at even places when the row
  // starts dark (first), else at odd ones.
  const start = new Int32Array(w + 1);
  const len = new Int32Array(w + 1);
  const sum = new Int32Array(w + 1);
  for (let y = 0; y < h; y++) {
    let runs = 0;
    for (let x = 0; x < w; x++) {
      const v = /** @type {number} */ (gray[y * w + x]);
      if (x > 0 && v < 128 === /** @type {number} */ (gray[y * w + x - 1]) < 128) {
        len[runs - 1] = /** @type {number} */ (len[runs - 1]) + 1;
        sum[runs - 1] = /** @type {number} */ (sum[runs - 1]) + v;
      } else {
        start[runs] = x;
        len[runs] = 1;
        sum[runs] = v;
        runs++;
      }
    }
    const first = dark(0, y) ? 0 : 1;
    for (let i = first; i + 4 < runs; i += 2) {
      const five = [len[i], len[i + 1], len[i + 2], len[i + 3], len[i + 4]].map(Number);
      const u = finderUnit(five);
      if (u === 0) continue;
      let clean = true;
      for (let k = 0; k < 5; k++) {
        const mean = /** @type {number} */ (sum[i + k]) / /** @type {number} */ (len[i + k]);
        if (k % 2 === 0 ? mean >= DARK_RUN : mean <= LIGHT_RUN) clean = false;
      }
      if (!clean) continue;
      const v = finderUnit(down(Math.floor(/** @type {number} */ (start[i + 2]) + /** @type {number} */ (len[i + 2]) / 2), y));
      if (v > 0 && v >= u * 0.6 && v <= u * 1.6) return true;
    }
  }
  return false;
}

/**
 * How many pixels lie `deep` pixels or more inside the ink: every pixel within that distance of them, across, down
 * and diagonally, is not near white (an erosion, made of four passes: across, then down).
 *
 * @param {Uint8Array} white 1 where near white
 * @param {number} w
 * @param {number} h
 * @param {number} deep
 */
function solidCount(white, w, h, deep) {
  // Across: whether the pixels `deep` either side of each, and it, are ink.
  const wide = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let run = 0;
    const left = new Int32Array(w);
    for (let x = 0; x < w; x++) left[x] = run = white[row + x] ? 0 : run + 1;
    run = 0;
    for (let x = w - 1; x >= 0; x--) {
      run = white[row + x] ? 0 : run + 1;
      if (/** @type {number} */ (left[x]) > deep && run > deep) wide[row + x] = 1;
    }
  }
  // Down: the same, over those.
  let count = 0;
  const up = new Int32Array(w * h);
  for (let x = 0; x < w; x++) {
    let run = 0;
    for (let y = 0; y < h; y++) up[y * w + x] = run = wide[y * w + x] ? run + 1 : 0;
    run = 0;
    for (let y = h - 1; y >= 0; y--) {
      run = wide[y * w + x] ? run + 1 : 0;
      if (/** @type {number} */ (up[y * w + x]) > deep && run > deep) count++;
    }
  }
  return count;
}

/**
 * How a picture is shown in the dark view, from its drawn pixels (RGBA): see the head of this file.
 * Whatever it cannot read is a photo, shown as printed.
 *
 * @param {Pixels} px
 * @returns {Exclude<Kind, 'cover'>}
 */
export function sortPicture(px) {
  return sortRead(px).kind;
}

/**
 * sortPicture, with the masks it made (for a badge's cut-out, so they are not made again).
 *
 * @param {Pixels} px
 * @returns {{ kind: Exclude<Kind, 'cover'>, m?: ReturnType<typeof masks> }}
 */
function sortRead(px) {
  try {
    return sortOf(px);
  } catch {
    return { kind: 'photo' };
  }
}

/** @param {Pixels} px @returns {{ kind: Exclude<Kind, 'cover'>, m?: ReturnType<typeof masks> }} */
function sortOf({ width: w, height: h, data }) {
  if (!(w >= 8 && h >= 8) || data.length < w * h * 4) return { kind: 'photo' };
  const n = w * h;
  const m = masks(data, n);
  const { gray, white, whites } = m;
  let edgeWhite = 0;
  for (let x = 0; x < w; x++) edgeWhite += /** @type {number} */ (white[x]) + /** @type {number} */ (white[n - w + x]);
  for (let y = 1; y < h - 1; y++) edgeWhite += /** @type {number} */ (white[y * w]) + /** @type {number} */ (white[y * w + w - 1]);
  // On paper of its own, edged in white, or it is a photo.
  if (edgeWhite < 0.9 * (2 * w + 2 * h - 4) || whites < 0.3 * n) return { kind: 'photo' };
  // Only now, for a picture that would change: a QR code in it keeps it as printed.
  if (hasFinder(gray, w, h)) return { kind: 'qr' };
  const ink = n - whites;
  if (ink < 0.002 * n) return { kind: 'ink' };
  // How much of the ink is deep inside a solid mass (a badge), not strokes (ink).
  const share = solidCount(white, w, h, Math.max(3, Math.round(Math.min(w, h) * 0.04))) / ink;
  if (share < 0.15) return { kind: 'ink' };
  if (share >= 0.5) return { kind: 'badge', m };
  return { kind: 'photo' };
}

/**
 * Which of pdf.js's pictures (as photoBoxes keeps them, in its order) are drawn at a slant: neither
 * upright nor a quarter turn, so their box holds paper beside the picture.
 *
 * @param {ArrayLike<number> | undefined | null} coords
 * @param {number} width the canvas's pixels
 * @param {number} height
 * @param {(coords: ArrayLike<number>, width: number, height: number) => unknown[]} boxes viewer-tone.js photoBoxes
 */
export function turnedFlags(coords, width, height, boxes) {
  /** @type {boolean[]} */
  const out = [];
  if (!coords) return out;
  for (let i = 0; i + 5 < coords.length; i += 6) {
    const c = Array.from({ length: 6 }, (_, k) => /** @type {number} */ (coords[i + k]));
    if (boxes(c, width, height).length === 0) continue;
    const [x0, y0, x1, y1, x2, y2] = /** @type {[number, number, number, number, number, number]} */ (c);
    const upright = Math.abs(x1 - x0) * width < 1 && Math.abs(y2 - y0) * height < 1;
    const quarter = Math.abs(y1 - y0) * height < 1 && Math.abs(x2 - x0) * width < 1;
    out.push(!upright && !quarter);
  }
  return out;
}

/**
 * A badge's pixels with the near-white that reaches the picture's edge recoloured as the dark view recolours the
 * page's paper. Where that white meets the badge, each light pixel of the soft edge is read as a blend of the ink
 * beside it (the darkest pixel near it) and white, and becomes that ink over the page's dark in the same share,
 * so the edge stays smooth and leaves no pale rim. Every pixel stays opaque: the copy covers the recoloured drawing
 * under it, which would show through as a rim. The ink itself and white the badge encloses are never touched.
 *
 * @param {Pixels} px
 * @param {{ gray: Uint8Array, white: Uint8Array }} [m] its masks, when sorting made them already
 * @param {Uint8ClampedArray} [out] where to write: a copy of its pixels (made here if not given)
 * @returns {Uint8ClampedArray} out
 */
export function cutout({ width: w, height: h, data }, m = masks(data, w * h), out = new Uint8ClampedArray(data)) {
  const n = w * h;
  const { gray, white } = m;
  // The white reaching the edge: a fill from every white edge pixel, each pixel taken once. A pixel the fill
  // meets and cannot take is where the white meets the badge (`rim`).
  // Each pixel's state: GONE (the page's dark), RIM, DONE (its soft edge worked out).
  const GONE = 1;
  const RIM = 2;
  const DONE = 4;
  const state = new Uint8Array(n);
  const stack = new Int32Array(n);
  /** @type {number[]} */
  const rim = [];
  let top = 0;
  for (let k = 0; k < 2 * w + 2 * h; k++) {
    const p = k < w ? k : k < 2 * w ? n - w + (k - w) : k < 2 * w + h ? (k - 2 * w) * w : (k - 2 * w - h) * w + w - 1;
    if (white[p] && !state[p]) {
      state[p] = GONE;
      stack[top++] = p;
    }
  }
  // Written out for each of the four neighbours: a call for each would cost more than the work, cold.
  while (top > 0) {
    const p = /** @type {number} */ (stack[--top]);
    // As the page recolours its paper (site.css: invert(0.94); hue-rotate leaves a grey as it is).
    for (let c = p * 4; c < p * 4 + 3; c++) out[c] = DARKEN * /** @type {number} */ (data[c]) + (1 - DARKEN) * (255 - /** @type {number} */ (data[c]));
    const x = p % w;
    let q = p - 1;
    if (x > 0 && !(/** @type {number} */ (state[q]) & (GONE | RIM))) {
      if (white[q]) stack[top++] = q;
      else rim.push(q);
      state[q] = white[q] ? GONE : RIM;
    }
    q = p + 1;
    if (x < w - 1 && !(/** @type {number} */ (state[q]) & (GONE | RIM))) {
      if (white[q]) stack[top++] = q;
      else rim.push(q);
      state[q] = white[q] ? GONE : RIM;
    }
    q = p - w;
    if (q >= 0 && !(/** @type {number} */ (state[q]) & (GONE | RIM))) {
      if (white[q]) stack[top++] = q;
      else rim.push(q);
      state[q] = white[q] ? GONE : RIM;
    }
    q = p + w;
    if (q < n && !(/** @type {number} */ (state[q]) & (GONE | RIM))) {
      if (white[q]) stack[top++] = q;
      else rim.push(q);
      state[q] = white[q] ? GONE : RIM;
    }
  }
  // The soft edge: each pixel within R of that white, lighter than the darkest pixel near it, is read as a
  // blend of that ink and white, and becomes that ink over the page's dark in the same share. Only pixels near
  // the rim are looked at.
  const R = 2;
  for (let k = 0; k < rim.length; k++) {
    const e = /** @type {number} */ (rim[k]);
    const ex = e % w;
    const ey = (e - ex) / w;
    for (let y = Math.max(0, ey - R + 1); y <= Math.min(h - 1, ey + R - 1); y++)
      for (let x = Math.max(0, ex - R + 1); x <= Math.min(w - 1, ex + R - 1); x++) {
        const p = y * w + x;
        const at = /** @type {number} */ (state[p]);
        if (at & (GONE | DONE)) continue;
        state[p] = at | DONE;
        let best = -1;
        let bestL = 256;
        for (let qy = Math.max(0, y - R); qy <= Math.min(h - 1, y + R); qy++)
          for (let qx = Math.max(0, x - R); qx <= Math.min(w - 1, x + R); qx++) {
            const q = qy * w + qx;
            if (!(/** @type {number} */ (state[q]) & GONE) && /** @type {number} */ (gray[q]) < bestL) {
              best = q;
              bestL = /** @type {number} */ (gray[q]);
            }
          }
        const light = /** @type {number} */ (gray[p]);
        if (bestL > INK_MAX || light - bestL < 2) continue;
        const a = Math.min(1, Math.max(0, (255 - light) / (255 - bestL)));
        for (let c = 0; c < 3; c++) out[p * 4 + c] = a * /** @type {number} */ (data[best * 4 + c]) + (1 - a) * PAGE_DARK;
      }
  }
  return out;
}

/**
 * A picture's drawn pixels, scaled down to SAMPLE a side, or less far where that would leave fewer than MIN_SCALE
 * pixels a point, and never past SAMPLE_MAX; read once.
 *
 * @param {{ createElement(tag: string): any }} doc
 * @param {any} photo its canvas
 * @param {number} drawn the canvas's pixels a point of the page
 * @returns {Pixels}
 */
function sampleOf(doc, photo, drawn) {
  const side = Math.max(photo.width, photo.height);
  const scale = Math.min(1, SAMPLE_MAX / side, Math.max(SAMPLE / side, MIN_SCALE / drawn));
  const canvas = doc.createElement('canvas');
  canvas.width = Math.max(1, Math.round(photo.width * scale));
  canvas.height = Math.max(1, Math.round(photo.height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(photo, 0, 0, canvas.width, canvas.height);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * The badge's copy with its edge white made the page's dark, laid straight after it; whether it was made. `read`: the
 * picture's pixels (and the masks its sorting made) when its sample was read whole, so neither is made again.
 *
 * @param {{ createElement(tag: string): any }} doc
 * @param {any} photo
 * @param {{ px: Pixels, m?: ReturnType<typeof masks> } | undefined} read
 */
function addCut(doc, photo, read) {
  try {
    const cut = doc.createElement('canvas');
    cut.className = `viewer-photo ${CUT}`;
    cut.setAttribute('aria-hidden', 'true');
    cut.width = photo.width;
    cut.height = photo.height;
    for (const side of /** @type {const} */ (['left', 'top', 'width', 'height'])) cut.style[side] = photo.style[side];
    const context = cut.getContext('2d', { willReadFrequently: true });
    let pixels = read?.px;
    if (pixels === undefined) {
      context.drawImage(photo, 0, 0);
      pixels = /** @type {Pixels} */ (context.getImageData(0, 0, cut.width, cut.height));
    }
    const image = context.createImageData(cut.width, cut.height);
    image.data.set(pixels.data);
    cutout(pixels, read?.m, image.data);
    context.putImageData(image, 0, 0);
    photo.after(cut);
    photo.classList.add(HAS_CUT);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sorts a drawn page's pictures and marks them for the dark view (site.css): ink gets INK, a badge a cut-out
 * copy after it; the rest are left as they are. Each picture's kind is kept in `cache`, by its place on
 * the page, so a page drawn again (a zoom) is not read again; once one picture has taken SLOW_MS or longer
 * (`clock`, in ms), none is sorted again (cache.slow). Returns how each is shown.
 *
 * @param {{ createElement(tag: string): any }} doc
 * @param {any[]} photos the page's picture canvases, in the layer
 * @param {boolean[]} turned turnedFlags, in the same order
 * @param {(Kind | undefined)[] & { slow?: boolean }} cache
 * @param {() => number} clock
 * @param {number} scale the page's canvas pixels a point: under MIN_SCALE, a picture not sorted already is left as printed
 * @returns {Kind[]}
 */
export function lookPhotos(doc, photos, turned, cache, clock, scale) {
  return photos.map((photo, i) => lookPhoto(doc, photo, i, turned, cache, clock, scale));
}

/**
 * lookPhotos for the picture at place `i` alone, so the reader can sort a page's pictures one task at a time.
 *
 * @param {{ createElement(tag: string): any }} doc
 * @param {any} photo
 * @param {number} i its place among the page's pictures
 * @param {boolean[]} turned
 * @param {(Kind | undefined)[] & { slow?: boolean }} cache
 * @param {() => number} clock
 * @param {number} scale
 * @returns {Kind}
 */
export function lookPhoto(doc, photo, i, turned, cache, clock, scale) {
  let kind = cache[i];
  /** @type {{ px: Pixels, m?: ReturnType<typeof masks> } | undefined} */
  let read;
  if (kind === undefined) {
    // Drawn too small to tell (a QR code could hide in it): as printed, and decided when drawn larger.
    if (!(scale >= MIN_SCALE) || cache.slow) return 'photo';
    if (turned[i]) kind = 'cover';
    else {
      const start = clock();
      try {
        const sample = sampleOf(doc, photo, scale);
        const sorted = sortRead(sample);
        kind = sorted.kind;
        if (sample.width === photo.width && sample.height === photo.height) read = sorted.m ? { px: sample, m: sorted.m } : { px: sample };
      } catch {
        kind = 'photo';
      }
      if (clock() - start >= SLOW_MS) {
        cache.slow = true;
        return 'photo';
      }
    }
    cache[i] = kind;
  }
  if (kind === 'ink') photo.classList.add(INK);
  if (kind === 'badge' && !addCut(doc, photo, read)) return 'photo';
  return kind;
}
