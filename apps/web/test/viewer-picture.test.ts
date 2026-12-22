// public/scripts/viewer-picture.js (DARKPDF-IMAGES): in the dark view, each picture is sorted from its drawn
// pixels so most no longer show as a bright white block on the dark page. Photos (D-1), QR codes (D-4) and a
// picture drawn at a slant (D-5) stay as printed; ink on white and light screenshots are recoloured as the page
// is (D-2); a dark badge on white loses only the white that reaches its edge, softly (D-3). Unsure, an error or
// a slow device: as printed. Every picture here is made up (e2e/picture-samples.mjs).
import { describe, expect, it } from 'vitest';
import { badge, blank, flyer, lineArt, matted, mixed, photo, qr, screenshot, shrink, thickStrokes } from '../e2e/picture-samples.mjs';
import { CUT, INK, MIN_SCALE, SAMPLE, SAMPLE_MAX, SLOW_MS, cutout, hasFinder, lookPhotos, sortPicture, turnedFlags } from '../public/scripts/viewer-picture.js';
import { photoBoxes } from '../public/scripts/viewer-tone.js';
import { FakeDoc, FakeEl } from './viewer-fakes';

type Pixels = { width: number; height: number; data: Uint8ClampedArray };
const lum = (d: Uint8ClampedArray, i: number) => 0.299 * d[i]! + 0.587 * d[i + 1]! + 0.114 * d[i + 2]!;
const at = (px: Pixels, x: number, y: number) => (y * px.width + x) * 4;
/** Whether pixel i of the made-up badge lies well inside its disc (its gold ring and white letters are its own). */
const inksInside = (px: Pixels, i: number) => {
  const p = i / 4;
  const [x, y] = [p % px.width, Math.floor(p / px.width)];
  return Math.hypot(x + 0.5 - px.width / 2, y + 0.5 - px.height / 2) < Math.min(px.width, px.height) * 0.38 - 2;
};

describe('sortPicture', () => {
  it('D-1: a photo stays as it is, and so does a photo on a white mat (the mat may go dark, the photo never)', () => {
    expect(sortPicture(photo())).toBe('photo');
    expect(['photo', 'badge']).toContain(sortPicture(matted()));
  });

  it('D-2: ink on white (a line chart) and a light screenshot are recoloured as the page is', () => {
    expect(sortPicture(lineArt())).toBe('ink');
    expect(sortPicture(screenshot())).toBe('ink');
    // A blank white picture is paper: recoloured with the page.
    expect(sortPicture(blank(60, 40))).toBe('ink');
  });

  it('D-3: a dark badge on white is a badge', () => {
    expect(sortPicture(badge())).toBe('badge');
  });

  it('D-4: a QR code stays as printed, alone or on its quiet zone inside a larger picture (A5)', () => {
    expect(sortPicture(qr())).toBe('qr');
    expect(sortPicture(qr(3))).toBe('qr');
    expect(sortPicture(flyer())).toBe('qr');
  });

  it('D-4: a QR code drawn smaller, down to about two pixels a module (averaged, as a browser draws it), is still found', () => {
    // The flyer's code has 3 px modules: shrunk by 1.5 they are 2 px, blurred at every edge.
    for (const factor of [1.25, 1.5]) expect(sortPicture(shrink(flyer(), factor)), String(factor)).toBe('qr');
    for (const factor of [1.5, 2.5, 3]) expect(sortPicture(shrink(qr(6), factor)), String(factor)).toBe('qr');
  });

  it('bold strokes on white are ink too: recoloured, as bold text on the page is', () => {
    expect(sortPicture(thickStrokes())).toBe('ink');
  });

  it('fails safe: unsure (part solid, part strokes), too small, or not pixels at all is left as it is', () => {
    expect(sortPicture(mixed())).toBe('photo');
    expect(sortPicture(blank(4, 4))).toBe('photo');
    expect(sortPicture({ width: 10, height: 10, data: new Uint8ClampedArray(3) })).toBe('photo');
    expect(sortPicture(undefined as unknown as Pixels)).toBe('photo');
    expect(sortPicture({ width: 0, height: 0, data: new Uint8ClampedArray(0) })).toBe('photo');
  });

  it('a picture that is mostly white yet edged in colour (a photo cropped onto paper) is left as it is', () => {
    const px = blank(120, 120);
    for (let x = 0; x < 120; x++) for (const y of [0, 1, 2, 117, 118, 119]) px.data.set([200, 40, 40, 255], at(px, x, y));
    for (let y = 0; y < 120; y++) for (const x of [0, 1, 2, 117, 118, 119]) px.data.set([200, 40, 40, 255], at(px, x, y));
    expect(sortPicture(px)).toBe('photo');
  });
});

describe('hasFinder', () => {
  const gray = (px: Pixels) => Uint8Array.from({ length: px.width * px.height }, (_, p) => lum(px.data, p * 4));
  it("finds a QR code's finder pattern across rows and down columns, and not in ink, a badge or a photo", () => {
    for (const px of [qr(), qr(3), flyer()]) expect(hasFinder(gray(px), px.width, px.height)).toBe(true);
    for (const px of [lineArt(), screenshot(), badge(), photo()]) expect(hasFinder(gray(px), px.width, px.height)).toBe(false);
  });

  it('needs the pattern both ways: stripes that match across but not down are no finder', () => {
    const px = blank(80, 80);
    // Columns 10..44: dark 5, light 5, dark 15, light 5, dark 5, every row alike.
    const runs: [number, number][] = [[10, 15], [20, 35], [40, 45]];
    for (let y = 0; y < 80; y++) for (const [a, b] of runs) for (let x = a; x < b; x++) px.data.set([0, 0, 0, 255], at(px, x, y));
    expect(hasFinder(gray(px), 80, 80)).toBe(false);
  });
});

describe('turnedFlags', () => {
  it('D-5: a picture drawn at a slant (paper shows in its box) is marked; upright, quarter-turned and mirrored are not', () => {
    const upright = [0.1, 0.2, 0.1, 0.5, 0.6, 0.2];
    const quarter = [0.6, 0.2, 0.1, 0.2, 0.6, 0.5];
    const mirrored = [0.6, 0.2, 0.6, 0.5, 0.1, 0.2];
    const slant = [0.5, 0.1, 0.3, 0.4, 0.8, 0.3];
    expect(turnedFlags([...upright, ...quarter, ...mirrored, ...slant], 1000, 1000, photoBoxes)).toEqual([false, false, false, true]);
  });

  it('keeps step with photoBoxes: a picture photoBoxes leaves out has no flag either', () => {
    const coords = [0.1, 0.1, 0.1, 0.1005, 0.3, 0.1, 0.5, 0.1, 0.3, 0.4, 0.8, 0.3];
    expect(photoBoxes(coords, 1000, 1000)).toHaveLength(1);
    expect(turnedFlags(coords, 1000, 1000, photoBoxes)).toEqual([true]);
    expect(turnedFlags(undefined, 1000, 1000, photoBoxes)).toEqual([]);
  });
});

describe('cutout', () => {
  // The cut-out is opaque, laid over the badge as printed: what shows is what it holds, never the drawing under it
  // (in the dark view that drawing is recoloured, and its badge would show through as a pale rim).
  const PAGE = [15, 15, 15];
  const rgb = (d: Uint8ClampedArray, i: number) => [...d.subarray(i, i + 3)];

  it('D-3: the white that reaches the edge becomes the page\'s dark, the badge keeps its colours, and white inside it stays', () => {
    const px = badge();
    const out = cutout(px);
    for (const i of [at(px, 0, 0), at(px, 5, 110)]) expect([...out.subarray(i, i + 4)]).toEqual([...PAGE, 255]);
    // The navy centre and the gold ring, untouched.
    const centre = at(px, 110, 110 - 40);
    expect([...out.subarray(centre, centre + 4)]).toEqual([...px.data.subarray(centre, centre + 4)]);
    // The letters' white is inside the badge: kept as printed.
    const letter = at(px, Math.round(110 - 0.35 * 0.38 * 220), 110);
    expect(Math.min(...px.data.subarray(letter, letter + 3))).toBeGreaterThan(240);
    expect([...out.subarray(letter, letter + 4)]).toEqual([...px.data.subarray(letter, letter + 4)]);
    // Every pixel opaque.
    for (let i = 3; i < out.length; i += 4) expect(out[i]).toBe(255);
  });

  it('a near-white edge is recoloured as the page would recolour it: slightly off-white paper is slightly lighter dark', () => {
    const px = blank(40, 40, [240, 240, 240]);
    for (let y = 10; y < 30; y++) for (let x = 10; x < 30; x++) px.data.set([20, 30, 90, 255], at(px, x, y));
    const out = cutout(px);
    // invert(0.94): 240 * 0.06 + 15 * 0.94 = 28.5, which a byte holds as 28 (halves round to even).
    expect(rgb(out, at(px, 0, 0))).toEqual([28, 28, 28]);
  });

  it('never fills under dark ink: the badge keeps every bit of its ink', () => {
    const px = badge();
    const out = cutout(px);
    const inks = new Set(['20,30,90', '200,160,40']);
    for (let i = 0; i < out.length; i += 4) {
      const was = [...px.data.subarray(i, i + 4)];
      // The badge's own colours are untouched; a pixel of its soft edge is its ink over the page's dark, never lighter than it was.
      if (inks.has(was.slice(0, 3).join())) expect([...out.subarray(i, i + 4)]).toEqual(was);
      else if (lum(px.data, i) < 150) expect(lum(out, i)).toBeLessThanOrEqual(lum(px.data, i) + 1);
    }
  });

  it('leaves a soft edge, not a jagged one, and no light rim on the dark page', () => {
    const px = badge();
    const out = cutout(px);
    // Between the page's dark and the navy: blends, not a step.
    const between = [];
    for (let i = 0; i < out.length; i += 4) {
      const b = rgb(out, i)[2];
      if (b! > 20 && b! < 85 && rgb(px.data, i).join() !== '20,30,90') between.push(i);
    }
    expect(between.length).toBeGreaterThan(50);
    // Nothing that was the white round the badge, nor its edge, is lighter than the navy's lightest channel.
    for (let i = 0; i < out.length; i += 4) if (lum(px.data, i) > 60 && !inksInside(px, i)) expect(Math.max(...rgb(out, i))).toBeLessThan(110);
  });

  it('a picture with no white edge is returned as it is', () => {
    const px = photo(40, 30);
    expect([...cutout(px)]).toEqual([...px.data]);
  });
});

describe('lookPhotos', () => {
  /** A canvas whose drawn pixels are `px`: a sample canvas drawing it reads them back, scaled by nearest pixel. */
  function photoCanvas(px: Pixels) {
    const el = Object.assign(new FakeEl('canvas'), { width: px.width, height: px.height, pixels: px });
    el.className = 'viewer-photo';
    el.style.left = '10%';
    el.style.top = '20%';
    el.style.width = '30%';
    el.style.height = '40%';
    return el;
  }
  class PixelDoc extends FakeDoc {
    reads = 0;
    taint = false;
    override createElement(tag: string) {
      const el = super.createElement(tag) as FakeEl & { put?: Uint8ClampedArray };
      el.getContext = () =>
        ({
          canvas: el,
          drawImage: (...args: unknown[]) => el.drawn.push(args),
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            this.reads++;
            if (this.taint) throw Object.assign(new Error('tainted'), { name: 'SecurityError' });
            const src = (el.drawn[0]![0] as { pixels: Pixels }).pixels;
            const data = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++)
              for (let x = 0; x < w; x++) {
                const s = (Math.floor((y * src.height) / h) * src.width + Math.floor((x * src.width) / w)) * 4;
                data.set(src.data.subarray(s, s + 4), (y * w + x) * 4);
              }
            return { width: w, height: h, data };
          },
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (image: { data: Uint8ClampedArray }) => {
            el.put = image.data;
          },
        }) as never;
      return el;
    }
  }
  const setup = (...pics: Pixels[]) => {
    const doc = new PixelDoc(new FakeEl('body'));
    const layer = new FakeEl('div');
    const photos = pics.map(photoCanvas);
    layer.replaceChildren(new FakeEl('canvas'), ...photos);
    return { doc, layer, photos };
  };

  it('sorts each picture once, from a sample no larger than SAMPLE a side, and marks ink and badges', () => {
    const { doc, layer, photos } = setup(photo(), lineArt(), badge(), qr(), photo(500, 400));
    const cache: Parameters<typeof lookPhotos>[3] = [];
    const kinds = lookPhotos(doc, photos, [false, false, false, false, false], cache, () => 0, 2);
    expect(kinds).toEqual(['photo', 'ink', 'badge', 'qr', 'photo']);
    expect(photos.map((p) => [...p.classes].sort().join(' '))).toEqual(["viewer-photo", `viewer-photo ${INK}`, 'viewer-photo viewer-photo--has-cut', 'viewer-photo', 'viewer-photo']);
    const big = doc.created.find((c) => (c.drawn[0]?.[0] as FakeEl | undefined) === photos[4] && c.width <= SAMPLE)!;
    expect(Math.max(big.width, big.height)).toBe(SAMPLE);
    // The badge's cut-out copy sits straight after it, placed as it is, at its size.
    const cut = layer.children[layer.children.indexOf(photos[2]!) + 1]!;
    expect(cut.classes.has(CUT)).toBe(true);
    expect([cut.width, cut.height, cut.style.left, cut.style.top, cut.style.width, cut.style.height]).toEqual([220, 220, '10%', '20%', '30%', '40%']);
    expect(cut.getAttribute('aria-hidden')).toBe('true');
    expect([...(cut as FakeEl & { put?: Uint8ClampedArray }).put!.subarray(0, 4)]).toEqual([15, 15, 15, 255]);
    // The badge's sample was read whole: its cut-out is made from it, not read again.
    expect(doc.reads).toBe(5);
    // Drawn again (a zoom), the sorting is not read again: only the badge's cut-out is made anew.
    const again = setup(photo(), lineArt(), badge(), qr(), photo(500, 400));
    again.doc.reads = 0;
    expect(lookPhotos(again.doc, again.photos, [false, false, false, false, false], cache, () => 0, 2)).toEqual(kinds);
    expect(again.doc.reads).toBe(1);
  });

  it('A5: drawn too small for a QR code to be found (under MIN_SCALE pixels a point), nothing is sorted or kept', () => {
    const { doc, photos } = setup(lineArt(), badge());
    const cache: Parameters<typeof lookPhotos>[3] = [];
    expect(lookPhotos(doc, photos, [false, false], cache, () => 0, MIN_SCALE - 0.01)).toEqual(['photo', 'photo']);
    expect(doc.reads).toBe(0);
    expect(cache).toEqual([]);
    expect(photos.every((p) => p.className === 'viewer-photo')).toBe(true);
  });

  it('kinds sorted at a fine enough drawing are shown on a smaller one too: a whole page fitted on a small screen', () => {
    const cache: Parameters<typeof lookPhotos>[3] = [];
    const first = setup(lineArt(), badge());
    expect(lookPhotos(first.doc, first.photos, [false, false], cache, () => 0, 2)).toEqual(['ink', 'badge']);
    const small = setup(lineArt(), badge());
    expect(lookPhotos(small.doc, small.photos, [false, false], cache, () => 0, 0.8)).toEqual(['ink', 'badge']);
    expect(small.photos[0]!.classes.has(INK)).toBe(true);
    expect(small.layer.children.some((c) => c.classes.has(CUT))).toBe(true);
  });

  it('samples a large picture drawn small on the page finely enough: at least MIN_SCALE pixels a point, up to SAMPLE_MAX a side', () => {
    // 1000 x 800 pixels drawn at 4 pixels a point: SAMPLE a side would be 1.54 a point, so 384 stays;
    // drawn at 1.5 a point, 1.25 a point needs 417; a huge one is held to SAMPLE_MAX.
    for (const [w, h, scale, side] of [[1000, 800, 4, SAMPLE], [500, 400, 1.5, 417], [4000, 3000, 1.5, SAMPLE_MAX], [1200, 900, 2, 750]] as const) {
      // A canvas of that size; its pixels come from a small photo (the fake reads them back at any size).
      const { doc, photos } = setup(photo(40, 30));
      Object.assign(photos[0]!, { width: w, height: h });
      lookPhotos(doc, photos, [false], [], () => 0, scale);
      const sample = doc.created.find((c) => (c.drawn[0]?.[0] as FakeEl | undefined) === photos[0])!;
      expect(Math.max(sample.width, sample.height), `${w} at ${scale}`).toBe(side);
    }
  });

  it('D-5: a picture drawn at a slant is left as it is, unread', () => {
    const { doc, photos } = setup(badge());
    expect(lookPhotos(doc, photos, [true], [], () => 0, 2)).toEqual(['cover']);
    expect(doc.reads).toBe(0);
    expect([...photos[0]!.classes]).toEqual(['viewer-photo']);
  });

  it('A3: an error or a tainted canvas leaves the picture as it is', () => {
    const tainted = setup(lineArt());
    tainted.doc.taint = true;
    expect(lookPhotos(tainted.doc, tainted.photos, [false], [], () => 0, 2)).toEqual(['photo']);
    expect([...tainted.photos[0]!.classes]).toEqual(['viewer-photo']);
    const broken = setup(lineArt());
    broken.photos[0]!.getContext = () => {
      throw new Error('no context');
    };
    broken.doc.createElement = () => {
      throw new Error('no canvas');
    };
    expect(lookPhotos(broken.doc, broken.photos, [false], [], () => 0, 2)).toEqual(['photo']);
  });

  it('A3: the badge whose cut-out fails keeps its picture as printed', () => {
    const { doc, layer, photos } = setup(badge());
    const make = doc.createElement.bind(doc);
    let n = 0;
    doc.createElement = (tag: string) => {
      n++;
      if (n === 2) throw new Error('out of memory');
      return make(tag);
    };
    expect(lookPhotos(doc, photos, [false], [], () => 0, 2)).toEqual(['photo']);
    expect(layer.children).toHaveLength(2);
    expect([...photos[0]!.classes]).toEqual(['viewer-photo']);
  });

  it('A3: a slow device stops sorting: a picture that took longer than SLOW_MS, and every one after it, is left as it is', () => {
    const { doc, photos } = setup(lineArt(), lineArt(), lineArt());
    let t = 0;
    const clock = () => (t += SLOW_MS);
    const cache: Parameters<typeof lookPhotos>[3] = [];
    expect(lookPhotos(doc, photos, [false, false, false], cache, clock, 2)).toEqual(['photo', 'photo', 'photo']);
    expect(doc.reads).toBe(1);
    expect(photos.every((p) => !p.classes.has(INK))).toBe(true);
  });
});
