// Through the browser: the approvers' queue with a sign-up the membership check has not answered. In its
// first day the card says so and has no Approve button, and a post is refused; after that Approve needs the box. An
// answer that came after an approval by hand is a card of its own; "I have seen this" takes it off the list. No
// script is needed; nothing is wider than the screen; axe on the page. Every person is made up.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { SITE_URL } from './servers';
import { signIn } from './signin';
import { LATE_CHECK, QUEUE_IDS, VET_CONFIRMS } from './stand-in';

const QUEUE = '/officer-area/sign-ups';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const card = (page: Page, name: string) => page.locator('.signup-card').filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'approver');
  await page.goto(QUEUE);
});

test('in its first day it has no Approve button, and a post changes nothing', async ({ page }) => {
  const wren = card(page, 'Wren Waiting');
  await expect(wren).toContainText('The membership check has not answered yet. It usually takes a few minutes.');
  await expect(wren.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(wren.getByRole('checkbox')).toHaveCount(0);
  await expect(wren.getByRole('button', { name: 'Reject' })).toHaveCount(1);
  const refused = await page.request.post(`${SITE_URL}${QUEUE}`, { form: { decision: 'approve', request: QUEUE_IDS['Wren Waiting'], confirmed: 'yes' }, headers: { Origin: SITE_URL }, maxRedirects: 0 });
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toContain('the membership check has not answered yet, so this sign-up cannot be approved now');
  expect((await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('after its first day it is approved only with the box ticked', async ({ page }) => {
  const zuri = card(page, 'Zuri Unanswered');
  await zuri.getByRole('button', { name: 'Approve' }).click();
  expect(await zuri.getByRole('checkbox').evaluate((box: HTMLInputElement) => box.validity.valueMissing)).toBe(true);
  await zuri.getByText(VET_CONFIRMS['Zuri Unanswered']).click();
  await zuri.getByRole('button', { name: 'Approve' }).click();
  await expect(page).toHaveURL(`${SITE_URL}${QUEUE}?done=approved&request=${QUEUE_IDS['Zuri Unanswered']}`);
  await expect(card(page, 'Zuri Unanswered')).toHaveCount(0);
});

test('a sign-up that changed after the page was opened: neither approved nor rejected by it; the page says so and shows it as it is, no box ticked', async ({ page }) => {
  for (const decision of ['Approve', 'Reject']) {
    await page.goto(QUEUE);
    const zuri = card(page, 'Zuri Unanswered');
    // The page as it was opened: what its card showed then is not what the API has now.
    await zuri.locator('input[name="shown"]').evaluateAll((fields: HTMLInputElement[]) => fields.forEach((field) => (field.value = 'a'.repeat(64))));
    await zuri.getByText(VET_CONFIRMS['Zuri Unanswered']).click();
    await zuri.getByRole('button', { name: decision }).click();
    const alert = page.getByRole('alert');
    await expect(alert).toHaveText('This sign-up has changed since you opened the page. Please look at it again. Zuri Unanswered');
    await expect(zuri.getByRole('checkbox')).not.toBeChecked();
    expect((await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await alert.getByRole('link', { name: 'Zuri Unanswered' }).click();
    await expect(zuri.getByRole('heading')).toBeInViewport();
  }
});

test('a late answer is shown with what it says, and taken off the list by a button of at least 44 px', async ({ page }) => {
  const section = page.getByRole('region', { name: 'Answers that came after an approval' });
  const late = section.locator('.late-card');
  for (const words of [LATE_CHECK.name, LATE_CHECK.email, LATE_CHECK.number, LATE_CHECK.approved, LATE_CHECK.check, 'Ask this person about their membership.']) await expect(late).toContainText(words);
  const seen = late.getByRole('button', { name: 'I have seen this' });
  expect((await seen.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await seen.click();
  await expect(page).toHaveURL(`${SITE_URL}${QUEUE}`);
  await expect(section).toHaveCount(0);
});
