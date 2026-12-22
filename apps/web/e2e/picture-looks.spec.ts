// DARKPDF-IMAGES: in the dark view, pictures stop showing as bright white blocks, behind the deploy's
// READER_PICTURES flag. The same made-up page (e2e/picture-pdf.mjs) is read on the site with the flag off
// (SIGN_IN_OFF_URL, today's reader) and on (PICTURES_URL), on a 375 px phone and a desktop:
//   DI-1 the photo as printed; DI-2 the chart and the light screenshot recoloured as the page is; DI-3 the badge's
//   edge white the page's dark, the badge as printed; DI-4 the QR code as printed; DI-5 the slanted badge's paper
//   as today; DI-6 Light pages, the light theme and high contrast exactly as with the flag off; A1/DI-8 with the
//   flag off, the dark view is today's: every picture as printed.
// With E2E_LOOKS_SHOTS set to a folder, the before and after screenshots (A7) and the timings (A2) are written there.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { LOOKS_ID, onPage } from './picture-pdf.mjs';
import { PICTURES_URL, SIGN_IN_OFF_URL } from './servers';
import { control } from './viewer-bar';

const READ = `/read/${LOOKS_ID}`;
const SIZES = [
  { name: 'phone', width: 375, height: 812, deviceScaleFactor: 3 },
  { name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1 },
] as const;
const SHOTS = process.env['E2E_LOOKS_SHOTS'];
/** A2's processor slowdown: four times, unless a run asks otherwise to see what the slowdown adds. */
const RATE = Number(process.env['E2E_LOOKS_RATE'] ?? 4);
type Scheme = { colorScheme: 'dark' | 'light'; contrast?: 'more' | 'no-preference' };
type Seen = (at: [number, number]) => [number, number, number];

/** Points of the page, as fractions from its top left (e2e/picture-pdf.mjs LOOKS). */
const AT = {
  photo: onPage('photo', 0.5, 0.5),
  chartPaper: onPage('chart', 0.625, 0.078),
  screenshotBar: onPage('screenshot', 0.5, 0.05),
  badgeCorner: onPage('badge', 0.06, 0.06),
  badgeNavy: onPage('badge', 0.5, 0.5 - 0.38 * 0.91),
  qrQuiet: onPage('flyer', 260 / 360, 140 / 240),
  turnedPaper: onPage('turned', -14 / 120, -14 / 120),
};

// The phone's size is set by each test; one Chromium and one WebKit run are enough.
test.beforeEach(({ browserName }, info) => {
  test.skip(info.project.name === 'chromium-phone' || browserName === 'firefox', 'each test sets its own size');
});

/**
 * Page 1 opened on `base` at Fit width (as every device opens it, and where the pictures are sorted where the flag is
 * on), then the whole page fitted on the screen (drawn smaller, it keeps their kinds) and in view.
 */
async function open(page: Page, base: string, scheme: Scheme) {
  await page.emulateMedia({ colorScheme: scheme.colorScheme, contrast: scheme.contrast ?? 'no-preference' });
  await page.goto(`${base}${READ}`);
  const sheet = page.locator('#page-1 canvas.viewer-sheet');
  await expect(sheet).toHaveCount(1);
  await expect(page.locator('#page-1 canvas.viewer-photo:not(.viewer-photo--cut)')).toHaveCount(6);
  const sorted = base === PICTURES_URL && scheme.colorScheme === 'dark' && !scheme.contrast;
  if (base === PICTURES_URL) await expect(page.locator('#page-1 canvas.viewer-photo--cut')).toHaveCount(1);
  const wide = await sheet.evaluate((el: HTMLCanvasElement) => el.width);
  await (await control(page, 'fit-page')).click();
  await page.keyboard.press('Escape');
  // On a narrow phone the whole page is as wide as the screen already: nothing is drawn again.
  if (page.viewportSize()!.width > 600) await expect.poll(() => sheet.evaluate((el: HTMLCanvasElement) => el.width)).toBeLessThan(wide);
  await expect(page.locator('#page-1 canvas.viewer-photo:not(.viewer-photo--cut)')).toHaveCount(6);
  if (base === PICTURES_URL) await expect(page.locator('#page-1 canvas.viewer-photo--cut')).toHaveCount(1);
  if (sorted) await expect(page.locator('#page-1 canvas.viewer-photo--ink')).toHaveCount(2);
  await page.locator('#page-1').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.mouse.move(0, 0);
  await page.waitForTimeout(150);
}

/** What the reader sees of page 1, fitted whole on the screen: a pixel at a point; with `shot`, the picture is also kept (A7). */
async function seen(page: Page, shot?: string): Promise<Seen> {
  const clip = (await page.locator('#page-1').boundingBox())!;
  const png = await page.screenshot({ clip });
  if (SHOTS && shot) {
    mkdirSync(SHOTS, { recursive: true });
    writeFileSync(join(SHOTS, `${shot}.png`), png);
  }
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return ([x, y]) => {
    const i = (Math.min(info.height - 1, Math.round(y * info.height)) * info.width + Math.min(info.width - 1, Math.round(x * info.width))) * info.channels;
    return [data[i]!, data[i + 1]!, data[i + 2]!];
  };
}

const dark = (rgb: number[]) => Math.max(...rgb) < 50;
const white = (rgb: number[]) => Math.min(...rgb) > 215;
const near = (a: number[], b: number[], by = 16) => a.every((v, k) => Math.abs(v - b[k]!) <= by);

for (const { name, width, height, deviceScaleFactor } of SIZES) {
  test.describe(`${name} (${width} px)`, () => {
    test.use({ viewport: { width, height }, deviceScaleFactor });

    test('DI-8, A1: with the flag off, the dark view is as it was: every picture as printed, white blocks and all', async ({ page }, info) => {
      await open(page, SIGN_IN_OFF_URL, { colorScheme: 'dark' });
      await expect(page.locator('[data-viewer]')).toHaveAttribute('data-tone', 'dark');
      await expect(page.locator('[data-viewer]')).not.toHaveAttribute('data-pictures', /./);
      await expect(page.locator('#page-1 .viewer-photo--ink, #page-1 .viewer-photo--cut, #page-1 .viewer-photo--has-cut')).toHaveCount(0);
      const off = await seen(page, `before-dark-${name}-${info.project.name}`);
      for (const at of [AT.chartPaper, AT.screenshotBar, AT.badgeCorner, AT.qrQuiet, AT.turnedPaper]) expect(white(off(at)), `${at}: ${off(at)}`).toBe(true);
    });

    test('DI-1..DI-5: with it on, the dark view sorts the pictures', async ({ page }, info) => {
      await open(page, SIGN_IN_OFF_URL, { colorScheme: 'dark' });
      const off = await seen(page);
      await open(page, PICTURES_URL, { colorScheme: 'dark' });
      await expect(page.locator('[data-viewer]')).toHaveAttribute('data-pictures', 'sort');
      const on = await seen(page, `after-dark-${name}-${info.project.name}`);
      // DI-1: the photo as printed, never a negative.
      expect(near(on(AT.photo), off(AT.photo)), `photo ${on(AT.photo)} vs ${off(AT.photo)}`).toBe(true);
      // DI-2: the chart's paper and the screenshot's pale bar take the page's dark.
      expect(dark(on(AT.chartPaper)), `chart ${on(AT.chartPaper)}`).toBe(true);
      expect(dark(on(AT.screenshotBar)), `screenshot ${on(AT.screenshotBar)}`).toBe(true);
      await expect(page.locator('#page-1 canvas.viewer-photo--ink')).toHaveCount(2);
      // DI-3: the badge's edge white is the page's dark; its navy stays navy (not recoloured).
      expect(dark(on(AT.badgeCorner)), `badge corner ${on(AT.badgeCorner)}`).toBe(true);
      const [r, g, b] = on(AT.badgeNavy);
      expect(b > r + 30 && b > g + 30 && b < 140, `badge navy ${[r, g, b]}`).toBe(true);
      // No pale rim round it: just outside its edge, all the way round, nothing lighter than its navy.
      for (let k = 0; k < 16; k++) {
        const at = onPage('badge', 0.5 + 0.386 * Math.cos((k * Math.PI) / 8), 0.5 + 0.386 * Math.sin((k * Math.PI) / 8));
        expect(Math.max(...on(at)), `badge rim ${k}: ${on(at)}`).toBeLessThan(110);
      }
      // DI-4: the QR code's quiet zone as printed; DI-5: the slanted badge's box keeps its paper, as today.
      expect(white(on(AT.qrQuiet)), `qr ${on(AT.qrQuiet)}`).toBe(true);
      expect(white(on(AT.turnedPaper)), `turned ${on(AT.turnedPaper)}`).toBe(true);
    });

    test('DI-6: Light pages, the light theme and high contrast show the page exactly as with the flag off', async ({ page }) => {
      await open(page, PICTURES_URL, { colorScheme: 'dark' });
      await (await control(page, 'tone')).click();
      await page.keyboard.press('Escape');
      await page.mouse.move(0, 0);
      await page.waitForTimeout(150);
      await expect(page.locator('[data-viewer]')).toHaveClass(/viewer--light-pages/);
      const printed = await seen(page);
      for (const at of [AT.chartPaper, AT.screenshotBar, AT.badgeCorner, AT.qrQuiet]) expect(white(printed(at)), `light pages ${at}: ${printed(at)}`).toBe(true);
      for (const scheme of [{ colorScheme: 'light' }, { colorScheme: 'dark', contrast: 'more' }] satisfies Scheme[]) {
        await page.context().clearCookies();
        await open(page, SIGN_IN_OFF_URL, scheme);
        const off = await seen(page);
        await open(page, PICTURES_URL, scheme);
        await expect(page.locator('[data-viewer]')).toHaveAttribute('data-tone', scheme.contrast ? 'tint' : 'light');
        const on = await seen(page);
        for (const [what, at] of Object.entries(AT)) expect(near(on(at), off(at), 4), `${scheme.colorScheme}/${scheme.contrast ?? ''} ${what}: ${on(at)} vs ${off(at)}`).toBe(true);
      }
    });
  });
}

// A2: the cost of sorting, on a phone (375 px, 3 device pixels a pixel) with its processor slowed four times. The
// page is opened with the flag off (nothing sorted, the sorting's code not yet run), then its six pictures are
// sorted in order as the reader sorts them: the first pays for the code's first run (cold), as on a real first
// page; then each again (warm). The first must stay under SLOW_MS, or a phone this slow would never sort.
test('A2: sorting a picture stays under about 50 ms on a phone slowed four times, and the first under SLOW_MS', async ({ browser, browserName }, info) => {
  test.skip(browserName !== 'chromium' || info.project.name !== 'chromium-desktop', 'Chromium alone can slow its processor');
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto(`${SIGN_IN_OFF_URL}${READ}`);
  await expect(page.locator('#page-1 canvas.viewer-photo')).toHaveCount(6);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: RATE });
  const result = await page.evaluate(async () => {
    const picture = await import('/scripts/viewer-picture.js' as string);
    const photos = [...document.querySelectorAll<HTMLCanvasElement>('#page-1 canvas.viewer-photo')];
    // The page's canvas pixels a point (612 points wide), as the reader passes it.
    const scale = document.querySelector<HTMLCanvasElement>('#page-1 canvas.viewer-sheet')!.width / 612;
    const round = (ms: number) => Math.round(ms * 10) / 10;
    const pass = () =>
      photos.map((photo) => {
        const copy = document.createElement('canvas');
        [copy.width, copy.height] = [photo.width, photo.height];
        copy.getContext('2d')!.drawImage(photo, 0, 0);
        const start = performance.now();
        const [kind] = picture.lookPhotos(document, [copy], [false], [], () => 0, scale);
        return { kind, ms: round(performance.now() - start), pixels: `${photo.width}x${photo.height}` };
      });
    const cold = pass();
    const warm = pass();
    return { scale: round(scale), slowMs: picture.SLOW_MS, cold, warm };
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await context.close();
  if (SHOTS) writeFileSync(join(SHOTS, `timings-rate${RATE}.json`), `${JSON.stringify(result, null, 2)}\n`);
  info.annotations.push({ type: 'timings', description: JSON.stringify(result) });
  // The slanted badge is sorted here without its slant (the reader leaves it as printed for that alone).
  expect(result.warm.map((t) => t.kind).slice(0, 5)).toEqual(['photo', 'ink', 'ink', 'badge', 'qr']);
  expect(result.cold[0]!.ms, JSON.stringify(result.cold[0])).toBeLessThan(result.slowMs);
  for (const t of result.warm) expect(t.ms, JSON.stringify(t)).toBeLessThan(60);
});
