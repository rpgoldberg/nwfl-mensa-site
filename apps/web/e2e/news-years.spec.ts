// /news/<year>, every issue of one year, read from the stand-in API (e2e/api.mjs OLDER): plain links that
// work without a script, by keyboard and at the largest text size on a narrow phone; extras under their issue or
// month; the periods with no known copy and the issues for members only in a member's view alone. Made-up issues.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { FIRST_YEAR, MORE_INSIDE, NOT_ALL, NO_COPY, STILL_ADDING } from '../src/data/issues';
import { PUBLIC_COPY } from '../src/lib/reader';
import { setPrefs } from './prefs';
import { signIn } from './signin';
import { OLDER } from './stand-in';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const PATH = `/news/${OLDER.year}`;
const lines = (page: Page) => page.locator('.issue-line');
const titles = (page: Page) => page.locator('.issue-line > :first-child');

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('a reader goes from News to a year, reads its list, and goes on to the next', async ({ page }) => {
    await page.goto('/news');
    const years = page.getByRole('navigation', { name: 'Every issue, by year' });
    await expect(years.getByRole('link')).toHaveCount(new Date().getFullYear() - FIRST_YEAR + 1);
    await years.getByRole('link', { name: `Issues from ${OLDER.year}`, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${PATH}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Issues from ${OLDER.year}`);
    await expect(titles(page)).toHaveText([...OLDER.public]);
    await expect(years.locator('[aria-current="page"]')).toHaveText(`Issues from ${OLDER.year}`);
    for (const [line, extra] of Object.entries(OLDER.extras)) await expect(lines(page).filter({ has: page.getByText(line, { exact: true }) }).getByRole('list').getByRole('link', { name: extra, exact: true })).toBeVisible();
    await page.getByRole('link', { name: `Older: ${OLDER.year - 1}` }).click();
    await expect(page.getByRole('main')).toContainText(`There is no issue from ${OLDER.year - 1} to read here.`);
  });
});

test('the public is told the same on every year, and nothing of an issue for members or of a missing one', async ({ page }) => {
  for (const year of [OLDER.year, OLDER.year - 3, FIRST_YEAR]) {
    await page.goto(`/news/${year}`);
    const main = page.getByRole('main');
    // The stand-in has not all issues of any of these years.
    await expect(main.getByText(STILL_ADDING, { exact: true })).toHaveCount(1);
    await expect(main).not.toContainText(NOT_ALL);
    await expect(main.locator('.copy-notice')).toHaveText(year === OLDER.year ? PUBLIC_COPY : MORE_INSIDE);
    await expect(main.locator('.copy-notice').getByRole('link', { name: 'sign in' })).toHaveAttribute('href', `/sign-in?return=${encodeURIComponent(`/news/${year}`)}`);
    await expect(main).not.toContainText('No copy known');
    await expect(main).not.toContainText(OLDER.membersOnly);
  }
});

test('a member has every issue, those for members only marked so, and the periods with no known copy in their place', async ({ page }) => {
  await page.goto(PATH);
  await signIn(page, 'member');
  await page.goto(PATH);
  await expect(titles(page)).toHaveText([...OLDER.members]);
  const line = page.locator('#issue-2010-03');
  await expect(line.getByText("Members only, please don't forward")).toHaveCount(2);
  await expect(line.getByRole('link', { name: OLDER.membersOnly, exact: true })).toHaveAttribute('href', /^\/read\/f1000000-/);
  // The year before has one issue, for members only, and two months that are periods with no known copy.
  for (const [path, missing] of [[PATH, []], [`/news/${OLDER.year - 1}`, ['February 2009', 'January 2009']]] as const) {
    await page.goto(path);
    await expect(page.locator('.issue-line.missing')).toHaveText(missing.map((month) => new RegExp(`${month}\\s*${NO_COPY}`)));
    await expect(page.getByText(STILL_ADDING, { exact: true })).toHaveCount(1);
    for (const sentence of [NOT_ALL, MORE_INSIDE, PUBLIC_COPY]) await expect(page.getByRole('main')).not.toContainText(sentence);
    expect(await axe(page), path).toEqual([]);
  }
});

test('a year that is none is "Page not found"', async ({ page }) => {
  for (const year of [String(FIRST_YEAR - 1), String(new Date().getFullYear() + 1), 'abc']) {
    expect((await page.goto(`/news/${year}`))?.status(), year).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Page not found');
  }
});

for (const scheme of ['light', 'dark'] as const) {
  test(`passes axe, ${scheme} system setting`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    for (const path of ['/news', PATH, '/news/2007', '/search?q=zebra']) {
      await page.goto(path);
      expect(await axe(page), path).toEqual([]);
    }
  });
}

test.describe('on a narrow phone', () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test('the line on issues to come is whole at 200 % text', async ({ page }) => {
    for (const path of ['/news', `/news/${FIRST_YEAR}`, '/search?q=zebra', PATH]) {
      await page.goto(path);
      const line = page.getByText(STILL_ADDING);
      const before = (await line.boundingBox())!;
      // The browser's own text size: the root's size doubled, as a reader's setting does it.
      await page.evaluate(() => void (document.documentElement.style.fontSize = '200%'));
      const box = (await line.boundingBox())!;
      expect(box.height, path).toBeGreaterThan(before.height);
      expect(box.x, path).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, path).toBeLessThanOrEqual(320);
      expect(await line.evaluate((el) => el.scrollWidth - el.clientWidth), path).toBeLessThanOrEqual(0);
    }
  });

  test('nothing is cut off or too small to tap at any text size', async ({ page, context, baseURL }) => {
    for (const size of [undefined, SIZES.at(-1)!]) {
      if (size !== undefined) await setPrefs(context, baseURL!, { size });
      // Nothing matches the last one: the line is in its answer.
      for (const path of ['/news', `/news/${FIRST_YEAR}`, '/search?q=zebra', PATH]) {
        await page.goto(path);
        const box = (await page.getByText(STILL_ADDING).boundingBox())!;
        expect(box.x, path).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, path).toBeLessThanOrEqual(320);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), path).toBeLessThanOrEqual(0);
      }
      for (const link of await page.getByRole('main').locator('.issues a, .years a, .pager a').all()) {
        const box = (await link.boundingBox())!;
        expect(box.height, (await link.textContent()) ?? '').toBeGreaterThanOrEqual(44);
        expect(box.x + box.width).toBeLessThanOrEqual(320);
      }
    }
  });
});
