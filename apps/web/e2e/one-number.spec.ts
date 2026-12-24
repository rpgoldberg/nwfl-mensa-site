// One number, one member, through the browser: the approvers' queue with a sign-up whose number a member already has
// (no Approve, and who can settle it), and two people who wait on one number (approving one, with a box that says so,
// rejects the other). No script is needed; nothing is wider than the screen; axe on the page. Every person is made up.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { SITE_URL } from './servers';
import { signIn } from './signin';
import { QUEUE_IDS } from './stand-in';

const QUEUE = '/officer-area/sign-ups';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const card = (page: Page, name: string) => page.locator('.signup-card').filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'approver');
  await page.goto(QUEUE);
});

test('a number a member already has: who, and what is done first; no Approve, and a post changes nothing', async ({ page }) => {
  const drew = card(page, 'Drew Secondclaim');
  await expect(drew.getByRole('note')).toContainText('Cannot be approved yet: Another member already has this membership number: Jordan Firstclaim, jordan.first@example.org.');
  await expect(drew.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(drew.getByRole('checkbox')).toHaveCount(0);
  await expect(drew.getByRole('button', { name: 'Reject' })).toHaveCount(1);
  const refused = await page.request.post(`${SITE_URL}${QUEUE}`, { form: { decision: 'approve', request: QUEUE_IDS['Drew Secondclaim'], confirmed: 'yes', others: 'yes' }, headers: { Origin: SITE_URL }, maxRedirects: 0 });
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toContain('Nothing was changed: another member already has this membership number.');
  expect((await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
});

test('two who wait on one number: each card names the other; one is approved only with the box, and the other leaves the queue', async ({ page }) => {
  const tess = ['Tess Firsttwin', 'tess@example.org'] as const;
  const tyClaim = ['Ty Secondtwin', 'ty@example.org'] as const;
  for (const [[name, email], [otherName, otherEmail]] of [[tess, tyClaim], [tyClaim, tess]] as const) {
    await expect(card(page, name).getByRole('note')).toContainText(`Someone else is also waiting with this membership number: ${otherName} (${otherEmail}). Only one person can have it. Approving this sign-up rejects the other.`);
    await expect(card(page, name).getByRole('region', { name: `Another claim on the number of ${name}, ${email}: ${otherName}, ${otherEmail}`, exact: true })).toContainText('Waiting for approval');
  }
  const ty = card(page, 'Ty Secondtwin');
  await ty.getByRole('button', { name: 'Approve' }).click();
  const box = ty.getByRole('checkbox', { name: 'This number belongs to this person. Reject the sign-up of Tess Firsttwin (tess@example.org) too.', exact: true });
  expect(await box.evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);
  await ty.getByText('This number belongs to this person.').click();
  await ty.getByRole('button', { name: 'Approve' }).click();
  await expect(page).toHaveURL(`${SITE_URL}${QUEUE}?done=approved&request=${QUEUE_IDS['Ty Secondtwin']}`);
  for (const name of ['Ty Secondtwin', 'Tess Firsttwin']) await expect(card(page, name)).toHaveCount(0);
});
