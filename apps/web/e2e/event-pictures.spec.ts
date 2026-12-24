// The event pictures on Home, an event's page, About us and Join, in a browser. Every picture is a drawing and
// every word made up. The site here is one of the test's own, with a stand-in API that can take a picture down
// while the test runs. Between the two and the browser stands a small edge that can say how old an answer is: a
// browser's cache goes by that, and by no clock a test could move.
import AxeBuilder from '@axe-core/playwright';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { Code, ConnectError } from '@connectrpc/connect';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { SIZE_COOKIE, SIZES, THEMES, THEME_COOKIE } from '../server/prefs.mjs';
import { ContentService } from '../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventCategory, EventService, EventVisibility, OccurrenceStatus } from '../src/gen/nwfl/mensa/v1/event_pb.js';
import { PictureCrop, PicturePlace, PictureService, PictureSize } from '../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { drawing } from './drawings.mjs';
import { signIn } from './signin';

const id = (n: number) => `f7000000-0000-4000-8000-00000000000${n}`;
const SERIES = 'f8000000-0000-4000-8000-000000000001';
const EVENT = `/events/${SERIES}_2026-11-04`;
const CLOTH = { 1: [40, 110, 120], 2: [120, 60, 90], 3: [90, 110, 50], 4: [60, 70, 130], 5: [150, 90, 40] } as const;
type N = keyof typeof CLOTH;
const PLACES: Partial<Record<PicturePlace, N>> = { [PicturePlace.HOME]: 1, [PicturePlace.ABOUT_FIRST]: 2, [PicturePlace.ABOUT_SECOND]: 3, [PicturePlace.JOIN]: 4, [PicturePlace.EVENT]: 5 };
const CAPTION = 'Lunch on the bay, with a window and three plates';
const ALT = 'A long table with three plates of food in front of a window';
const WIDTHS: Partial<Record<PictureSize, number>> = { [PictureSize.WEBP_512]: 512, [PictureSize.WEBP_1024]: 1024, [PictureSize.WEBP_1600]: 1600, [PictureSize.JPEG_1024]: 1024 };
const PAGES = ['/', EVENT, '/about', '/join'];

/** What the stand-in does now. gone: taken down; broken: the API has the picture and cannot give it; upright: it stands. */
const api = { gone: new Set<number>(), broken: false, upright: false, alt: ALT };
/**
 * What the edge says of a picture's age, in seconds; the reader's settings, which it adds, as a browser keeps the
 * site's cookies over https alone; and the pictures the browser has asked for.
 */
const edge = { age: 0, cookie: '', asked: [] as string[] };
let site = '';
const ends: (() => void)[] = [];

const shape = (width: number): [number, number] => (api.upright ? [Math.round(width * 0.75), width] : [width, Math.round((width * 2) / 3)]);

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  const made = new Map<string, Buffer>();
  const bytesOf = (n: N, width: number) => {
    const key = `${n} ${width} ${api.upright}`;
    made.set(key, made.get(key) ?? drawing(...shape(width), CLOTH[n]));
    return made.get(key)!;
  };
  const adapter = connectNodeAdapter({
    grpc: true, grpcWeb: false, connect: false,
    routes: (router) => {
      router.service(ContentService, { listPublishedItems: () => ({ items: [] }), getRoster: () => ({ offices: [] }) });
      router.service(EventService, {
        listOccurrences: () => ({ occurrences: [] }),
        listSeries: () => ({ series: [{ id: SERIES, title: 'Made-up lunch', category: EventCategory.LUNCH }] }),
        getOccurrence: () => ({ occurrence: { id: `${SERIES}:2026-11-04`, seriesId: SERIES, title: 'Made-up lunch', visibility: EventVisibility.PUBLIC, status: OccurrenceStatus.SCHEDULED, localDate: { year: 2026, month: 11, day: 4 } } }),
      });
      router.service(PictureService, {
        getPlacedPicture: ({ place }) => {
          const n = PLACES[place];
          if (n === undefined || api.gone.has(n)) return {};
          const copies = [PictureSize.WEBP_512, PictureSize.WEBP_1024, PictureSize.WEBP_1600, PictureSize.JPEG_1024].map((size) => ({ size, width: shape(WIDTHS[size]!)[0], height: shape(WIDTHS[size]!)[1] }));
          return { picture: { pictureId: id(n), caption: CAPTION, altText: api.alt, takenMonth: { year: 2026, month: 10 }, crop: PictureCrop.BOTTOM, copies } };
        },
        async *readPicture(req) {
          const n = Number(req.pictureId.at(-1)) as N;
          if (api.gone.has(n) || !(n in CLOTH)) throw new ConnectError('picture not found', Code.NotFound);
          if (api.broken) throw new ConnectError('gone', Code.Unavailable);
          const bytes = bytesOf(n, WIDTHS[req.size]!);
          const sha256 = createHash('sha256').update(bytes).digest();
          const unchanged = sha256.equals(req.knownSha256);
          yield { part: { case: 'info' as const, value: { mimeType: 'image/webp', sizeBytes: BigInt(bytes.length), sha256, unchanged } } };
          if (!unchanged) for (let at = 0; at < bytes.length; at += 65_536) yield { part: { case: 'chunk' as const, value: bytes.subarray(at, at + 65_536) } };
        },
      });
    },
  });
  const standIn = http2.createServer((req, res) => void adapter(req, res));
  await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
  const child: ChildProcess = spawn(process.execPath, ['server/serve.mjs'], { env: { PATH: process.env['PATH'], PORT: '0', HOST: '127.0.0.1', API_URL: `http://127.0.0.1:${(standIn.address() as AddressInfo).port}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<number>((resolve, reject) => {
    child.stdout!.on('data', (data: Buffer) => {
      const line = data.toString().split('\n').find((l) => l.includes('"listening"'));
      if (line) resolve((JSON.parse(line) as { port: number }).port);
    });
    child.once('exit', () => reject(new Error('the site did not start')));
  });
  const front = http.createServer((req, res) => {
    const picture = req.url!.startsWith('/pictures/');
    if (picture) edge.asked.push(req.url!);
    req.pipe(http.request({ port, host: '127.0.0.1', path: req.url, method: req.method, headers: { ...req.headers, ...(edge.cookie ? { cookie: edge.cookie } : {}) } }, (answer) => {
      res.writeHead(answer.statusCode!, { ...answer.headers, ...(picture && edge.age > 0 ? { age: String(edge.age) } : {}) });
      answer.pipe(res);
    }));
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  ends.push(() => child.kill(), () => (front.closeAllConnections(), front.close()), () => standIn.close());
});
test.afterAll(() => ends.splice(0).forEach((end) => end()));
test.beforeEach(() => {
  api.gone.clear();
  Object.assign(api, { broken: false, upright: false, alt: ALT });
  Object.assign(edge, { age: 0, cookie: '', asked: [] });
});

const pictures = (page: Page) => page.locator('main figure img');
/** Every picture of the page, once each has been scrolled to and has arrived. */
async function arrived(page: Page): Promise<void> {
  for (const img of await pictures(page).all()) {
    await img.scrollIntoViewIfNeeded();
    await expect(img).toHaveJSProperty('complete', true);
    expect(await img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  }
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('each page shows its pictures, with their words under them', async ({ page }) => {
  for (const path of PAGES) {
    await page.goto(site + path);
    await expect(pictures(page)).toHaveCount(path === '/about' ? 2 : 1);
    await arrived(page);
    await expect(page.getByRole('img', { name: ALT }).first()).toBeVisible();
    const [img, words] = [await pictures(page).first().boundingBox(), await page.locator('main figcaption').first().boundingBox()];
    expect(words!.y).toBeGreaterThanOrEqual(img!.y + img!.height);
    expect(await sideways(page), path).toBeLessThanOrEqual(0);
  }
  await page.goto(site + EVENT);
  await expect(page.locator('figcaption')).toHaveText(`From an earlier lunch, October 2026 ${CAPTION}`);
});

test('nothing on a page moves when its pictures arrive', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'only Chromium measures it');
  let open = (): void => {};
  let gate = Promise.resolve();
  await page.route('**/pictures/**', async (route) => {
    await gate;
    await route.continue();
  });
  for (const path of PAGES) {
    gate = new Promise((resolve) => (open = resolve));
    await page.goto(site + path, { waitUntil: 'domcontentloaded' });
    // The page's own letters have come by now, which may move it; from here on, only pictures arrive.
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      (window as unknown as { moved: number }).moved = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) (window as unknown as { moved: number }).moved += (entry as unknown as { value: number }).value;
      }).observe({ type: 'layout-shift' });
    });
    expect(await pictures(page).first().evaluate((el: HTMLImageElement) => el.naturalWidth), path).toBe(0);
    const before = await page.locator('main').evaluate((el) => el.scrollHeight);
    open();
    await arrived(page);
    expect(await page.locator('main').evaluate((el) => el.scrollHeight), path).toBe(before);
    expect(await page.evaluate(() => (window as unknown as { moved: number }).moved), path).toBeLessThan(0.001);
  }
});

test('a picture that cannot be shown leaves its place and its words, and the page as it was', async ({ page }) => {
  await page.goto(`${site}/about`);
  await arrived(page);
  const whole = await pictures(page).first().boundingBox();
  api.broken = true;
  const fresh = await page.context().newPage();
  await fresh.goto(`${site}/join`);
  await fresh.goto(`${site}/about?again=1`);
  // Another address of the same page; its pictures are asked for anew.
  await fresh.reload();
  await expect.poll(() => pictures(fresh).first().evaluate((el: HTMLImageElement) => el.complete)).toBe(true);
  expect(await pictures(fresh).first().getAttribute('alt')).toBe(ALT);
  const kept = await pictures(fresh).first().boundingBox();
  expect(Math.abs(kept!.height - whole!.height)).toBeLessThan(2);
  expect(Math.abs(kept!.width - whole!.width)).toBeLessThan(2);
});

/** The words behind the first picture: whether they are seen, whole, inside its frame; and how high the frame is and its picture would be. */
const wordsOf = (page: Page) =>
  page.locator('main .shot').first().evaluate((shot) => {
    const [frame, words, img] = ['.shot__frame', '.shot__words', 'img'].map((name) => shot.querySelector(name) as HTMLElement) as [HTMLElement, HTMLElement, HTMLImageElement];
    const [f, w] = [frame.getBoundingClientRect(), words.getBoundingClientRect()];
    return {
      seen: words.checkVisibility() && getComputedStyle(img).opacity === '0',
      whole: words.scrollHeight <= words.clientHeight && words.scrollWidth <= words.clientWidth && w.height <= f.height + 1 && words.textContent === img.alt,
      frame: f.height,
      picture: (f.width * 2) / 3,
      caption: shot.querySelector('figcaption')!.getBoundingClientRect().top - f.bottom,
    };
  });

test('a picture that cannot be shown gives its whole description, on a narrow phone in the largest letters too', async ({ page }) => {
  api.broken = true;
  // As long as a description may be.
  api.alt = 'Nine people around two long tables on a wooden deck above the water, with plates of fish, a cake with candles and a dog asleep under a chair, while behind them the sun goes down over the bay. '.padEnd(199, 'and a boat').concat('.');
  await page.setViewportSize({ width: 320, height: 640 });
  for (const size of [SIZES[3], SIZES[6]]) {
    edge.cookie = `${SIZE_COOKIE}=${size}`;
    for (const path of PAGES) {
      await page.goto(`${site}${path}`);
      await pictures(page).first().scrollIntoViewIfNeeded();
      await expect(page.locator('main .shot').first()).toHaveClass(/shot--words/);
      const words = await wordsOf(page);
      expect(words, `${path} at ${size} %`).toMatchObject({ seen: true, whole: true });
      expect(words.frame, `${path} at ${size} %: its space`).toBeGreaterThanOrEqual(words.picture - 2);
      expect(words.caption, `${path} at ${size} %: the caption is under it`).toBeGreaterThanOrEqual(0);
      expect(await sideways(page), path).toBeLessThanOrEqual(0);
    }
  }
});

test('a picture that is there has no words behind it', async ({ page }) => {
  await page.goto(`${site}/about`);
  await arrived(page);
  await expect(page.locator('main .shot__words')).toHaveCount(2);
  for (const words of await page.locator('main .shot__words').all()) await expect(words).toBeHidden();
  await expect(page.locator('main .shot--words')).toHaveCount(0);
});

test('a picture further down that nobody has scrolled to does not count as failed', async ({ page }) => {
  // The page as it is, with the second picture far below the screen, where no browser fetches it yet.
  await page.route('**/about', async (route) => {
    const body = await (await route.fetch()).text();
    const at = body.lastIndexOf('<figure class="shot');
    await route.fulfill({ contentType: 'text/html', body: `${body.slice(0, at)}<div style="height: 50000px"></div>${body.slice(at)}` });
  });
  await page.goto(`${site}/about`);
  const [first, second] = [page.locator('main .shot').first(), page.locator('main .shot').last()];
  // The first one has arrived, so the script has been at both.
  await first.scrollIntoViewIfNeeded();
  await expect(first.locator('.shot__words')).toBeHidden();
  expect(edge.asked.filter((path) => path.includes(id(3)))).toEqual([]);
  await expect(second).not.toHaveClass(/shot--words/);
  const space = await second.locator('.shot__frame').evaluate((el) => el.getBoundingClientRect().height);
  // Scrolled to, it comes, in the space it had.
  await second.scrollIntoViewIfNeeded();
  await expect(second.locator('.shot__words')).toBeHidden();
  await expect(second).not.toHaveClass(/shot--words/);
  expect(await second.locator('.shot__frame').evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(space, 0);
});

test('a picture taken down is shown to nobody two minutes later, not even to who has it', async ({ page }) => {
  await page.goto(`${site}/join`);
  await arrived(page);
  const stale = await page.content();
  // As old as two minutes and a second, to the browser: it may not show its own copy any more.
  edge.age = 121;
  await page.reload();
  await arrived(page);
  api.gone.add(4);
  // A page that still names the picture, as one a reader has kept open does.
  await page.route('**/join', (route) => route.fulfill({ contentType: 'text/html', body: stale }));
  edge.asked = [];
  await page.goto(`${site}/join`);
  await pictures(page).scrollIntoViewIfNeeded();
  await expect.poll(() => edge.asked.length).toBeGreaterThan(0);
  await expect.poll(() => pictures(page).evaluate((el: HTMLImageElement) => [el.complete, el.naturalWidth])).toEqual([true, 0]);
  await page.unroute('**/join');
  await page.goto(`${site}/join?now=1`);
  await expect(pictures(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Visit us first' })).toBeVisible();
});

test('within its minute a picture is not fetched again', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', "WebKit keeps the pictures of a page in a memory of its own");
  await page.goto(`${site}/join`);
  await arrived(page);
  edge.asked = [];
  await page.goto(`${site}/about`);
  await page.goto(`${site}/join`);
  await arrived(page);
  expect(edge.asked.filter((path) => path.includes(id(4)))).toEqual([]);
});

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice']).analyze();
  return violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

for (const theme of THEMES) {
  test(`${theme}: clean for axe, and no sideways scrolling at 175 % on a narrow phone`, async ({ page }) => {
    edge.cookie = `${SIZE_COOKIE}=${SIZES[6]}; ${THEME_COOKIE}=${theme}`;
    await page.setViewportSize({ width: 320, height: 640 });
    for (const path of PAGES) {
      await page.goto(site + path);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('html')).toHaveAttribute('data-size', String(SIZES[6]));
      await arrived(page);
      expect(await axe(page), path).toEqual([]);
      expect(await sideways(page), path).toBeLessThanOrEqual(0);
    }
  });
}

test('the browser is told the width a picture really has', async ({ page }) => {
  for (const path of PAGES) {
    await page.goto(site + path);
    await arrived(page);
    const [told, is] = await pictures(page).first().evaluate((el: HTMLImageElement) => {
      const probe = document.createElement('div');
      // The first of the two widths on a wide screen, the last on a narrow one, as `sizes` reads.
      const [wide, narrow] = el.parentElement!.querySelector('source')!.sizes.split(', ') as [string, string];
      const [, when, width] = /^(\(.+\)) (.+)$/.exec(wide)!;
      probe.style.setProperty('width', matchMedia(when!).matches ? width! : narrow);
      document.body.append(probe);
      const answer = [probe.getBoundingClientRect().width, el.getBoundingClientRect().width];
      probe.remove();
      return answer as [number, number];
    });
    expect(Math.abs(told - is), `${path}: told ${told}, is ${is}`).toBeLessThan(24);
  }
});

test('an upright picture fits on the screen', async ({ page }) => {
  api.upright = true;
  await page.goto(`${site}/join`);
  await arrived(page);
  const box = await pictures(page).boundingBox();
  const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
  expect(box!.height).toBeLessThanOrEqual(36.2 * rem);
  expect(box!.height / box!.width).toBeCloseTo(4 / 3, 1);
});

test('works with no script', async ({ browser }: { browser: Browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto(`${site}/`);
  await pictures(page).scrollIntoViewIfNeeded();
  await expect.poll(() => edge.asked.length).toBeGreaterThan(0);
  await expect(page.getByRole('img', { name: ALT })).toBeVisible();
  // And where it cannot be loaded, its words are there to read.
  api.broken = true;
  await page.goto(`${site}/join`);
  await expect(page.locator('main .shot__words')).toHaveText(ALT);
  await expect(page.locator('main .shot__words')).toBeVisible();
  await context.close();
});

test('screenshots', async ({ page }, info) => {
  const dir = process.env['SHOTS'];
  test.skip(dir === undefined, 'only where a folder for them is named');
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [name, path] of [['home', '/'], ['event', EVENT], ['about', '/about'], ['join', '/join']] as const) {
      await page.goto(site + path);
      await arrived(page);
      await page.screenshot({ path: `${dir}/${name}-${info.project.name}-${scheme}.png`, fullPage: true });
    }
  }
});

test('one signed-in reader sees all 24 pictures of two tabs of twelve, as each reader has a number of places', async ({ page, context }) => {
  // The main site and its stand-in API (e2e/api.mjs), where each reader has a number of places, as from the real one.
  await page.goto('/about');
  await signIn(page, 'member');
  const other = await context.newPage();
  await other.goto('/about');
  const show = (tab: Page, from: number) =>
    tab.evaluate(async (first) => {
      const all = Array.from({ length: 12 }, (_none, i) => {
        const img = new Image();
        img.src = `/pictures/f7000000-0000-4000-8000-0000000001${String(first + i).padStart(2, '0')}/512`;
        document.querySelector('main')!.append(img);
        return img;
      });
      await Promise.all(all.map((img) => img.decode().catch(() => undefined)));
      return all.filter((img) => img.naturalWidth > 0).length;
    }, from);
  expect(await Promise.all([show(page, 0), show(other, 12)])).toEqual([12, 12]);
});
