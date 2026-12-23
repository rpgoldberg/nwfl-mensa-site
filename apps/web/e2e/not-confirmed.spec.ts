// A save whose answer is lost (e2e/new-id.mjs: a title that ends in "(answer lost)" is saved, and the answer lost): the
// page says so, links to where to look, and keeps the form; the same form sent again, after Back too, adds nothing. Changed first, it
// names what it already made and stands ready to add another. By plain form posts; axe; and a phone at 200 % text.
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { signIn } from './signin';
import { EVENT_EDITS, addDays, centralToday } from './stand-in';

test.use({ javaScriptEnabled: false });
const SAYS = 'We could not confirm that this was saved. Please look first, then try again only if it is missing.';
/** A day this project alone uses here, past what other specs read and within what Our events lists. */
const day = (project: string) => addDays(centralToday(), 84 + Object.keys(EVENT_EDITS.lunchWeeks).indexOf(project));

async function fill(page: Page, title: string, date: string) {
  await page.goto('/officer-area/events/new');
  await enter(page, title, date);
}
async function enter(page: Page, title: string, date: string) {
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Date', { exact: true }).fill(date);
  await page.getByLabel('Start time, in Central time').fill('17:45');
  await page.getByRole('radio', { name: 'Everyone' }).check();
  await page.getByRole('button', { name: 'Add the event' }).click();
}

test('an event whose answer was lost: looked for, sent again, and there once', async ({ page }, info) => {
  const title = `Kite day ${info.project.name} (answer lost)`;
  await page.goto('/');
  await signIn(page, 'officer');
  await fill(page, title, day(info.project.name));
  const alert = page.getByRole('alert');
  await expect(alert).toContainText(SAYS);
  await expect(page.getByLabel('Title')).toHaveValue(title);
  const look = alert.getByRole('link', { name: 'Look for this event (opens a new tab)' });
  const where = (await look.getAttribute('href'))!;
  const [tab] = await Promise.all([page.context().waitForEvent('page'), look.click()]);
  await expect(tab.getByLabel('Title')).toHaveValue(title);
  await tab.close();

  await page.getByRole('button', { name: 'Add the event' }).click();
  await expect(page).toHaveURL(new RegExp(`${where}\\?saved=already$`));
  await expect(page.getByRole('status')).toHaveText('This was already saved the first time you sent it. It is there once.');
  await page.goto('/officer-area/events');
  await expect(page.getByRole('link', { name: `Change ${title}` })).toHaveCount(1);
});

for (const js of [true, false]) {
  test.describe(js ? 'with scripts' : 'with no scripts', () => {
    test.use({ javaScriptEnabled: js });
    for (const lost of [true, false]) {
      test(`the browser's Back after ${lost ? 'a lost answer' : 'a save'}, and the button again: there once`, async ({ page }, info) => {
        const title = `${lost ? 'Reef talk' : 'Dune talk'} ${js ? 'scripts' : 'plain'} ${info.project.name}${lost ? ' (answer lost)' : ''}`;
        await page.goto('/');
        await signIn(page, 'officer');
        await fill(page, title, day(info.project.name));
        await (lost ? expect(page.getByRole('alert')).toContainText(SAYS) : expect(page).toHaveURL(/\?saved=1$/));
        await page.goBack();
        await expect(page).toHaveURL(/\/events\/new\?form=[0-9a-f-]{36}$/);
        // The browser gives the typed text back: that is what made a second event easy.
        await expect(page.getByLabel('Title')).toHaveValue(title);
        await page.getByRole('button', { name: 'Add the event' }).click();
        await expect(page).toHaveURL(/\?saved=already$/);
        await page.goto('/officer-area/events');
        await expect(page.getByRole('link', { name: `Change ${title}` })).toHaveCount(1);
      });
    }
  });
}

test('changed before it is sent again: names the first, keeps what was typed, and adds another when asked', async ({ page }, info) => {
  const title = `Shell walk ${info.project.name} (answer lost)`;
  await page.goto('/');
  await signIn(page, 'officer');
  await fill(page, title, day(info.project.name));
  await page.getByLabel('Title').fill(`Second walk ${info.project.name}`);
  await page.getByRole('button', { name: 'Add the event' }).click();
  await expect(page.getByRole('alert')).toContainText(`Nothing new was saved. You already used this form to add “${title}”.`);
  await expect(page.getByLabel('Title')).toHaveValue(`Second walk ${info.project.name}`);
  await page.getByRole('button', { name: 'Add the event' }).click();
  await expect(page).toHaveURL(/\/officer-area\/events\/[0-9a-f-]{36}\?saved=1$/);
});

test('an old address used for two other events, two presses each, and for one of them again: each is there once', async ({ page }, info) => {
  const [first, second, third] = [`Marsh walk ${info.project.name}`, `Pier walk ${info.project.name}`, `Dock walk ${info.project.name}`];
  await page.goto('/');
  await signIn(page, 'officer');
  await page.goto('/officer-area/events/new');
  const old = page.url();
  const add = async (title: string) => {
    await page.goto(old);
    await enter(page, title, day(info.project.name));
  };
  await add(first);
  await expect(page).toHaveURL(/\?saved=1$/);
  for (const [title, said] of [[second, 'saved=1'], [third, 'saved=1'], [second, 'saved=already']] as const) {
    await add(title);
    await expect(page.getByRole('alert')).toContainText(`You already used this form to add “${first}”. What you typed is still here.`);
    await page.getByRole('button', { name: 'Add the event' }).click();
    await expect(page).toHaveURL(new RegExp(`\\?${said}$`));
  }
  await page.goto('/officer-area/events');
  for (const title of [first, second, third]) await expect(page.getByRole('link', { name: `Change ${title}` })).toHaveCount(1);
});

test('a column with the same title every month: an old address never opens last month as if new', async ({ page }, info) => {
  const title = `From the officer ${info.project.name}`;
  await page.goto('/');
  await signIn(page, 'officer');
  await page.goto('/officer-area/news/new');
  const old = page.url();
  const make = async () => {
    await page.getByRole('radio', { name: 'Announcement', exact: true }).check();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
    await page.getByRole('button', { name: 'Create draft' }).click();
  };
  await make();
  await expect(page).toHaveURL(/\/officer-area\/news\/[0-9a-f-]{36}$/);
  const january = page.url();
  await page.getByRole('textbox', { name: 'The text', exact: true }).fill('January words');
  // The button stands above the text and below it.
  await page.getByRole('button', { name: 'Save draft' }).first().click();
  await expect(page).toHaveURL(/\?saved=1$/);

  await page.goto(old);
  await make();
  await expect(page.getByRole('alert')).toContainText(`You already used this form to add “${title}”. What you typed is still here.`);
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page).toHaveURL(/\/officer-area\/news\/[0-9a-f-]{36}$/);
  expect(page.url()).not.toBe(january);
  await expect(page.getByRole('textbox', { name: 'The text', exact: true })).toHaveValue('');
  await page.goto(january);
  await expect(page.getByRole('textbox', { name: 'The text', exact: true })).toHaveValue('January words');
});

test.describe('on a phone at 200 % text', () => {
  test.use({ javaScriptEnabled: true, viewport: { width: 360, height: 800 } });
  test('nothing scrolls sideways, and axe finds nothing', async ({ page, context }, info) => {
    await context.addInitScript(() => document.addEventListener('DOMContentLoaded', () => void (document.documentElement.style.fontSize = '200%')));
    await page.goto('/');
    await signIn(page, 'officer');
    await fill(page, `Tide pools ${info.project.name} (answer lost)`, day(info.project.name));
    await expect(page.getByRole('alert')).toContainText(SAYS);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations.map((v) => v.id)).toEqual([]);
  });
});
