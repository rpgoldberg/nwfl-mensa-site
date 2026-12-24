// NEWS-RENDER R3a on the REAL stack (playwright.editor-real.config.ts): the issue's figures. Synthetic data only.
// In order:
//   - by role: the public is sent to sign in (303); the list admits the Treasurer, the Membership Officer and the
//     Admin (200) and turns the Editor and the Webmaster away (403); each form admits its office holder and the
//     Admin only (403 for the other seat, the Editor and a crafted post);
//   - the Treasurer types a report whose sum does not add up: nothing is saved, and the error is on the ending
//     balance's own field (aria-invalid, aria-describedby), saying what it adds up to; then a good one is saved;
//   - the Membership Officer's whole numbers, an error on its own field, then saved;
//   - the freeze's confirm page shows both tables; a freeze after the Treasurer changed a figure since the page
//     was opened freezes nothing and says so (S11); a fresh page freezes it; then both forms are read only and a
//     crafted post is refused (B2(3)); the Admin who does not read the members' copy is told they cannot freeze;
//   - accessibility of each page: axe 0, 18 px body text, 44 px targets and fields, no sideways scroll at 360 px,
//     the same controls at 1280 px; money fields labelled with their unit.
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, signOffNow, tokenFor } from './api';
import { person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const FIGURES = '/officer-area/figures';
const ISSUES = '/officer-area/issues';

async function edition(slug: string): Promise<string> {
  const [year, month] = slug.split('-').map(Number) as [number, number];
  const saved = await content.saveEdition(
    {
      edition: { slug, title: `Issue ${slug}`, kind: EditionKind.REGULAR, status: EditionStatus.COLLECTING, periodStart: { year, month, day: 1 }, periodEnd: { year, month, day: 28 }, volume: 44, issueNumber: 2 },
    },
    as(await tokenFor('admin')),
  );
  return saved.edition?.id as string;
}

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** P8 on the page as it stands, at 360 px and at 1280 px: the same controls at both. */
async function accessible(page: Page, path: string): Promise<void> {
  expect.soft(await largestText(page, path)).toEqual([]);
  const controls: string[][] = [];
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(path);
    expect(await axe(page), `${path} at ${width}`).toEqual([]);
    const body = await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
    expect(body, `${path} body text`).toBeGreaterThanOrEqual(18);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${path} sideways at ${width}`).toBeLessThanOrEqual(0);
    const found = await page.locator('main').evaluate((main) =>
      // COMPOSE C1-6: a box is measured by its whole choice row (its label ticks it), as the layout and setup specs do.
      [...main.querySelectorAll('a, button, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), .choice')]
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { name: `${el.tagName} ${(el.getAttribute('name') ?? el.textContent ?? '').trim().slice(0, 40)}`, w: r.width, h: r.height };
        }),
    );
    for (const c of found) {
      expect(c.h, `${path} ${c.name} height at ${width}`).toBeGreaterThanOrEqual(44);
      expect(c.w, `${path} ${c.name} width at ${width}`).toBeGreaterThanOrEqual(44);
    }
    expect(await page.locator('main [draggable="true"]').count(), `${path} draggable`).toBe(0);
    controls.push(found.map((c) => c.name));
  }
  expect(controls[0], `${path}: the same controls at 360 and 1280`).toEqual(controls[1]);
}

const ids: Record<string, string> = {};
const treasurerPath = () => `${FIGURES}/${ids['e']}/treasurer`;
const membershipPath = () => `${FIGURES}/${ids['e']}/membership`;
const report = async () => (await content.getTreasurerReport({ editionId: ids['e'] as string }, as(await tokenFor('admin')))).report;
const stats = async () => (await content.getMembershipStats({ editionId: ids['e'] as string }, as(await tokenFor('admin')))).stats;

test('by role: 303 for the public; each page admits its office holders and the Admin, and turns everyone else away (403)', async ({ browser, playwright }) => {
  ids['e'] = await edition('2035-02');
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  for (const path of [FIGURES, treasurerPath(), membershipPath()]) {
    const res = await anon.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(303);
    expect(res.headers()['location']).toBe(`/sign-in?return=${encodeURIComponent(path)}`);
  }
  await anon.dispose();
  const table: ReadonlyArray<readonly [string, number, number, number]> = [
    // login, the list, the Treasurer's form, the membership form
    ['treasurer', 200, 200, 403],
    ['approver', 200, 403, 200],
    ['admin', 200, 200, 200],
    // A17: the Admin who reads only the public copy is not offered the members-only figures.
    ['lone-admin', 403, 403, 403],
    ['editor', 403, 403, 403],
    ['webmaster', 403, 403, 403],
  ];
  for (const [login, list, t, m] of table) {
    const who = await person(browser, login);
    expect((await who.page.request.get(FIGURES, { maxRedirects: 0 })).status(), `${login} list`).toBe(list);
    expect((await who.page.request.get(treasurerPath(), { maxRedirects: 0 })).status(), `${login} treasurer`).toBe(t);
    expect((await who.page.request.get(membershipPath(), { maxRedirects: 0 })).status(), `${login} membership`).toBe(m);
    if (t === 403) {
      const post = await who.page.request.post(treasurerPath(), {
        form: { period: 'Made-up', beginning: '1.00', deposits: '0', checks: '0', ending: '1.00' },
        headers: { Origin: EDITOR_REAL.siteUrl },
        maxRedirects: 0,
      });
      expect(post.status(), `${login} treasurer post`).toBe(403);
    }
    await who.context.close();
  }
  expect(await report()).toBeUndefined();
});

test("the Treasurer's report: a bad sum is refused on the ending balance's own field, then a good one is saved", async ({ browser }) => {
  const treasurer = await person(browser, 'treasurer');
  const p = treasurer.page;
  await p.goto('/officer-area');
  await p.getByRole('link', { name: "Enter an issue's figures" }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${FIGURES}`);
  await p.getByRole('link', { name: `Treasurer's report for Issue 2035-02` }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${treasurerPath()}`);
  // Money fields are labelled with their unit.
  await p.getByLabel('Period').fill('January and February 2035');
  await p.getByLabel('Beginning balance, in dollars and cents').fill('7,319.11');
  await p.getByLabel('Deposits, in dollars and cents').fill('44.17');
  await p.getByLabel('Checks and deductions, in dollars and cents').fill('9.19');
  const ending = p.getByLabel('Ending balance, in dollars and cents');
  await ending.fill('7,354.08');
  await p.getByRole('button', { name: 'Save the report' }).click();
  await expect(p.getByRole('alert')).toHaveText('Nothing was saved: please correct the boxes marked below.');
  await expect(ending).toHaveAttribute('aria-invalid', 'true');
  await expect(ending).toHaveAccessibleDescription(/does not add up: the beginning balance plus deposits minus checks is \$7,354\.09/);
  await expect(p.getByLabel('Deposits, in dollars and cents')).not.toHaveAttribute('aria-invalid', 'true');
  // What was typed stays in the boxes.
  await expect(ending).toHaveValue('7,354.08');
  expect(await report()).toBeUndefined();
  await accessible(p, treasurerPath());

  await p.goto(treasurerPath());
  await p.getByLabel('Period').fill('January and February 2035');
  await p.getByLabel('Beginning balance, in dollars and cents').fill('$7,319.11');
  await p.getByLabel('Deposits, in dollars and cents').fill('44.17');
  await p.getByLabel('Checks and deductions, in dollars and cents').fill('9.19');
  await p.getByLabel('Ending balance, in dollars and cents').fill('7354.09');
  await p.getByRole('button', { name: 'Save the report' }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${treasurerPath()}?saved=1`);
  await expect(p.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await expect(p.getByLabel('Ending balance, in dollars and cents')).toHaveValue('7,354.09');
  expect(await report()).toMatchObject({ periodLabel: 'January and February 2035', beginningCents: 731911n, depositsCents: 4417n, checksCents: 919n, endingCents: 735409n });
  await treasurer.context.close();
});

test("the API's refusal of the period (a hidden character) is said on the period's own field (S-4)", async ({ browser }) => {
  const officer = await person(browser, 'approver');
  const p = officer.page;
  await p.goto(membershipPath());
  const period = p.getByLabel('Period');
  await period.fill('Made-up \u202Eperiod');
  await p.getByLabel('Members who joined, a whole number').fill('1');
  await p.getByLabel('Members who left, a whole number').fill('0');
  await p.getByLabel('Total members, a whole number').fill('1,204');
  await p.getByRole('button', { name: 'Save the figures' }).click();
  await expect(p.getByRole('alert')).toHaveText('Nothing was saved: please correct the boxes marked below.');
  await expect(period).toHaveAttribute('aria-invalid', 'true');
  await expect(period).toHaveAccessibleDescription(/The period has a hidden character/);
  expect(await stats()).toBeUndefined();
  await officer.context.close();
});

test('the membership figures: whole numbers, an error on its own field, then saved', async ({ browser }) => {
  const officer = await person(browser, 'approver');
  const p = officer.page;
  await p.goto(membershipPath());
  await p.getByLabel('Period').fill('January and February 2035');
  await p.getByLabel('Members who joined, a whole number').fill('4');
  const left = p.getByLabel('Members who left, a whole number');
  await left.fill('-2');
  await p.getByLabel('Total members, a whole number').fill('131');
  await p.getByRole('button', { name: 'Save the figures' }).click();
  await expect(left).toHaveAttribute('aria-invalid', 'true');
  await expect(left).toHaveAccessibleDescription(/Type a whole number, like 12\./);
  expect(await stats()).toBeUndefined();
  await accessible(p, membershipPath());
  await p.goto(membershipPath());
  await p.getByLabel('Period').fill('January and February 2035');
  await p.getByLabel('Members who joined, a whole number').fill('4');
  await p.getByLabel('Members who left, a whole number').fill('2');
  await p.getByLabel('Total members, a whole number').fill('131');
  await p.getByRole('button', { name: 'Save the figures' }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${membershipPath()}?saved=1`);
  expect(await stats()).toMatchObject({ periodLabel: 'January and February 2035', entered: 4, exited: 2, total: 131 });
  await accessible(p, FIGURES);
  await officer.context.close();
});

test('the freeze shows both tables, refuses a stale page (S11), then freezes; the forms are then read only and refuse a post (B2(3))', async ({ browser }) => {
  const e = ids['e'] as string;
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}/freeze`);
  const t = p.getByRole('table', { name: "Treasurer's report: January and February 2035" });
  await expect(t.getByRole('row', { name: /Ending balance/ })).toContainText('$7,354.09');
  await expect(p.getByRole('table', { name: 'Membership figures: January and February 2035' }).getByRole('row', { name: /Total members/ })).toContainText('131');
  await accessible(p, `${ISSUES}/${e}/freeze`);
  await p.goto(`${ISSUES}/${e}/freeze`);

  // The Treasurer changes a figure while the Editor's page is open.
  await content.saveTreasurerReport(
    { editionId: e, report: { periodLabel: 'January and February 2035', beginningCents: 731911n, depositsCents: 4418n, checksCents: 919n, endingCents: 735410n } },
    as(await tokenFor('treasurer')),
  );
  await p.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(p.getByRole('alert')).toContainText('Nothing was frozen: the issue changed since this page was opened');
  await expect(p.getByRole('table', { name: /Treasurer's report/ }).getByRole('row', { name: /Ending balance/ })).toContainText('$7,354.10');
  expect((await content.getEditionIssue({ editionId: e, audience: Audience.MEMBERS }, as(await tokenFor('editor')))).edition?.status).toBe(EditionStatus.COLLECTING);

  // R5b-2 (A26 S1): the Member at Large signs off the issue as it now is, before it is frozen.
  await signOffNow(e);
  // COMPOSE C1-6: this issue has no minutes; the Editor ticks "Print without minutes".
  await p.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await p.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(p).toHaveURL(new RegExp(`${ISSUES}/${e}\\?frozen=`));
  await editor.context.close();

  const treasurer = await person(browser, 'treasurer');
  await treasurer.page.goto(treasurerPath());
  await expect(treasurer.page.getByText("This issue is frozen for print. This is its Treasurer's report as it prints")).toBeVisible();
  await expect(treasurer.page.getByRole('button', { name: 'Save the report' })).toHaveCount(0);
  await accessible(treasurer.page, treasurerPath());
  const post = await treasurer.page.request.post(treasurerPath(), {
    form: { period: 'Late change', beginning: '1.00', deposits: '0', checks: '0', ending: '1.00' },
    headers: { Origin: EDITOR_REAL.siteUrl },
    maxRedirects: 0,
  });
  expect(post.status()).toBe(409);
  expect(await post.text()).toContain('frozen for print: its figures cannot be changed now');
  expect((await report())?.periodLabel).toBe('January and February 2035');
  await treasurer.context.close();
});

test('an issue whose dates cover more than 3 months: the freeze page says what to change, and gives no button (S-2)', async ({ browser }) => {
  const long = { slug: '2035-06-xtra-9', title: 'Issue 2035-06 extra', kind: EditionKind.XTRA, status: EditionStatus.COLLECTING, periodStart: { year: 2035, month: 6, day: 1 }, periodEnd: { year: 2035, month: 9, day: 30 }, volume: 44, issueNumber: 3 };
  const saved = await content.saveEdition({ edition: long }, as(await tokenFor('admin')));
  ids['g'] = saved.edition?.id as string;
  const editor = await person(browser, 'editor');
  await editor.page.goto(`${ISSUES}/${ids['g']}/freeze`);
  await expect(editor.page.getByRole('note').filter({ hasText: "The issue's dates cover more than 3 months" })).toHaveText("The issue's dates cover more than 3 months; shorten them.");
  await expect(editor.page.getByRole('button', { name: 'Freeze for print' })).toHaveCount(0);
  await editor.context.close();
  // Shortened, so the afterAll can freeze it and leave no issue open.
  await content.saveEdition({ edition: { ...long, id: ids['g'], periodEnd: { year: 2035, month: 7, day: 31 } } }, as(await tokenFor('admin')));
});

test('the Admin who does not read the members’ copy is told they cannot freeze, and is given no button', async ({ browser }) => {
  ids['f'] = await edition('2035-04');
  const lone = await person(browser, 'lone-admin');
  await lone.page.goto(`${ISSUES}/${ids['f']}/freeze`);
  await expect(lone.page.getByRole('note').filter({ hasText: "Freezing needs an officer who reads the members' copy" })).toBeVisible();
  await expect(lone.page.getByRole('button', { name: 'Freeze for print' })).toHaveCount(0);
  await lone.context.close();
});

// Leave no issue of this spec open: issue-setup.spec.ts starts from one open issue.
test.afterAll(async () => {
  for (const key of ['e', 'f', 'g']) {
    const id = ids[key];
    if (id === undefined) continue;
    const issue = await content.getEditionIssue({ editionId: id, audience: Audience.MEMBERS }, as(await tokenFor('editor')));
    if (issue.edition?.status !== EditionStatus.PROOF) await freezeChecked(id, await tokenFor('editor'));
  }
});
