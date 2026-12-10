// S2: wherever a reader is sent to sign in and a short note fits, they are told in plain, large
// words that this is not their American Mensa password (the site never asks for that one).
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PASSWORD_NOTE } from '../src/lib/auth/password-note';
import { PASSWORD_CHANGE_URL, SIGN_IN_OFF_URL } from './servers';
import { signIn } from './signin';

const NOTE = `${PASSWORD_NOTE.lead} ${PASSWORD_NOTE.rest}`;
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];

const note = (page: Page) => page.getByRole('main').getByRole('note').filter({ hasText: NOTE });

async function large(locator: Locator) {
  // The lead size (21 px), in the page's own ink: plain text, never muted.
  expect(await locator.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(21);
}

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

test('/sign-in, when signing in is not available, says which password to use', async ({ page }) => {
  const res = await page.goto(`${SIGN_IN_OFF_URL}/sign-in`);
  expect(res?.status()).toBe(503);
  await expect(note(page)).toHaveCount(1);
  await expect(note(page)).toBeVisible();
  await large(note(page));
  expect(await axe(page)).toEqual([]);
});

test('a refused sign-in says it beside the link to start again', async ({ page }) => {
  const res = await page.goto('/auth/callback?code=x&state=y');
  expect(res?.status()).toBe(400);
  await expect(note(page)).toHaveCount(1);
  await large(note(page));
  await expect(page.getByRole('link', { name: 'Start signing in again' })).toBeVisible();
  const box = await page.getByRole('link', { name: 'Start signing in again' }).boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(48);
});

test('/news says it once to a signed-out reader where sign-in works, and never where it does not', async ({ page }) => {
  await page.goto('/news');
  await expect(note(page)).toHaveCount(1);
  await large(note(page));
  expect(await axe(page)).toEqual([]);
  await page.goto(`${SIGN_IN_OFF_URL}/news`);
  await expect(page.getByText(PASSWORD_NOTE.lead)).toHaveCount(0);
});

test('/news says it to a reader whose sign-in has lapsed, beside Sign in again; never to one signed in', async ({ page }) => {
  await page.goto('/news');
  await signIn(page, 'member');
  await page.goto('/news');
  await expect(page.getByText(PASSWORD_NOTE.lead)).toHaveCount(0);
  await page.context().clearCookies();
  await page.goto('/news');
  await signIn(page, 'lapsed');
  await page.goto('/news');
  await expect(page.getByRole('link', { name: 'Sign in again' })).toBeVisible();
  await expect(note(page)).toHaveCount(1);
});

test('/account says it beside Sign in again when its sign-in has run out', async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'lapsed');
  await page.goto('/account');
  await expect(page.getByRole('link', { name: 'Sign in again' })).toBeVisible();
  await expect(note(page)).toHaveCount(1);
  await large(note(page));
  expect(await axe(page)).toEqual([]);
});

for (const path of ['/officer-area', '/officer-area/sign-ups', '/officer-area/approval-rules']) {
  test(`${path} says it beside Sign in again when an officer’s sign-in has run out`, async ({ page }) => {
    await page.goto('/');
    await signIn(page, 'lapsed-admin');
    await page.goto(path);
    await expect(page.getByRole('main').getByRole('link', { name: 'Sign in again' }).first()).toBeVisible();
    await expect(note(page)).toHaveCount(1);
    await large(note(page));
    expect(await axe(page)).toEqual([]);
  });
}

test('the officer area says nothing of it to an officer whose sign-in still works', async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'admin');
  for (const path of ['/officer-area', '/officer-area/sign-ups', '/officer-area/approval-rules']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }), path).toBeVisible();
    await expect(page.getByText(PASSWORD_NOTE.lead), path).toHaveCount(0);
  }
});

// PASSKEY-NOTE: the note's third line, where to write when a passkey or password is lost.
test('the note says where to write when a passkey or password is lost: the address is the link', async ({ page }) => {
  await page.goto('/news');
  const lost = note(page).getByRole('link', { name: PASSWORD_NOTE.address, exact: true });
  await expect(lost).toHaveCount(1);
  await expect(lost).toHaveAttribute('href', PASSWORD_NOTE.lostHref);
  await expect(note(page)).toContainText(PASSWORD_NOTE.lostText);
  await large(lost);
});

/** The name the browser itself gives the node (Chromium's accessibility tree), beside Playwright's own reckoning. */
async function chromiumName(page: Page, selector: string): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
  const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
  return String(nodes[0]?.name?.value);
}

for (const width of [320, 360, 375, 412, 1280]) {
  test(`at ${width} px the header's link reads "Sign in with a passkey", once, and keeps the header one row`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/news');
    const banner = page.getByRole('banner');
    const link = banner.getByRole('link', { name: /sign in/i });
    // One link, one name: the visible words, nothing hidden beside them, nothing said twice.
    await expect(link).toHaveCount(1);
    await expect(link).toHaveAccessibleName('Sign in with a passkey');
    await expect(link).toHaveText('Sign in with a passkey');
    await expect(link).toHaveAttribute('href', '/sign-in?return=%2Fnews');
    await expect(link.locator('[aria-label], .visually-hidden')).toHaveCount(0);
    if (browserName === 'chromium') expect(await chromiumName(page, '.account[data-account="anon"] a')).toBe('Sign in with a passkey');
    const box = (await link.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(48);
    expect(box.width).toBeGreaterThanOrEqual(48);
    const name = (await banner.locator('.wordmark__text').boundingBox())!;
    expect(box.y < name.y + name.height && box.y + box.height > name.y).toBe(true);
    expect((await page.locator('.site-header__bar').boundingBox())!.height).toBeLessThanOrEqual(72);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}

test('/account links to Change password and Add a passkey at the sign-in server, each with its line', async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'member');
  await page.goto('/account');
  const links = page.getByRole('main').getByRole('region', { name: 'Your sign-in' });
  await expect(links).toBeVisible();
  const change = links.getByRole('link', { name: 'Change password', exact: true });
  const add = links.getByRole('link', { name: 'Add a passkey', exact: true });
  await expect(change).toHaveAttribute('href', PASSWORD_CHANGE_URL);
  await expect(add).toHaveAttribute('href', 'https://login.nwflmensa.us/if/flow/nwfl-authentication/?next=%2Fif%2Fflow%2Fnwfl-passkey-add%2F');
  for (const link of [change, add]) {
    await expect(link).toHaveAccessibleDescription('Opens the Mensa sign-in page; you may be asked for your passkey or code.');
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  }
  expect(await axe(page)).toEqual([]);
});
