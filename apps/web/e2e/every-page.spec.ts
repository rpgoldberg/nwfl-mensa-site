// Every page the other lists do not walk (e2e/page-checks.ts OPENED), each opened at its own address by the person it is
// for: at the largest text on two phone widths no ordinary word is broken, nothing is wider than the screen, and axe finds
// nothing. What comes must be that very page, never one it led on to. Then the same with each fold-out of the page open,
// the Account menu of everyone signed in among them. All finds of a person's pages are told at once.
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

/** What is wrong with the page while a fold-out is open: each in its turn, opened by a tap, or a click where there is no touch. */
async function foldOuts(page: Page, route: string, touch: boolean): Promise<{ names: string[]; finds: string[] }> {
  const names: string[] = [];
  const finds: string[] = [];
  for (const fold of await page.locator('details:not([open])').filter({ has: page.locator('summary:visible') }).elementHandles()) {
    const summary = (await fold.$('summary'))!;
    const name = (await summary.innerText()).trim();
    const at = `${route}, "${name}" open`;
    names.push(name);
    await (touch ? summary.tap() : summary.click());
    if (!(await fold.evaluate((el) => (el as HTMLDetailsElement).open))) finds.push(`${at}: it stays shut`);
    // What reaches past the left edge makes no page wider, and nobody can scroll there.
    const cut = await fold.evaluate((el) =>
      [...(el as Element).querySelectorAll('*')].filter((e) => e.checkVisibility() && !e.closest('.visually-hidden') && e.getBoundingClientRect().left < -0.5).map((e) => e.tagName.toLowerCase()),
    );
    if (cut.length > 0) finds.push(`${at}: cut off on the left, ${cut.slice(0, 3).join(', ')}`);
    // A fold-out that scrolls inside itself keeps what is too wide from the page: nobody would look for it there.
    const over = await fold.evaluate((el) => Math.max(0, ...[...(el as Element).querySelectorAll('div, ul, section')].map((e) => e.scrollWidth - e.clientWidth)));
    if (over > 0) finds.push(`${at}: ${over} px too wide inside`);
    // The bar keeps its size; what opens from it follows the reader's, but for a side note's smaller letters.
    const small = await fold.evaluate((el) => {
      const size = (e: Element) => parseFloat(getComputedStyle(e).fontSize);
      const own = (e: Element) => [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent?.trim());
      return [...(el as Element).querySelectorAll('*')]
        .filter((e) => own(e) && e.checkVisibility() && !e.closest('summary, .visually-hidden') && size(e) < 0.8 * size(document.documentElement))
        .map((e) => `"${e.textContent!.trim()}" at ${size(e)} px`);
    });
    if (small.length > 0) finds.push(`${at}: does not grow, ${small.join(', ')}`);
    for (const control of await fold.$$('a, button')) {
      if (!(await control.isVisible())) continue;
      const free = await control.click({ trial: true, timeout: 3_000 }).then(() => true, () => false);
      if (!free) finds.push(`${at}: "${(await control.innerText()).trim()}" cannot be pressed`);
    }
    finds.push(...(await tooNarrow(page, at)), ...(await axe(page, at)));
  }
  return { names, finds };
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
      test(as ?? 'nobody signed in', async ({ page, hasTouch }) => {
        test.setTimeout(240_000);
        await come(page, as);
        const pages = Object.entries(OPENED).filter(([, opened]) => opened.as === as);
        const made = pages.some(([route]) => addressOf(route).includes('<')) ? await newSet(page) : undefined;
        const finds: string[] = [];
        for (const [route, opened] of pages) {
          const at = addressOf(route).replace('<set>', made?.set ?? '').replace('<picture>', made?.picture ?? '');
          finds.push(...(await land(page, route, opened, at)), ...(await tooNarrow(page, route)), ...(await axe(page, route)));
          const folds = await foldOuts(page, route, hasTouch);
          finds.push(...folds.finds);
          if (as && !folds.names.includes('Account')) finds.push(`${route}: no Account menu`);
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

    test('the checks see what is wrong inside an open Account menu, and nothing of it while it is shut', async ({ page, hasTouch }) => {
      await come(page, 'member');
      await page.goto('/account');
      expect(await foldOuts(page, '/account', hasTouch)).toEqual({ names: ['Account'], finds: [] });
      await page.goto('/account');
      // By the style object: the site's own policy lets no style attribute in.
      await page.locator('[data-account-menu] ul').evaluate((menu) => {
        const add = (tag: string, text: string, css: Partial<CSSStyleDeclaration>) => {
          const el = menu.appendChild(document.createElement('li')).appendChild(document.createElement(tag));
          el.textContent = text;
          Object.assign(el.style, css);
        };
        add('p', 'Announcement', { width: '60px', overflowWrap: 'anywhere', hyphens: 'none' });
        add('div', '', { width: '900px', height: '20px' });
        add('span', 'Far left', { position: 'relative', left: '-900px' });
        add('button', 'Under glass', { pointerEvents: 'none' });
        add('b', 'Small print', { fontSize: '16px' });
        add('img', '', {});
      });
      expect([...(await tooNarrow(page, '/account')), ...(await axe(page, '/account'))]).toEqual([]);
      const { finds } = await foldOuts(page, '/account', hasTouch);
      for (const wrong of ['cut off on the left', '"Under glass" cannot be pressed', '"Announcement" on two lines', 'px too wide', 'does not grow, "Small print" at 16 px', 'axe image-alt']) {
        expect(finds, wrong).toContainEqual(expect.stringMatching(`^/account, "Account" open: .*${wrong}`));
      }
    });
  });
}
