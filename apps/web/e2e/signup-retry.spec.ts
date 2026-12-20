// SIGNUP-RETRY and NAME-LOCK on /account, through the browser: a sign-up the check did not confirm gets the form
// again with its tries counted, three in all, then whom to contact; a check that could not be completed asks for
// nothing; and a member's confirmed names are text, with no Save. With no script too, and on the approvers' queue.
// The stand-in API (e2e/api.mjs) keeps each sign-in's tries apart. Every name and number is made up.
// With E2E_SHOTS set, each state is also pictured: phone (375 px) and desktop, light and dark.
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { SITE_URL } from './servers';
import { signIn } from './signin';
import { UNCONFIRMED_NUMBER } from './stand-in';

const ACCOUNT = '/account';
const CHECKING_NUMBER = '000012345';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const shots = process.env['E2E_SHOTS'];

const left = (page: Page) => page.locator('[data-tries-left]');
const lead = (page: Page) => page.locator('.lead');
const send = (page: Page) => page.getByRole('button', { name: 'Send my details again' });
const post = (page: Page, form: Record<string, string>) => page.request.post(`${SITE_URL}${ACCOUNT}`, { form, headers: { Origin: SITE_URL }, maxRedirects: 0 });
const retryOf = (page: Page) => page.locator('input[name="retryOf"]').inputValue();

async function open(page: Page, login: Parameters<typeof signIn>[1]): Promise<void> {
  await page.goto('/about');
  await signIn(page, login);
  await page.goto(ACCOUNT);
}

async function fill(page: Page, number: string): Promise<void> {
  await page.getByLabel('First name').fill('Sunny');
  await page.getByLabel('Last name').fill('Madeup');
  await page.getByLabel('Mensa membership number').fill(number);
}

/** Every state: axe clean and nothing wider than the screen, at this width and at 375 px, light and dark, with controls of 44 px. */
async function sound(page: Page, name: string): Promise<void> {
  const size = page.viewportSize()!;
  for (const width of size.width > 800 ? [size.width] : [size.width, 375]) {
    await page.setViewportSize({ width, height: size.height });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      // As signup.spec.ts: at the end of the page, where the phone's fixed bar covers no link.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), `${name} ${colorScheme}`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      if (shots && (width === 375 || width > 800)) await page.screenshot({ path: path.join(shots, `${name}-${width === 375 ? 'phone' : 'desktop'}-${colorScheme}.png`), fullPage: true });
    }
    for (const control of await page.locator('main form').locator('button, input:not([type="hidden"])').all()) expect((await control.boundingBox())!.height, name).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize(size);
}

test('not confirmed: plain words, two tries left, then one, then none and whom to contact', async ({ page }) => {
  await open(page, 'unconfirmed');
  await expect(lead(page)).toHaveText('We could not confirm the details you sent.');
  await expect(left(page)).toContainText('You have 2 tries left.');
  await expect(page.locator('main')).not.toContainText(/claimed|waiting for an officer/i);
  // The number is asked for again, and nothing says it cannot be changed.
  await expect(page.locator('main')).not.toContainText('can’t be changed');
  await expect(page.getByLabel('First name')).toHaveValue('Sunny');
  await expect(page.locator('main').getByRole('link', { name: 'Membership Officer' })).toHaveAttribute('href', '/officers');
  await sound(page, 'not-confirmed-2-left');

  await fill(page, UNCONFIRMED_NUMBER);
  await send(page).click();
  await expect(page).toHaveURL(`${SITE_URL}${ACCOUNT}?sent=1`);
  await expect(left(page)).toContainText('You have 1 try left.');
  // Answered already: not thanked for a sign-up that was not confirmed.
  await expect(page.getByRole('status')).toHaveCount(0);
  expect(await page.content()).not.toContain(UNCONFIRMED_NUMBER);
  await sound(page, 'not-confirmed-1-left');

  const last = await retryOf(page);
  await fill(page, UNCONFIRMED_NUMBER);
  await send(page).click();
  await expect(lead(page)).toHaveText('We could not confirm the details you sent, and you have no tries left.');
  await expect(page.locator('main form')).toHaveCount(0);
  await expect(page.getByText("Please contact the club's Membership Officer, who can help.")).toBeVisible();
  await sound(page, 'locked');

  const fourth = await post(page, { form: 'retry', retryOf: last, firstName: 'Sunny', lastName: 'Madeup', membershipNumber: CHECKING_NUMBER });
  expect(fourth.status()).toBe(409);
  expect(await fourth.text()).toContain('This form was not sent, and no try was used.');
});

test('a corrected sign-up is sent, and then waits like any other', async ({ page }) => {
  await open(page, 'unconfirmed');
  await fill(page, CHECKING_NUMBER);
  await send(page).click();
  await expect(page.getByRole('status')).toHaveText('Thank you. Your sign-up has been sent.');
  await expect(lead(page)).toHaveText('Your sign-up is waiting for an officer to approve it.');
  await expect(page.locator('main form')).toHaveCount(0);
});

test('a problem is said at the top and by its field, keeps the names, gives no number back and uses no try', async ({ page }) => {
  await open(page, 'unconfirmed');
  await fill(page, `${CHECKING_NUMBER}x`);
  await send(page).click();
  await expect(page.locator('[data-error-summary]')).toBeFocused();
  await expect(page.getByText('Problem: Enter your membership number using digits only, up to 12 of them.')).toBeVisible();
  await expect(page.getByLabel('Last name')).toHaveValue('Madeup');
  await expect(page.getByLabel('Mensa membership number')).toHaveValue('');
  await expect(left(page)).toContainText('You have 2 tries left.');
  expect(await page.content()).not.toContain(CHECKING_NUMBER);
  await sound(page, 'problem');
});

test('the same form sent twice uses one try; the second is told so, aloud, and can go on', async ({ page }) => {
  await open(page, 'unconfirmed');
  const form = { form: 'retry', retryOf: await retryOf(page), firstName: 'Sunny', lastName: 'Madeup', membershipNumber: UNCONFIRMED_NUMBER };
  expect((await post(page, form)).status()).toBe(303);
  await fill(page, UNCONFIRMED_NUMBER);
  await send(page).click();
  await expect(page.getByRole('alert')).toHaveText('This form was not sent, and no try was used. Your sign-up has changed since you opened the page: you may have sent it already.');
  await expect(left(page)).toContainText('You have 1 try left.');
  await expect(page.getByLabel('Last name')).toHaveValue('Madeup');
  await sound(page, 'sent-twice');
});

test('a form naming no sign-up of this page\'s is never sent on, nor made a first sign-up', async ({ page }) => {
  await open(page, 'newcomer');
  for (const id of ['', 'x', '00000000-0000-4000-8000-000000000000']) {
    const res = await post(page, { form: 'retry', retryOf: id, firstName: 'Sky', lastName: 'Madeup', membershipNumber: CHECKING_NUMBER });
    expect(res.status(), id).toBe(409);
  }
  await page.goto(ACCOUNT);
  await expect(page.getByRole('button', { name: 'Send my sign-up' })).toBeVisible();
});

test('a check that could not be completed: nothing to do, and no form', async ({ page }) => {
  await open(page, 'check-failed');
  await expect(lead(page)).toHaveText('We could not finish checking your details. There is nothing you need to do: an officer will look at your sign-up.');
  await expect(page.locator('main form')).toHaveCount(0);
  await sound(page, 'error');
});

test('SR-9: an API from before the retry says only that the sign-up waits, and refuses a retry in plain words', async ({ page }) => {
  await open(page, 'enrolee-pending');
  await expect(lead(page)).toHaveText('Your sign-up is waiting for an officer to approve it.');
  const res = await post(page, { form: 'retry', retryOf: '00000000-0000-4000-8000-000000000000', firstName: 'Robin', lastName: 'Madeup', membershipNumber: CHECKING_NUMBER });
  expect(res.status()).toBe(409);
  expect(await res.text()).toContain('This form was not sent, and no try was used.');
});

test('NAME-LOCK: confirmed names are text with no Save, with whom to ask, and a posted change is refused', async ({ page }) => {
  await open(page, 'name-confirmed');
  await expect(page.locator('[data-first-name]')).toHaveText('Marley');
  await expect(page.locator('[data-last-name]')).toHaveText('Madeup');
  await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
  await expect(page.locator('main input:not([type="hidden"])')).toHaveCount(0);
  await expect(page.locator('[data-name-lock]')).toHaveText("The membership check confirmed your name, so you cannot change it here. If your name has changed, please ask the club's Membership Officer.");
  await sound(page, 'confirmed-names');
  for (const lastName of ['Other', '']) {
    const res = await post(page, { form: 'profile', firstName: 'Other', lastName });
    expect(res.status()).toBe(400);
    const html = await res.text();
    if (lastName !== '') expect(html).toContain('Your name was not changed. The membership check has confirmed it.');
    expect(html).not.toContain('data-error-summary');
  }
  await page.goto(ACCOUNT);
  await expect(page.locator('[data-first-name]')).toHaveText('Marley');
});

test('NAME-LOCK: names being checked are text too, and an officer with confirmed names asks for a fresh check without retyping them', async ({ page, browser }) => {
  await open(page, 'name-checking');
  await expect(page.locator('[data-name-lock]')).toContainText('Your name is being checked, so you cannot change it just now.');
  await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: SITE_URL });
  const officer = await context.newPage();
  await open(officer, 'officer-confirmed');
  await expect(officer.locator('main input:not([type="hidden"])')).toHaveCount(0);
  await officer.getByRole('button', { name: 'Check my membership again' }).click();
  await expect(officer.getByRole('status')).toHaveText('Thank you. A new membership check has been asked for.');
  await context.close();
});

test('a member whose names the check did not confirm keeps the form', async ({ page }) => {
  await open(page, 'member');
  await expect(page.getByRole('button', { name: 'Save' })).toBeVisible();
  await expect(page.locator('[data-name-lock]')).toHaveCount(0);
});

test('SR-6: the queue says which try a sign-up is', async ({ page }) => {
  await page.goto('/about');
  await signIn(page, 'approver');
  await page.goto('/officer-area/sign-ups');
  const card = page.locator('.signup-card').filter({ has: page.getByRole('heading', { level: 2, name: 'Kendall Sample' }) });
  await expect(card.locator('dl.facts div').filter({ has: page.getByText('Try', { exact: true }) }).locator('dd')).toHaveText('2 of 3');
});

test.describe('with no script', () => {
  test.use({ javaScriptEnabled: false });
  test('the details are sent again, and the next answer read, just the same', async ({ page }) => {
    await open(page, 'unconfirmed');
    await fill(page, UNCONFIRMED_NUMBER);
    await send(page).click();
    await expect(left(page)).toContainText('You have 1 try left.');
  });
});
