// An address on the group's earlier site, typed by an officer: plain text for a reader and never a link, a button or an
// empty line; kept as typed in the form of whoever may change the event, the Admin without the officers group too; and a
// hint, by name and in words. On the stand-in API (events-model.mjs, workflow.mjs). Every event and text is made up.
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { THEMES, setPrefs } from './prefs';
import { SITE_URL } from './servers';
import { signIn } from './signin';
import { addDays, centralToday } from './stand-in';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const OLD = 'https://www.nwflorida.us/walk.html';
const HINT = /Saved, but not linked on the site/;
const address = (page: Page) => page.getByLabel('Web address (if there is one)');

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** `use` in a browser of its own, as someone signed in, or as the public. */
async function as<T>(browser: Browser, who: Parameters<typeof signIn>[1] | undefined, use: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext({ baseURL: SITE_URL, ignoreHTTPSErrors: true });
  try {
    const page = await context.newPage();
    if (who !== undefined) {
      await page.goto('/');
      await signIn(page, who);
    }
    return await use(page);
  } finally {
    await context.close();
  }
}

test("an event's address there: text for a reader, as typed for whoever may change it, and still there after the Admin's save", async ({ browser, baseURL }, info) => {
  // Days of this file's own, past what the other specs read.
  const date = addDays(centralToday(), 90 + ['chromium-desktop', 'chromium-phone', 'webkit-iphone'].indexOf(info.project.name));
  const title = `Example walk (${info.project.name})`;
  const id = await as(browser, 'officer', async (page) => {
    await page.goto('/officer-area/events');
    await page.getByRole('link', { name: 'Add a one-off event' }).click();
    await page.getByLabel('Title').fill(title);
    await page.getByLabel('Date', { exact: true }).fill(date);
    await page.getByLabel('Start time, in Central time').fill('10:00');
    await page.getByRole('radio', { name: 'Decided later' }).check();
    await address(page).fill(OLD);
    await page.getByRole('radio', { name: 'Everyone' }).check();
    await page.getByRole('button', { name: 'Add the event' }).click();
    await expect(page).toHaveURL(/\?saved=1$/);
    // The hint is in words, and read out with the field it belongs to.
    await expect(address(page)).toHaveValue(OLD);
    await expect(address(page)).toHaveAccessibleDescription(HINT);
    await expect(page.locator('.field').filter({ has: address(page) }).getByText(HINT)).toBeVisible();
    for (const theme of THEMES) {
      await setPrefs(page.context(), baseURL!, { theme });
      await page.reload();
      expect(await axe(page), theme).toEqual([]);
    }
    return new URL(page.url()).pathname.split('/').pop()!;
  });
  const facts = (page: Page) => page.locator('dl.facts');

  await as(browser, undefined, async (page) => {
    await page.goto(`/events/${id}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
    await expect(facts(page).getByText(OLD, { exact: true })).toBeVisible();
    await expect(page.locator('a[href*="//www.nwflorida.us"]')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /More about this event/ })).toHaveCount(0);
    expect(await axe(page)).toEqual([]);
  });

  await as(browser, 'lone-admin', async (page) => {
    await page.goto(`/officer-area/events/${id}`);
    await expect(address(page)).toHaveValue(OLD);
    await expect(address(page)).toHaveAccessibleDescription(HINT);
    await page.getByLabel('Details').fill('Bring water.');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page).toHaveURL(/\?saved=1$/);
    await expect(address(page)).toHaveValue(OLD);
  });
  await as(browser, 'officer', async (page) => {
    await page.goto(`/officer-area/events/${id}`);
    await expect(page.getByLabel('Details')).toHaveValue('Bring water.');
    await expect(address(page)).toHaveValue(OLD);
  });

  // The event says more now: the address is not there at all, and leaves no empty line.
  await as(browser, undefined, async (page) => {
    await page.goto(`/events/${id}`);
    await expect(page.getByRole('main')).toContainText('Bring water.');
    await expect(page.getByRole('main')).not.toContainText('nwflorida.us/walk');
    await expect(facts(page).getByText('Web address')).toHaveCount(0);
    for (const line of await facts(page).locator('dd').allTextContents()) expect(line.trim()).not.toBe('');
    await expect(page.getByRole('link', { name: /More about this event/ })).toHaveCount(0);
  });
});

test('a piece with a link there: saved, with a note by name that says which line, and nothing to fix', async ({ browser }, info) => {
  await as(browser, 'officer', async (page) => {
    await page.goto('/officer-area/news');
    await page.getByRole('link', { name: 'Write something new' }).click();
    await page.getByRole('radio', { name: 'Announcement', exact: true }).check();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(`Old address ${info.project.name} ${Date.now().toString(36)}`);
    await page.getByRole('button', { name: 'Create draft' }).click();
    const text = page.getByRole('textbox', { name: 'The text', exact: true });
    await text.fill(`A walk on Sunday.\n\nSee [the plan](${OLD}).`);
    await page.getByRole('button', { name: 'Save draft' }).first().click();
    await expect(page).toHaveURL(/\?saved=1/);
    const note = page.getByRole('region', { name: 'Good to know' });
    await expect(note.getByRole('link')).toHaveText([/^Line 3: the address ".*" is not linked on the site, readers see it as plain text/]);
    await expect(page.getByRole('region', { name: 'Fix these before you send it for approval' })).toHaveCount(0);
    await expect(text).toHaveValue(new RegExp('nwflorida\\.us/walk\\.html'));
    expect(await axe(page)).toEqual([]);
  });
});
