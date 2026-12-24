// The officers' pages for event pictures, in a browser, against the stand-in API: from an empty set to one that another officer
// approved, with the site's script and without any; the upload, with a limit of its own, while the site's usual limits stay; the pages at the
// largest text on a small screen, in every theme. Every picture is a drawing, every person and word made up.
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type Page, expect, test } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { SIZES } from '../server/prefs.mjs';
import { drawing } from './drawings.mjs';
import { THEMES, setPrefs } from './prefs';
import { SITE_URL } from './servers';
import { atProvider, signIn } from './signin';

const LIST = '/officer-area/pictures';
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
/** A drawing as a file, as large as a phone's; the site's usual limits stay for every other form. No two are alike. */
const photo = (name: string, bytes = 3 * 1024 * 1024) => ({ name, mimeType: 'image/png', buffer: Buffer.concat([drawing(300, 200, [40, 110, 120]), randomBytes(bytes)]) });
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** From the end of the page, as a11y.spec.ts runs it: mid-page the phone's sticky bottom bar lies over controls, which axe counts as small targets. */
async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}
/** The server takes one picture at a time, and other tests send theirs meanwhile: a page waits its turn, and so do these. */
const TURN = 60_000;
/** One picture sent as the form sends it, with no browser; its answer once it was taken. */
async function post(page: Page, to: string, file: ReturnType<typeof photo>): Promise<number> {
  let status = 0;
  await expect
    .poll(async () => (status = (await page.request.post(to, { multipart: { picture: file }, headers: { Origin: SITE_URL }, maxRedirects: 0 })).status()), { timeout: TURN })
    .not.toBe(503);
  return status;
}
/**
 * The ordinary words of the page that are spread over two lines: letters alone, at most 16 of them, which fit on a narrow
 * phone at the largest text. A web address or a longer word may be broken there, and is then no page too wide.
 */
const brokenWords = (page: Page) =>
  page.locator('main').evaluate((main) => {
    const broken: string[] = [];
    const texts = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (!node.parentElement?.checkVisibility() || node.parentElement.closest('.visually-hidden, script, option')) continue;
      for (const { 0: word, index } of (node.textContent ?? '').matchAll(/(?<![^\s“(])\p{L}{2,16}(?![^\s”).,:;?!])/gu)) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + word.length);
        if (new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1) broken.push(word);
      }
    }
    return broken;
  });
const heading = (page: Page) => page.getByRole('heading', { level: 1 });

/** A new set; on its page for adding pictures after. */
async function newSet(page: Page): Promise<{ title: string; at: string }> {
  const title = `Lunch ${test.info().project.name} ${test.info().workerIndex}-${Date.now().toString(36)}`;
  await page.goto('/officer-area');
  await page.getByRole('link', { name: 'Event pictures' }).click();
  await page.getByRole('link', { name: 'Start a new set' }).click();
  await page.getByRole('textbox', { name: 'What are the pictures of?' }).fill(title);
  await page.getByRole('button', { name: 'Go on to the pictures' }).click();
  await expect(heading(page)).toHaveText('Add pictures');
  return { title, at: new URL(page.url()).pathname.replace(/\/add$/, '') };
}

/** Every question of the page answered as an ordinary picture has it. */
async function answer(page: Page, caption: string): Promise<void> {
  const pick = (group: string, choice: string) => page.getByRole('group', { name: group }).getByRole('radio', { name: choice }).check();
  await page.getByRole('textbox', { name: 'What does it show?' }).fill('A long table with three plates in front of a window');
  await page.getByRole('textbox', { name: 'The line under the picture' }).fill(caption);
  await page.getByRole('combobox', { name: 'Month' }).selectOption('October');
  await page.getByRole('combobox', { name: 'Year' }).selectOption({ index: 1 });
  await pick('Do we have the right to show it?', 'Yes, I took it myself');
  await pick('Can anybody in it be recognized?', 'No, nobody');
  await pick('Does your text above name anybody?', 'No');
  await pick('Can a child in it be recognized?', 'No');
  await pick('Was it taken at somebody’s home?', 'No');
  await pick('Can one read something private?', 'No');
  await pick('Who may see it?', 'Everyone, visitors too');
}

test('an officer adds pictures, answers for each, sees them as visitors will and sends them; another officer approves', async ({ page, browser }) => {
  test.setTimeout(240_000);
  await page.goto('/');
  await signIn(page, 'pictures-officer');
  const { title, at } = await newSet(page);
  await expect(page.getByText('Keep your own copy. We do not keep the original.')).toBeVisible();
  const [first, second] = [photo('table.png'), photo('window.png')];
  await page.getByLabel('Choose your pictures').setInputFiles([first, second]);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: '2 of 2 added.' })).toBeVisible({ timeout: 2 * TURN });
  for (const { name } of [first, second]) await expect(page.getByRole('listitem').filter({ hasText: name })).toContainText('Added');
  // The same file again: said, and there once.
  await page.getByLabel('Choose your pictures').setInputFiles([first]);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: first.name })).toContainText('there', { timeout: TURN });

  await page.goto(at);
  await expect(heading(page)).toHaveText(title);
  const pictures = page.locator('.set-pictures > li');
  await expect(pictures).toHaveCount(2);
  for (const img of await page.locator('.set-pictures img').all()) {
    await img.scrollIntoViewIfNeeded();
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  }
  // What it lacks is a link to its question.
  await pictures.first().getByRole('link', { name: 'Say whether a child in it can be recognized.' }).click();
  await expect(heading(page)).toHaveText('About picture 1 of 2');
  await expect(page.getByRole('group', { name: 'Can a child in it be recognized?' })).toBeInViewport();
  await answer(page, 'Lunch in October');
  await page.getByRole('checkbox', { name: 'Home' }).check();
  await page.getByRole('group', { name: 'Which part must stay in view?' }).getByRole('radio', { name: 'Bottom left' }).check();
  await page.getByRole('button', { name: 'Save and go to the next picture' }).click();
  await expect(heading(page)).toHaveText('About picture 2 of 2');
  await answer(page, 'The window');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Your answers are saved.' })).toBeVisible();
  await expect(page.getByText('Nothing is missing.')).toHaveCount(2);
  await pictures.first().getByRole('button', { name: /^Move down/ }).click();
  await expect(page.locator('.set-pictures > li').first()).toContainText('The window');

  await page.getByRole('link', { name: 'See it as visitors will, and send it' }).click();
  await expect(page.getByText('This is how visitors will see it.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'On Home' })).toBeVisible();
  await expect(page.locator('.shot--crop.crop-bottom-left')).toHaveCount(2);
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Sent for approval.' })).toBeVisible();

  const other = await (browser as Browser).newContext({ ignoreHTTPSErrors: true, baseURL: SITE_URL });
  const approver = await other.newPage();
  await approver.goto('/');
  await signIn(approver, 'pictures-approver');
  await approver.goto(`/officer-area/approvals/${at.split('/').at(-1)}`);
  await expect(approver.locator('.seen img')).toHaveCount(2);
  await expect(approver.getByText('Nobody can be recognized.')).toHaveCount(2);
  await expect(approver.getByText('It shows on Home.')).toBeVisible();
  await approver.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(approver.getByText(/Approved/).first()).toBeVisible();
  await other.close();
});

test('what one officer typed stays when another changed the set meanwhile', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto('/');
  await signIn(page, 'pictures-officer');
  await newSet(page);
  await page.getByLabel('Choose your pictures').setInputFiles([photo('one.png')]);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'one.png' })).toContainText('Added', { timeout: TURN });
  // The way on is a button, to the first picture with an open question.
  await page.getByRole('link', { name: 'Next: answer the questions' }).click();
  await expect(heading(page)).toHaveText('About picture 1 of 1');
  await expect(page.getByText('Still open when you last saved: 4.')).toBeVisible();
  const second = await page.context().newPage();
  await second.goto(page.url());
  await second.getByRole('textbox', { name: 'The line under the picture' }).fill('Saved first');
  await second.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(second.getByText('Your answers are saved.')).toBeVisible();
  await page.getByRole('textbox', { name: 'The line under the picture' }).fill('Typed meanwhile');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('someone else changed this set since you opened it. Your answers are still here.');
  await expect(page.getByRole('textbox', { name: 'The line under the picture' })).toHaveValue('Typed meanwhile');
});

test('when the sign-in has ended, no picture goes out, the page says how to go on, and the chosen ones stay', async ({ page, context }) => {
  test.setTimeout(150_000);
  await page.goto('/');
  await signIn(page, 'pictures-officer');
  const { at } = await newSet(page);
  const sent: string[] = [];
  page.on('request', (request) => void (request.method() === 'POST' && sent.push(request.url())));
  await context.clearCookies();
  await page.getByLabel('Choose your pictures').setInputFiles([photo('one.png'), photo('two.png')]);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const told = page.getByRole('alert').filter({ hasText: 'Your sign-in has run out.' });
  await expect(told).toBeVisible();
  await expect(told.getByRole('link', { name: 'Sign in again (opens a new tab)' })).toBeVisible();
  await expect(page.getByText('could not confirm')).toHaveCount(0);
  expect(sent).toEqual([]);
  expect(await axe(page)).toEqual([]);
  // In another tab, as the page says; then back here.
  const other = await context.newPage();
  await other.goto('/');
  await signIn(other, 'pictures-officer');
  await page.getByRole('button', { name: 'Send the other 2 again' }).click();
  await expect(page.getByRole('status').filter({ hasText: '2 of 2 added.' })).toBeVisible({ timeout: 2 * TURN });
  await expect(told).toBeHidden();
  await page.goto(at);
  await expect(page.locator('.set-pictures > li')).toHaveCount(2);
  // A button pressed after the session ended: through the sign-in and back, where the page says that nothing came of it.
  const first = await page.locator('.set-pictures > li').first().getAttribute('id');
  await context.clearCookies();
  await page.getByRole('button', { name: /^Move down/ }).click();
  await atProvider(page, 'pictures-officer');
  await expect(page).toHaveURL(`${SITE_URL}${at}?done=not`);
  await expect(page.getByRole('status').filter({ hasText: 'so nothing was changed. If you still want it, press the button again.' })).toBeVisible();
  await expect(page.locator('.set-pictures > li').first()).toHaveAttribute('id', first!);
  await page.goto(`${LIST}/new`);
  await page.getByRole('textbox', { name: 'What are the pictures of?' }).fill('Made after the end');
  await context.clearCookies();
  await page.getByRole('button', { name: 'Go on to the pictures' }).click();
  await atProvider(page, 'pictures-officer');
  await expect(page.getByRole('status').filter({ hasText: 'so no set was made.' })).toBeVisible();
  await page.goto(LIST);
  await expect(page.getByText('Made after the end')).toHaveCount(0);
});

test('one picture is taken down for good, with a reason, and its set says when, by whom and why', async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto('/');
  await signIn(page, 'pictures-officer');
  const { at } = await newSet(page);
  for (const name of ['one.png', 'two.png']) expect(await post(page, `${at}/add`, photo(name, 90_000))).toBe(303);
  await page.goto(at);
  await page.getByRole('link', { name: 'Take picture 1 down' }).click();
  await expect(heading(page)).toHaveText('Take this picture down?');
  await expect(page.getByText('This cannot be undone. To put it back, upload it again.')).toBeVisible();
  await expect.poll(() => page.getByRole('img', { name: 'The one you are about to take down' }).evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Take it down for good' }).click();
  await expect(page.getByRole('alert')).toContainText('Say why it is taken down.');
  expect(await axe(page)).toEqual([]);
  await page.getByRole('radio', { name: 'It is the wrong picture' }).check();
  await page.getByRole('button', { name: 'Take it down for good' }).click();
  await expect(heading(page)).toHaveText('Taken down');
  await page.getByRole('link', { name: 'Back to the set' }).click();
  await expect(page.locator('.set-pictures > li').first()).toContainText(/taken down on [A-Z][a-z]+ \d{1,2}, \d{4} by the President\. The reason: it is the wrong picture\. Nobody sees it any more\./);
  await expect(page.locator('.set-pictures img')).toHaveCount(1);
});

test.describe('with no script', () => {
  test.use({ javaScriptEnabled: false });
  test('one picture at a time is sent, moved to and taken out again', async ({ page }) => {
    test.setTimeout(150_000);
    await page.goto('/');
    await signIn(page, 'pictures-officer');
    const { at } = await newSet(page);
    for (const name of ['one.png', 'two.png']) {
      // While another picture is under way the page says so, and the officer presses again.
      await expect(async () => {
        await page.getByLabel('Choose a picture').setInputFiles(photo(name));
        await page.getByRole('button', { name: 'Send', exact: true }).click();
        await expect(page.getByRole('status').filter({ hasText: 'Added. You can add another one' })).toBeVisible();
      }).toPass({ timeout: TURN });
    }
    await page.goto(at);
    await expect(page.locator('.set-pictures > li')).toHaveCount(2);
    await page.getByRole('link', { name: 'Take picture 2 out of this set' }).click();
    await expect(page.getByText('It leaves only this draft.')).toBeVisible();
    await page.getByRole('button', { name: 'Yes, take it out of this draft' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Taken out of this set.' })).toBeVisible();
    await expect(page.locator('.set-pictures > li')).toHaveCount(1);
  });
});

test('no other address takes a request as large as a picture, and the upload takes one from its officers alone', async ({ page, context }) => {
  test.setTimeout(150_000);
  const large = { headers: { Origin: SITE_URL, 'Content-Type': 'application/x-www-form-urlencoded' }, data: `title=${'x'.repeat(65 * 1024)}`, maxRedirects: 0 };
  const file = { multipart: { picture: photo('large.png', 200 * 1024) }, headers: { Origin: SITE_URL }, maxRedirects: 0 };
  const upload = `${LIST}/c0e20000-0000-4000-8000-000000000003/add`;
  // Signed out: to sign in, or refused; never taken.
  expect([303, 401, 413]).toContain((await context.request.post(upload, file)).status());
  await page.goto('/');
  await signIn(page, 'pictures-officer');
  const { at } = await newSet(page);
  const [set, area] = [at, '/officer-area'];
  for (const path of [set, `${set}/preview`, `${LIST}/new?form=0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20`, `${area}/news/new?form=0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20`, `${area}/approvals/${set.split('/').at(-1)}`]) {
    expect((await page.request.post(path, large)).status(), path).toBe(413);
  }
  expect(await post(page, `${set}/add`, photo('large.png', 200 * 1024))).toBe(303);
  // A set of another office: not theirs to add to.
  expect((await page.request.post(upload, file)).status()).toBe(404);
});

test.describe('while picture sets are closed', () => {
  for (const login of ['officer', 'treasurer', 'admin', 'webmaster', 'lone-admin', 'lone-webmaster'] as const) {
    test(`${login}: no link, one line that they come soon, and no set can be started`, async ({ page }) => {
      await page.goto('/');
      await signIn(page, login);
      await page.goto('/officer-area');
      await expect(page.locator('main .link-list a').first()).toBeVisible();
      await expect(page.getByRole('link', { name: 'Event pictures' })).toHaveCount(0);
      await page.goto(LIST);
      await expect(page.getByText('Event pictures come soon. No set can be started yet.')).toBeVisible();
      await expect(page.getByRole('link', { name: 'Start a new set' })).toHaveCount(0);
      expect(await axe(page)).toEqual([]);
      await page.goto(`${LIST}/new`);
      await expect(page.getByRole('textbox')).toHaveCount(0);
      // From an older page or a second tab: refused, for whoever holds an office and for whoever does not.
      const send = async (form: Record<string, string>) => (await page.request.post(`${LIST}/new?form=0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20`, { headers: { Origin: SITE_URL }, form, maxRedirects: 0 })).status();
      expect([403, 409]).toContain(await send({ title: 'Made meanwhile' }));
      // With an office too (the President's), as the Admin chooses one: a whole form, which only the closed state refuses.
      const whole = await send({ title: 'Made meanwhile', office: '11111111-1111-4111-8111-111111111111' });
      if (login === 'admin' || login === 'lone-admin') expect(whole).toBe(409);
      else expect([403, 409]).toContain(whole);
      await page.goto('/officer-area/news');
      await expect(page.getByText('Made meanwhile')).toHaveCount(0);
    });
  }
});

test.describe('for every reader', () => {
  /** One set with a picture, and every page of it. */
  async function pages(page: Page): Promise<string[]> {
    await page.goto('/');
    await signIn(page, 'pictures-admin');
    await page.goto(LIST);
    await page.getByRole('link', { name: 'Start a new set' }).click();
    await page.getByRole('textbox', { name: 'What are the pictures of?' }).fill('A picnic at Lakewoodbeachfrontparkpavilionandboathouselandingnorth with a very long title for a small screen');
    await page.getByRole('radio').first().check();
    await page.getByRole('button', { name: 'Go on to the pictures' }).click();
    await expect(heading(page)).toHaveText('Add pictures');
    const at = new URL(page.url()).pathname.replace(/\/add$/, '');
    expect(await post(page, `${at}/add`, photo('one.png', 90_000))).toBe(303);
    await page.goto(at);
    const questions = await page.getByRole('link', { name: /^Answer the questions/ }).getAttribute('href');
    return [LIST, `${LIST}/new`, `${LIST}/rule`, `${at}/add`, at, `${at}?out=${questions!.split('/').at(-1)}`, questions!, `${LIST}/take-down/${questions!.split('/').at(-1)}?set=${at.split('/').at(-1)}`, `${at}/preview`];
  }
  for (const theme of THEMES) {
    test(`axe finds nothing in the ${theme} theme`, async ({ page, context, baseURL }) => {
      test.setTimeout(240_000);
      await setPrefs(context, baseURL!, { theme });
      for (const path of await pages(page)) {
        await page.goto(path);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        expect.soft(await axe(page), path).toEqual([]);
      }
    });
  }
  test('at the largest text on a 320 px screen nothing scrolls sideways, and every button is large enough', async ({ page, context, baseURL, browser }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 320, height: 640 });
    await setPrefs(context, baseURL!, { size: SIZES[6] });
    for (const path of await pages(page)) {
      await page.goto(path);
      // The file field holds a button of the site's own size, not the browser's small one.
      for (const field of await page.locator('input[type="file"]').all()) expect.soft((await field.boundingBox())!.height, path).toBeGreaterThanOrEqual(60);
      // Every page, not the first alone; and what is too wide by its name.
      const wide = await page.locator('main *:visible').evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((el) => `${el.tagName}.${el.className}`));
      expect.soft(wide, path).toEqual([]);
      expect.soft(await sideways(page), path).toBeLessThanOrEqual(0);
      expect.soft(await brokenWords(page), path).toEqual([]);
      const short = await page.locator('main button:visible, main .button:visible, main .choice:visible, main .crops__one:visible').evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().height < 48).map((el) => el.textContent?.trim()));
      expect.soft(short, path).toEqual([]);
    }
    // Sent back with a note that holds a long address: every question answered, sent, and sent back by the other officer.
    const at = new URL(page.url()).pathname.replace(/\/preview$/, '');
    const base = async (path: string) => {
      await page.goto(path);
      return page.locator('input[name="base"]').first().inputValue();
    };
    const form = (fields: Record<string, string>) => ({ headers: { Origin: SITE_URL }, form: fields, maxRedirects: 0 });
    await page.goto(at);
    const questions = (await page.getByRole('link', { name: /^Answer the questions/ }).getAttribute('href'))!;
    const said = { alt: 'A long table with three plates', caption: 'Lunch', month: '10', year: '2026', rights: 'own', people: 'nobody', names: 'none', child: 'no', home: 'no', details: 'no', shown: 'everyone' };
    expect((await page.request.post(questions, form({ ...said, base: await base(questions) }))).status()).toBe(303);
    expect((await page.request.post(`${at}/preview`, form({ base: await base(`${at}/preview`) }))).status()).toBe(303);
    const other = await (browser as Browser).newContext({ ignoreHTTPSErrors: true, baseURL: SITE_URL });
    const approver = await other.newPage();
    await approver.goto('/');
    await signIn(approver, 'pictures-approver');
    const note = `Please see https://club.example/${'how-to-crop-a-picture-for-the-home-page-'.repeat(3)}`;
    expect((await approver.request.post(`/officer-area/approvals/${at.split('/').at(-1)}`, form({ step: 'send-back', note }))).status()).toBe(303);
    await other.close();
    await page.goto(at);
    await expect(page.getByText('Sent back with a note:')).toBeVisible();
    expect(await sideways(page), 'the note of a set sent back').toBeLessThanOrEqual(0);
    expect.soft(await brokenWords(page), 'the note of a set sent back').toEqual([]);
    // The sign-in run out as a picture is sent: a notice of its own on the page.
    await page.goto(`${at}/add`);
    await context.clearCookies({ name: /session/ });
    await page.getByLabel('Choose your pictures').setInputFiles([photo('late.png', 90_000)]);
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Your sign-in has run out.' })).toBeVisible();
    // Both at once, so that a cure for the one does not undo the other.
    expect.soft(await sideways(page), 'the sign-in run out').toBeLessThanOrEqual(0);
    expect.soft(await brokenWords(page), 'the sign-in run out').toEqual([]);
    // And that the check sees a broken word where there is one.
    await page.getByRole('heading', { level: 1 }).evaluate((h1) => ((h1.style.width = '2ch'), (h1.style.overflowWrap = 'anywhere')));
    expect(await brokenWords(page)).toContain('pictures');
  });
});
