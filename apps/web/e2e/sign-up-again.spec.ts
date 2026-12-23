// A person whose account ended signs up again with the same sign-in, through the browser: what they read, the form, and
// the waiting page; and the note on an approver's card. Then the officer tools of somebody who came back: off on their own
// page and on the Admin's, and the Admin's step to give them back, with what to look at first. On phones, a desktop and at
// 200 % text nothing is wider than the screen; axe on each page. Every person is made up.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { SITE_URL } from './servers';
import { signIn } from './signin';
import { RECORDS } from './stand-in';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
/**
 * From the page's end, as the other files look: on a phone the bar at the foot of the screen keeps its own space there,
 * and further up it covers half of whatever the page happens to stand at. That each button scrolls free of it: `settled`.
 */
async function sound(page: Page): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  expect((await new AxeBuilder({ page }).withTags(TAGS).analyze()).violations).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}

test('reads that their access has ended, signs up again, and waits for an officer', async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'ended');
  await page.goto('/account');
  await expect(page.locator('.lead')).toHaveText('Your member access has ended. You can sign up again here. An officer decides, as for a new member.');
  await sound(page);
  await page.getByLabel('First name').fill('Sasha');
  await page.getByLabel('Last name').fill('Sample');
  await page.getByLabel('Mensa membership number').fill('000077001');
  await page.getByRole('button', { name: 'Send my sign-up' }).click();
  await expect(page).toHaveURL(`${SITE_URL}/account?sent=1`);
  await expect(page.locator('main')).toContainText('Your sign-up is waiting for an officer to approve it.');
  await expect(page.locator('main')).not.toContainText('has ended');
  await expect(page.getByRole('button', { name: 'Send my sign-up' })).toHaveCount(0);
});

test("the approver's card says when the earlier account was approved and ended, and Approve stays", async ({ page }) => {
  await page.goto('/');
  await signIn(page, 'approver');
  await page.goto('/officer-area/sign-ups');
  const lou = page.locator('.signup-card').filter({ has: page.getByRole('heading', { level: 2, name: 'Lou Unlisted', exact: true }) });
  await expect(lou.getByRole('note')).toHaveText('Signed up before: This sign-in had an account here before. It was approved on September 14, 2026 and ended on October 30, 2026. The site does not keep the reason. If this person was an officer before: approving makes them a member. The officer tools stay off until the Admin gives them back.');
  await expect(lou.getByRole('button', { name: 'Approve' })).toHaveCount(1);
  await sound(page);
});

/** The browser's own text at 200 %, as a reader's setting does it (officer-verify.spec.ts). */
async function doubled(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.documentElement.dataset['size'] = '100';
    document.documentElement.style.fontSize = '200%';
  });
}
const VIEWS = [
  ['320 px', { width: 320, height: 700 }, false],
  ['412 px', { width: 412, height: 900 }, false],
  ['1280 px', { width: 1280, height: 900 }, false],
  ['200 % text', { width: 640, height: 450 }, true],
] as const;
const RECORDS_PAGE = '/officer-area/member-records';
const recordOf = (page: Page, name: string) => page.locator('.record-card').filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });
const fact = (within: Locator, label: string) => within.locator('dl > div').filter({ has: within.page().getByText(label, { exact: true }) }).locator('dd');

for (const [at, view, big] of VIEWS) {
  test.describe(`at ${at}`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize(view);
      await page.goto('/');
    });
    /** Sets this size of text; every button on the page is whole, 48 px, and can be scrolled free of the bar. */
    const settled = async (page: Page): Promise<void> => {
      if (big) await doubled(page);
      await sound(page);
      for (const button of await page.getByRole('main').getByRole('button').all()) {
        const box = (await button.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(view.width);
        expect(box.height).toBeGreaterThanOrEqual(48);
        // It can be scrolled to where nothing lies over it, the bar at the foot least of all.
        const covered = await button.evaluate((el) => {
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          return [r.top + 2, r.top + r.height / 2, r.bottom - 2].filter((y) => !el.contains(document.elementFromPoint(r.left + r.width / 2, y)));
        });
        expect(covered, (await button.textContent())!).toEqual([]);
      }
    };

    test('a member who came back reads that their officer tools are off, on the way to the officer area too, with no check to ask for', async ({ page }) => {
      await signIn(page, 'returned');
      await page.goto('/officer-area');
      await expect(page).toHaveURL(`${SITE_URL}/account`);
      await expect(page.locator('main')).toContainText('You are a member again. Your officer tools are off until the Admin turns them on.');
      await expect(page.getByRole('button', { name: 'Check my membership again' })).toHaveCount(0);
      await settled(page);
    });

    test("the approver's card of somebody who came back says what approving gives", async ({ page }) => {
      await signIn(page, 'approver');
      await page.goto('/officer-area/sign-ups');
      const lou = page.locator('.signup-card').filter({ has: page.getByRole('heading', { level: 2, name: 'Lou Unlisted', exact: true }) });
      await expect(fact(lou, 'How they came')).toHaveText('Came back: had an account until October 2026');
      await expect(lou.getByRole('note')).toContainText('approving makes them a member. The officer tools stay off until the Admin gives them back.');
      await settled(page);
    });

    test('the Admin gives the tools back in a step that says what to look at first; Cancel changes nothing', async ({ page }) => {
      await signIn(page, 'lone-admin');
      await page.goto(RECORDS_PAGE);
      const casey = recordOf(page, RECORDS.returned.name);
      await expect(fact(casey, 'Officer tools')).toHaveText('Off since this person came back');
      await expect(page.getByRole('button', { name: 'Give the officer tools back' })).toHaveCount(1);
      await settled(page);

      const give = casey.getByRole('button', { name: 'Give the officer tools back' });
      await expect(give).toHaveAccessibleDescription(RECORDS.returned.name);
      await give.click();
      await expect(page.getByRole('heading', { level: 2, name: 'Give the officer tools back?' })).toBeVisible();
      const main = page.locator('main');
      await expect(main).toContainText(`${RECORDS.returned.name} (${RECORDS.returned.email}).`);
      const warning = page.getByRole('note').filter({ hasText: 'Before you do:' });
      await expect(warning).toHaveText('Before you do: Every officer group their sign-in has in the sign-in service then counts again, at once. Look there first, and take away the groups they should not have.');
      const yes = page.getByRole('button', { name: 'Yes, give them back' });
      // The warning is read before the button.
      if (big) await doubled(page);
      expect((await warning.boundingBox())!.y).toBeLessThan((await yes.boundingBox())!.y);
      await settled(page);
      await page.getByRole('link', { name: 'Cancel' }).click();
      await expect(fact(recordOf(page, RECORDS.returned.name), 'Officer tools')).toHaveCount(1);

      await recordOf(page, RECORDS.returned.name).getByRole('button', { name: 'Give the officer tools back' }).click();
      await page.getByRole('button', { name: 'Yes, give them back' }).click();
      await expect(page).toHaveURL(`${SITE_URL}${RECORDS_PAGE}?done=tools`);
      await expect(page.getByRole('status')).toHaveText('Given back. The officer groups of their sign-in count again.');
      await expect(page.getByRole('button', { name: 'Give the officer tools back' })).toHaveCount(0);
      await settled(page);
    });

    test('erasing the old record of a member says first that the present account goes too, and lists both', async ({ page }) => {
      await signIn(page, 'lone-admin');
      await page.goto(RECORDS_PAGE);
      const old = recordOf(page, RECORDS.returnedOld.name);
      await expect(fact(old, 'Account')).toHaveText('Member now, by a later sign-up');
      await old.getByRole('button', { name: 'Erase this record' }).click();
      await expect(page.getByRole('note').filter({ hasText: 'More than this record:' })).toHaveText('More than this record: This person is a member again since December 14, 2026. Erasing removes the present account too and cannot be undone.');
      await expect(page.getByRole('list', { name: 'Their other record, approved on December 14, 2026, is erased too:' }).getByRole('listitem')).toHaveText([
        `The name and email address from their sign-in: ${RECORDS.returned.name}, ${RECORDS.returned.email}.`,
        `Their first name and last name: ${RECORDS.returned.first} ${RECORDS.returned.last}.`,
        `Their membership number: ${RECORDS.returned.number}.`,
      ]);
      await settled(page);
    });
  });
}
