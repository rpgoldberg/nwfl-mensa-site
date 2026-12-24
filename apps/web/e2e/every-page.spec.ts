// Every page the other lists do not walk (e2e/page-checks.ts OPENED), each opened at its own address by the person it is
// for: at the largest text on two phone widths no ordinary word is broken, nothing is wider than the screen, and axe finds
// nothing. What comes must be that very page, never one it led on to. All finds of a person's pages are told at once.
import { type Page, expect, test } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { axe } from './axe';
import { drawing } from './drawings.mjs';
import { OPENED, type Opened, addressOf } from './page-checks';
import { setPrefs } from './prefs';
import { patternOf } from './routes';
import { SITE_URL } from './servers';
import { type Login, signIn } from './signin';
import { PHONE_WIDTHS, tooNarrow } from './words';

const LARGEST = SIZES[6];
/** Both of the device's settings, one on each width. */
const SCHEMES = { 320: 'light', 390: 'dark' } as const;
const SETS = '/officer-area/pictures';

/** Opens the page; what is wrong with where the reader stands then, in words. */
async function land(page: Page, route: string, { site, status = 200 }: Opened, at: string): Promise<string[]> {
  const res = await page.goto((site ?? '') + at);
  // A site of the test's own over plain http, where WebKit keeps no cookie of ours: the size as the cookie would set it.
  if (site) await page.locator('html').evaluate((html, size) => html.setAttribute('data-size', size), String(LARGEST));
  const { pathname } = new URL(page.url());
  const wrong: string[] = [];
  if (pathname !== at.split('?')[0]) wrong.push(`${route}: came to ${pathname}, not ${at}`);
  if (route !== '/404' && patternOf(pathname) !== route) wrong.push(`${route}: ${pathname} is another page`);
  if (res?.status() !== status) wrong.push(`${route}: answered ${res?.status()}, not ${status}`);
  const headings = await page.locator('h1:visible').count();
  if (headings !== 1) wrong.push(`${route}: ${headings} first headings`);
  const size = await page.locator('html').getAttribute('data-size');
  if (size !== String(LARGEST)) wrong.push(`${route}: shown at ${size} %`);
  return wrong;
}

/** A set with one picture, its name with an ordinary long word, as an officer would write it: their ids. */
async function newSet(page: Page): Promise<{ set: string; picture: string }> {
  await page.goto(`${SETS}/new`);
  await page.getByRole('textbox', { name: 'What are the pictures of?' }).fill(`Announcement of an entertainment ${Date.now().toString(36)}`);
  await page.getByRole('radio').first().check();
  await page.getByRole('button', { name: 'Go on to the pictures' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Add pictures');
  const at = new URL(page.url()).pathname.replace(/\/add$/, '');
  // The server takes one picture at a time, and other tests send theirs meanwhile.
  const picture = { name: 'one.png', mimeType: 'image/png', buffer: drawing(300, 200, [40, 110, 120]) };
  let status = 0;
  await expect
    .poll(async () => (status = (await page.request.post(`${at}/add`, { multipart: { picture }, headers: { Origin: SITE_URL }, maxRedirects: 0 })).status()), { timeout: 60_000 })
    .not.toBe(503);
  expect(status).toBe(303);
  await page.goto(at);
  const questions = (await page.getByRole('link', { name: /^Answer the questions/ }).getAttribute('href'))!;
  return { set: at.split('/').at(-1)!, picture: questions.split('/').at(-1)! };
}

const people = [...new Set(Object.values(OPENED).map(({ as }) => as))];

for (const width of PHONE_WIDTHS) {
  test.describe(`every page at the largest text, ${width} px wide`, () => {
    test.use({ viewport: { width, height: 740 }, colorScheme: SCHEMES[width] });

    /** The page opened as nobody in particular, or signed in; the largest text from then on. */
    async function come(page: Page, login: Login | undefined): Promise<void> {
      await page.goto('/');
      if (login) await signIn(page, login);
      await setPrefs(page.context(), SITE_URL, { size: LARGEST });
    }

    for (const as of people) {
      test(as ?? 'nobody signed in', async ({ page }) => {
        test.setTimeout(240_000);
        await come(page, as);
        const pages = Object.entries(OPENED).filter(([, opened]) => opened.as === as);
        const made = pages.some(([route]) => addressOf(route).includes('<')) ? await newSet(page) : undefined;
        const finds: string[] = [];
        for (const [route, opened] of pages) {
          const at = addressOf(route).replace('<set>', made?.set ?? '').replace('<picture>', made?.picture ?? '');
          finds.push(...(await land(page, route, opened, at)), ...(await tooNarrow(page, route)), ...(await axe(page, route)));
        }
        expect(finds).toEqual([]);
      });
    }

    // That a broken word and a page too wide are seen: words.spec.ts.
    test('the checks see a page that led on, a wrong answer, and what axe is for', async ({ page }) => {
      await come(page, undefined);
      expect(await land(page, '/help', {}, '/help')).toEqual([]);
      expect(await axe(page, '/help')).toEqual([]);
      await page.locator('main').evaluate((main) => main.prepend(document.createElement('img')));
      expect((await axe(page, '/help')).join()).toContain('/help: axe image-alt');
      expect(await land(page, '/help', {}, '/no-such-page')).toEqual(['/help: /no-such-page is another page', '/help: answered 404, not 200']);
      expect((await land(page, '/calendar', {}, '/calendar')).join()).toContain('/calendar: came to /events, not /calendar');
    });
  });
}
