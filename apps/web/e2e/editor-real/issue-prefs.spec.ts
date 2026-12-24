// COMPOSE C2 on the REAL stack (playwright.editor-real.config.ts): the layout choices the Editor keeps for later
// issues, and a new issue. Synthetic data only; every page is used with script switched off. In order:
//   - "This issue only" is chosen already, and a save then keeps nothing for later (C2-1);
//   - "From now on" shows what it does in this issue and the next open one before anything is saved, a choice changed
//     on that page is shown before it can be saved, and what is saved is what both proofs print (C2-5);
//   - one post with both kinds of change saves this issue's own, then shows the other (C2-1);
//   - a page shown before someone else's change saves nothing, and shows what the choice does now (C2-5, C2-8);
//   - the saved choices are listed in plain words; "Remove" gives the earlier order back (C2-6);
//   - by role: 303 for the public, 403 for anyone but the Editor and the Admin (C2-10);
//   - a new issue's form is filled in from the last one, says what is wrong beside a field, and opens the new issue (C2-9);
//   - accessibility of each page: axe 0 in light and dark, 18 px body, 44 px targets, no sideways scroll at 375 px, the
//     same controls at 1280 px (C2-13).
// Every issue is frozen and every choice removed at the end: later specs start with neither.
import AxeBuilder from '@axe-core/playwright';
import path from 'node:path';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { ContentKind, ItemVisibility, LayoutSection } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, tokenFor } from './api';
import { UUID, marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';
const shots = path.join(process.env['E2E_SHOTS'] ?? 'test-results', 'issue-prefs');
const ids: Record<string, string> = {};
const open: string[] = [];
let office = '';

test.beforeAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  office = ((await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { ids: Record<string, string> }).ids['treasurer'] as string;
  await ctx.dispose();
  for (const [name, slug, number] of [['one', '2050-02', 1], ['two', '2050-04', 2]] as const) {
    const [year, month] = slug.split('-').map(Number) as [number, number];
    const saved = await content.saveEdition(
      {
        edition: {
          slug, title: `Issue ${slug}`, kind: EditionKind.REGULAR, status: EditionStatus.COLLECTING, volume: 54, issueNumber: number,
          periodStart: { year, month, day: 1 }, periodEnd: { year, month: month + 1, day: 31 },
        },
      },
      as(await tokenFor('editor')),
    );
    ids[name] = saved.edition?.id as string;
    open.push(ids[name] as string);
    await published(`Report ${name}`, ids[name] as string, ContentKind.PRESIDENT_REPORT);
    ids[`notice-${name}`] = await published(`Notice ${name}`, ids[name] as string, ContentKind.ANNOUNCEMENT);
    ids[`story-${name}`] = await published(`Story ${name}`, ids[name] as string, ContentKind.ARTICLE);
  }
});

test.afterAll(async () => {
  const editor = await tokenFor('editor', { fresh: true });
  for (;;) {
    const { preferences, preferencesToken } = await content.listLayoutPreferences({}, as(editor));
    if (preferences.length === 0) break;
    await content.removeLayoutPreference({ preferenceId: preferences[0]!.id, preferencesToken }, as(editor));
  }
  for (const id of open) await freezeChecked(id, editor);
});

/** A piece by the Treasurer, published in the edition. */
async function published(title: string, editionId: string, kind: ContentKind): Promise<string> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind, officeId: office, slug: marker('pref-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: `Made-up text for ${title}.` }, t);
  await content.markReady({ itemId: id, editionId, targets: { website: true, newsletter: true, email: false } }, t);
  const p = as(await tokenFor('officer'));
  const hash = (await content.getWorkingItem({ itemId: id }, p)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: id, contentHash: hash }, p);
  await content.publish({ itemId: id, contentHash: hash }, as(await tokenFor('webmaster')));
  return id;
}

/** Signed in, then with script switched off: each page here is links and forms alone. */
async function noScript(browser: Browser, login: string): Promise<{ context: BrowserContext; page: Page }> {
  const signedIn = await person(browser, login);
  const context = await browser.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true, javaScriptEnabled: false, storageState: await signedIn.context.storageState() });
  await signedIn.context.close();
  return { context, page: await context.newPage() };
}

/** Where each of an issue's pieces prints in the proof, by the API: title, section and turn. */
const order = async (id: string) =>
  (await content.getEditionLayout({ editionId: id }, as(await tokenFor('editor')))).pieces
    .map((p) => [p.item?.live?.title, p.printPlace?.section, p.printPlace?.turn] as const)
    .sort((a, b) => Number(a[1]) - Number(b[1]) || Number(a[2]) - Number(b[2]));
const choices = async () => (await content.listLayoutPreferences({}, as(await tokenFor('editor')))).preferences;
const piece = (page: Page, title: string) => page.getByRole('group', { name: title, exact: true });

/** The page at 375 px and 1280 px, light and dark: axe 0, 18 px body, 44 px targets, no sideways scroll, the same controls. */
async function accessible(browser: Browser, where: string, shot: string): Promise<void> {
  const { context, page } = await person(browser, 'editor');
  expect.soft(await largestText(page, where)).toEqual([]);
  await page.goto(where);
  const controls: string[][] = [];
  for (const width of [375, 1280]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`), `${shot} at ${width} ${colorScheme}`).toEqual([]);
      expect(await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize)), `${shot} body text`).toBeGreaterThanOrEqual(18);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${shot} sideways at ${width}`).toBeLessThanOrEqual(0);
      const found = await page.locator('main').evaluate((main) =>
        [...main.querySelectorAll('.btns a, .link-list a, button, .choice, input:not([type="radio"]):not([type="hidden"])')]
          .filter((el) => (el as HTMLElement).offsetParent !== null)
          .map((el) => ({ name: `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 40)}`, w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height })),
      );
      for (const c of found) expect(Math.min(c.w, c.h), `${shot} ${c.name} at ${width}`).toBeGreaterThanOrEqual(44);
      controls.push(found.map((c) => c.name));
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: path.join(shots, `${shot}-${width}-${colorScheme}.png`), fullPage: true });
    }
  }
  for (const other of controls) expect(other, `${shot}: the same controls everywhere`).toEqual(controls[0]);
  await context.close();
}

test('"This issue only" is chosen already, and a save then keeps nothing for later', async ({ browser }) => {
  const { context, page } = await noScript(browser, 'editor');
  await page.goto(`${ISSUES}/${ids['one']}/layout`);
  for (const title of ['Report one', 'Notice one', 'Story one']) await expect(piece(page, title).getByRole('radio', { name: 'This issue only' })).toBeChecked();
  await piece(page, 'Story one').getByRole('radio', { name: 'Columns' }).check();
  await page.getByRole('button', { name: 'Save the layout' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'The layout is saved.' })).toBeVisible();
  expect(await choices()).toEqual([]);
  expect((await order(ids['two'] as string)).map((x) => x[1])).toEqual([LayoutSection.FRONT, LayoutSection.FRONT, LayoutSection.ARTICLE]);
  await context.close();
});

test('"From now on" shows what it does before it is saved, and both issues then print what it showed', async ({ browser }) => {
  const { context, page } = await noScript(browser, 'editor');
  await page.goto(`${ISSUES}/${ids['one']}/layout`);
  await piece(page, 'Notice one').getByRole('radio', { name: 'Front pages' }).check();
  await piece(page, 'Notice one').getByRole('radio', { name: 'From now on' }).check();
  await page.getByRole('button', { name: 'Save the layout' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'From now on' })).toBeVisible();
  await expect(page.getByText('Nothing is saved yet. Check the two choices and what they do. Then save.')).toBeVisible();
  await expect(page.getByText('Nothing moves in this issue.')).toHaveCount(2);
  expect(await choices()).toEqual([]);

  // A choice changed and saved without looking: nothing is saved, and the page shows what it does.
  await page.getByRole('radio', { name: 'First there' }).check();
  await page.getByRole('button', { name: 'Save from now on' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Nothing is saved yet.' })).toBeVisible();
  expect(await choices()).toEqual([]);
  await expect(page.getByRole('radio', { name: 'First there' })).toBeChecked();
  await page.getByRole('radio', { name: 'Announcements from every office' }).check();
  await page.getByRole('button', { name: 'Show what this does' }).click();
  await expect(page.getByText('Announcements: Front pages, first there, normal size.')).toBeVisible();
  for (const name of ['one', 'two']) {
    const lists = page.locator('section').filter({ has: page.getByRole('heading', { level: 3, name: new RegExp(`Issue 2050-0${name === 'one' ? 2 : 4}`) }) }).locator('ol');
    await expect(lists.nth(0).locator('li').filter({ hasText: / (one|two)$/ })).toHaveText([`Report ${name}`, `Notice ${name}`]);
    await expect(lists.nth(1).locator('li').filter({ hasText: / (one|two)$/ })).toHaveText([`Notice ${name}`, `Report ${name}`]);
  }
  // FIX-1 F4: a place that "every office" no longer offers: the form stays, with no place chosen, and nothing to save.
  const shown = page.url();
  await page.goto(`${shown.replace(/&for=.*$/, '')}&for=office&at=kind:announcement`);
  await expect(page.getByRole('radio', { name: 'After the announcements' })).toBeChecked();
  await page.getByRole('radio', { name: 'Announcements from every office' }).check();
  await page.getByRole('button', { name: 'Show what this does' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Nothing is saved yet. That place in the section is no longer there.' })).toBeVisible();
  await expect(page.getByRole('radio', { name: 'Announcements from every office' })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'First there' })).toBeVisible();
  await expect(page.locator('input[name="at"]:checked')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save from now on' })).toHaveCount(0);
  await accessible(browser, page.url().replace(EDITOR_REAL.siteUrl, ''), 'keep-no-place');
  await page.getByRole('radio', { name: 'First there' }).check();
  await page.getByRole('button', { name: 'Show what this does' }).click();
  await expect(page).toHaveURL(shown);
  // F9: a made-up place in the address is an unknown one, never a fault of the site.
  for (const at of ['kind:__proto__', 'kind:constructor', 'kind:poem']) expect((await context.request.get(`${shown.replace(/&at=.*$/, '')}&at=${at}`)).status(), at).toBe(200);

  ids['keep'] = page.url().replace(EDITOR_REAL.siteUrl, '');
  await accessible(browser, ids['keep'], 'keep');
  const twice = { do: 'save', for: 'kind', at: 'first', token: await page.locator('input[name="token"]').inputValue() };
  await page.getByRole('button', { name: 'Save from now on' }).click();
  await expect(page).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}/${ids['one']}/layout?saved=kept`);
  await expect(page.getByRole('status').filter({ hasText: 'Saved. The site uses this choice from now on' })).toBeVisible();
  await expect(piece(page, 'Notice one').getByText('Placed by your saved choice: it prints in Front pages, 1st there.')).toBeVisible();
  // FIX-1 F7: the same form again says it is saved; another choice with the same old token is not.
  const send = (form: Record<string, string>) => context.request.post(ids['keep'] as string, { form, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  const second = await send(twice);
  expect([second.status(), second.headers()['location']]).toEqual([303, `${ISSUES}/${ids['one']}/layout?saved=already`]);
  const other = await send({ ...twice, at: 'kind:minutes' });
  expect([other.status(), (await other.text()).includes('Nothing is saved yet. Something changed')]).toEqual([409, true]);
  const none = await send({ do: 'save', for: 'kind', token: twice.token });
  expect([none.status(), (await none.text()).includes('Choose a place in the section')]).toEqual([400, true]);
  expect(await choices()).toHaveLength(1);
  await page.goto(`${ISSUES}/${ids['one']}/layout?saved=already`);
  await expect(page.getByRole('status').filter({ hasText: 'This choice is already saved.' })).toBeVisible();
  for (const name of ['one', 'two']) {
    const front = (await order(ids[name] as string)).filter((x) => x[1] === LayoutSection.FRONT);
    expect(front).toEqual([[`Notice ${name}`, LayoutSection.FRONT, 1], [`Report ${name}`, LayoutSection.FRONT, 2]]);
  }
  await context.close();
});

test('one save with both kinds of change saves this issue\'s own, then shows the other', async ({ browser }) => {
  const { context, page } = await noScript(browser, 'editor');
  await page.goto(`${ISSUES}/${ids['two']}/layout`);
  await piece(page, 'Report two').getByRole('radio', { name: 'End pages' }).check();
  await piece(page, 'Story two').getByRole('radio', { name: 'Front pages' }).check();
  await piece(page, 'Story two').getByRole('radio', { name: 'Small' }).check();
  await piece(page, 'Story two').getByRole('radio', { name: 'From now on' }).check();
  await page.getByRole('button', { name: 'Save the layout' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Your last change is saved. Here is the next one.' })).toBeVisible();
  expect((await order(ids['two'] as string)).find((x) => x[0] === 'Report two')?.[1]).toBe(LayoutSection.END);
  expect(await choices()).toHaveLength(1);
  await expect(page.getByText(/^News articles from the .+: Front pages, after .+, small size\.$/)).toBeVisible();
  await expect(page.getByText('No later issue is open yet. The site uses this choice when one is.')).toBeVisible();

  // Someone else saves a choice meanwhile: this one saves nothing until it is looked at again.
  const editor = as(await tokenFor('admin'));
  const change = { kind: ContentKind.PRESIDENT_REPORT, officeId: '', section: LayoutSection.FILLER, size: 2 };
  const { previewToken } = await content.previewLayoutPreference({ editionId: ids['two'] as string, change }, editor);
  await content.saveLayoutPreference({ editionId: ids['two'] as string, change, previewToken }, editor);
  await page.getByRole('button', { name: 'Save from now on' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Something changed since this page was shown.' })).toBeVisible();
  expect(await choices()).toHaveLength(2);
  await page.getByRole('button', { name: 'Save from now on' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved. The site uses this choice from now on' })).toBeVisible();
  expect(await choices()).toHaveLength(3);
  await accessible(browser, `${ISSUES}/${ids['two']}/layout`, 'layout');
  await context.close();
});

test('the saved choices are listed in plain words, and Remove gives the earlier order back', async ({ browser }) => {
  const { context, page } = await noScript(browser, 'editor');
  await page.goto(ISSUES);
  await page.getByRole('link', { name: 'Your saved choices' }).click();
  const rows = page.locator('.saved-choices li');
  await expect(rows.locator('p')).toHaveText(['Announcements: Front pages, first there, normal size.', /^News articles from the .+: Front pages, after .+, small size\.$/, "The President's report: Filler, first there, normal size."]);
  // FIX-1 F6.
  await expect(page.getByText('Removing one changes every issue not frozen yet. If a signed-off issue changes, it needs a new sign-off.')).toBeVisible();
  await accessible(browser, `${ISSUES}/choices`, 'choices');
  await page.getByRole('button', { name: /^Remove ?: News articles/ }).click();
  await expect(page.getByRole('status').filter({ hasText: /The choice is removed\..*If a signed-off issue changes, it needs a new sign-off\./ })).toBeVisible();
  await page.getByRole('button', { name: /^Remove ?: The President's report/ }).click();
  await page.getByRole('button', { name: /^Remove ?: Announcements/ }).click();
  await expect(page.getByText('You have no saved choices.')).toBeVisible();
  expect((await order(ids['two'] as string)).map((x) => [x[0], x[1]])).toEqual([['Notice two', LayoutSection.FRONT], ['Story two', LayoutSection.ARTICLE], ['Report two', LayoutSection.END]]);
  // The list as it was, sent again: nothing is removed, and it says so.
  const again = await context.request.post(`${ISSUES}/choices`, { form: { remove: ids['one'] as string, token: 'old' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(again.status()).toBe(409);
  expect(await again.text()).toContain('Nothing was removed');
  await context.close();
});

test('each page by role: 303 for the public, 403 for anyone but the Editor and the Admin, 404 for an address it cannot read', async ({ browser, playwright }) => {
  const keep = ids['keep'] as string;
  const paths = [keep, `${ISSUES}/choices`, `${ISSUES}/new`];
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  for (const at of paths) expect((await anon.get(at, { maxRedirects: 0 })).status(), at).toBe(303);
  await anon.dispose();
  for (const [login, status] of [['treasurer', 403], ['webmaster', 403], ['editor', 200], ['admin', 200]] as const) {
    const who = await person(browser, login);
    for (const at of paths) {
      expect((await who.page.request.get(at, { maxRedirects: 0 })).status(), `${login} ${at}`).toBe(status);
      if (status === 403) expect((await who.page.request.post(at, { form: { do: 'save', token: 'x', remove: 'x' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 })).status(), `${login} post ${at}`).toBe(403);
    }
    if (login === 'editor') {
      for (const bad of [`${ISSUES}/${ids['one']}/keep`, `${ISSUES}/${ids['one']}/keep?piece=x`, keep.replace(ids['notice-one'] as string, ids['notice-two'] as string)]) expect((await who.page.request.get(bad)).status(), bad).toBe(404);
    }
    await who.context.close();
  }
});

test('a new issue: filled in from the last one, a mistake named beside its field, then saved and opened', async ({ browser }) => {
  const { context, page } = await noScript(browser, 'editor');
  await page.goto(ISSUES);
  await page.getByRole('link', { name: 'Start a new issue' }).click();
  await expect(page.getByText('This is filled in to follow Issue 2050-04 (Volume 54, Issue 2).')).toBeVisible();
  const field = (name: string) => page.getByLabel(name, { exact: true });
  await expect(field('Title')).toHaveValue('June-July 2050');
  await expect(field('Volume')).toHaveValue('54');
  await expect(field('Issue number')).toHaveValue('3');
  await expect(field('First day it covers')).toHaveValue('2050-06-01');
  await expect(field('Last day it covers')).toHaveValue('2050-07-31');
  await accessible(browser, `${ISSUES}/new`, 'new');
  await field('Last day it covers').fill('2050-05-31');
  await page.getByRole('button', { name: 'Save the new issue' }).click();
  await expect(page.getByText('Problem: The last day is before the first day.')).toBeVisible();
  await expect(field('Title')).toHaveValue('June-July 2050');
  // FIX-1 F1: more than three months, and no number: each said beside its field, with what was typed kept.
  await field('Last day it covers').fill('2050-09-01');
  await field('Issue number').fill('');
  await page.getByRole('button', { name: 'Save the new issue' }).click();
  await expect(page.getByText('Problem: The calendar holds three months at most, and these days cover 4.')).toBeVisible();
  await expect(page.getByText('Problem: A regular issue needs an issue number.')).toBeVisible();
  await expect(field('Last day it covers')).toHaveValue('2050-09-01');
  await field('Issue number').fill('3');
  await field('Last day it covers').fill('2050-07-30');
  await field('Title').fill('Made-up summer issue');
  await page.getByRole('button', { name: 'Save the new issue' }).click();
  await expect(page).toHaveURL(new RegExp(`${ISSUES}/${UUID}$`));
  const id = new RegExp(`(${UUID})$`).exec(page.url())?.[1] as string;
  open.push(id);
  await expect(page.getByRole('heading', { level: 1, name: 'Made-up summer issue (Volume 54, Issue 3)' })).toBeVisible();
  const { editions } = await content.listOpenEditions({}, as(await tokenFor('editor')));
  expect(editions.find((e) => e.id === id)).toMatchObject({ slug: '2050-06', periodEnd: { year: 2050, month: 7, day: 30 } });
  // The same month again: refused in words.
  const twice = await context.request.post(`${ISSUES}/new`, { form: { title: 'Again', kind: 'regular', volume: '54', number: '4', start: '2050-06-02', end: '2050-06-03' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(twice.status()).toBe(409);
  expect(await twice.text()).toContain('there is already an issue that starts in this month');
  await context.close();
});
