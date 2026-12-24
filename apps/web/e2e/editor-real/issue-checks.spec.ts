// COMPOSE C1 on the REAL stack (playwright.editor-real.config.ts): what an issue still needs. Synthetic data only.
// In order:
//   - the issue page's "Still needed": the minutes, the report and the membership figures all missing; then the
//     figures entered, with the two warnings that they do not follow on from the last issue's (C1-3, C1-4);
//   - minutes published: where each of the report's amounts appears in their text, the amount marked, or that it is
//     not seen (C1-2; never "found"); the one tick, then
//     "Nothing is missing" in one line (C1-1); the Treasurer changes the report and the tick no longer counts;
//   - the layout page says where each piece prints (C1-7);
//   - an issue without minutes: the sign-off page asks to wait for them, the freeze page offers "Print without
//     minutes", a freeze without the box freezes nothing and says so, with it the issue is frozen (C1-6);
//   - a newer version of the minutes waiting: the issue page and the freeze page say the amounts were compared with
//     the version that will print, and its text is not compared (C1-2);
//   - a 120-character token with no space (a link, a path) next to an amount never widens the page at 375 px;
//   - accessibility of the new parts: axe 0 in light and dark, 18 px body, 44 px targets, no sideways scroll at
//     375 px, the same controls at 1280 px.
import AxeBuilder from '@axe-core/playwright';
import path from 'node:path';
import { type Page, expect, test } from '@playwright/test';
import { ContentKind, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, signOffNow, tokenFor } from './api';
import { marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';
const AMOUNTS_LEAD = 'The site shows where each amount appears; read the sign and the words yourself before you tick.';
const NOT_SEEN = 'Not seen in the text of the minutes: check by eye.';
const shots = path.join(process.env['E2E_SHOTS'] ?? 'test-results', 'issue-checks');

let treasurerOffice = '';
test.beforeAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  const fixture = (await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { ids: Record<string, string> };
  treasurerOffice = fixture.ids['treasurer'] as string;
  await ctx.dispose();
});

async function edition(slug: string, volume: number, issueNumber: number): Promise<string> {
  const [year, month] = slug.split('-').map(Number) as [number, number];
  const saved = await content.saveEdition(
    { edition: { slug, title: `Issue ${slug}`, kind: EditionKind.REGULAR, status: EditionStatus.COLLECTING, periodStart: { year, month, day: 1 }, periodEnd: { year, month, day: 28 }, volume, issueNumber } },
    as(await tokenFor('admin')),
  );
  return saved.edition?.id as string;
}

/** A piece by the Treasurer, published in the edition. */
async function published(title: string, editionId: string, kind: ContentKind, markup: string): Promise<string> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind, officeId: treasurerOffice, slug: marker('chk-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: markup }, t);
  await content.markReady({ itemId: id, editionId, targets: { website: true, newsletter: true, email: false } }, t);
  const p = as(await tokenFor('officer'));
  const hash = (await content.getWorkingItem({ itemId: id }, p)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: id, contentHash: hash }, p);
  await content.publish({ itemId: id, contentHash: hash }, as(await tokenFor('webmaster')));
  return id;
}

async function axe(page: Page): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

/** The page as it stands, at 375 px and 1280 px, light and dark: axe 0, 18 px body, 44 px targets, the same controls. */
async function accessible(page: Page, where: string, shot: string): Promise<void> {
  expect.soft(await largestText(page, where)).toEqual([]);
  const controls: string[][] = [];
  for (const width of [375, 1280]) {
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width, height: 900 });
      await page.goto(where);
      expect(await axe(page), `${where} at ${width} ${scheme}`).toEqual([]);
      if (width === 375) await page.screenshot({ path: path.join(shots, `${shot}-${width}-${scheme}.png`), fullPage: true });
    }
    expect(await page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize)), `${where} body text`).toBeGreaterThanOrEqual(18);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${where} sideways at ${width}`).toBeLessThanOrEqual(0);
    const found = await page.locator('main').evaluate((main) =>
      // A box is measured by its whole choice row (its label ticks it), as the layout and setup specs do.
      [...main.querySelectorAll('a, button, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), .choice')]
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { name: `${el.tagName} ${(el.getAttribute('name') ?? el.textContent ?? '').trim().slice(0, 40)}`, w: r.width, h: r.height };
        }),
    );
    for (const c of found) {
      expect(c.h, `${where} ${c.name} height at ${width}`).toBeGreaterThanOrEqual(44);
      expect(c.w, `${where} ${c.name} width at ${width}`).toBeGreaterThanOrEqual(44);
    }
    controls.push(found.map((c) => c.name));
  }
  await page.emulateMedia({ colorScheme: 'light' });
  expect(controls[0], `${where}: the same controls at 375 and 1280`).toEqual(controls[1]);
}

const ids: Record<string, string> = {};

// The other specs expect no issue of this one left open (the Send page preselects the one open issue).
test.afterAll(async () => {
  for (const key of ['last', 'e', 'long']) {
    const id = ids[key];
    if (id !== undefined) await freezeChecked(id, await tokenFor('editor')).catch(() => undefined);
  }
});
const still = (page: Page) => page.getByRole('region', { name: 'Still needed' });
/** The still-needed lines, not the passages of the minutes in the amounts' table. */
const needed = (page: Page) => still(page).locator('ul.needed > li');

test('the issue page says what is still needed, and warns when the figures do not follow on', async ({ browser }) => {
  // The last issue: its report ends at $1,000.00 and its total is 100.
  const last = await edition('2038-01', 46, 1);
  ids['last'] = last;
  await content.saveTreasurerReport({ editionId: last, report: { periodLabel: 'Made-up earlier', beginningCents: 100000n, depositsCents: 0n, checksCents: 0n, endingCents: 100000n } }, as(await tokenFor('treasurer')));
  await content.saveMembershipStats({ editionId: last, stats: { periodLabel: 'Made-up earlier', entered: 0, exited: 0, total: 100 } }, as(await tokenFor('approver')));
  ids['e'] = await edition('2038-03', 46, 2);
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${ids['e']}`);
  await expect(needed(p)).toHaveText([
    'Minutes: missing. None are picked for this issue yet.',
    "Treasurer's report: missing. The Treasurer has not entered it yet.",
    'Membership figures: missing. The Membership Officer has not entered them yet.',
  ]);

  // $1,000.47 + $250.00 - $49.53 = $1,200.94; 100 + 5 - 1 = 104, not 103.
  await content.saveTreasurerReport({ editionId: ids['e'], report: { periodLabel: 'Made-up period', beginningCents: 100047n, depositsCents: 25000n, checksCents: 4953n, endingCents: 120094n } }, as(await tokenFor('treasurer')));
  await content.saveMembershipStats({ editionId: ids['e'], stats: { periodLabel: 'Made-up period', entered: 5, exited: 1, total: 103 } }, as(await tokenFor('approver')));
  await p.reload();
  await expect(still(p).getByRole('note')).toHaveText([
    'The beginning balance, $1,000.47, is not the ending balance of Issue 2038-01 (Volume 46, Issue 1), which was $1,000.00. The difference is $0.47 more.',
    'The total, 103, is not the last total (100, Issue 2038-01 (Volume 46, Issue 1)) plus 5 who joined, less 1 who left, which makes 104. The difference is 1 fewer.',
  ]);
  await accessible(p, `${ISSUES}/${ids['e']}`, 'issue-missing');
  await editor.context.close();
});

test('minutes in: where each amount appears, the one tick, "Nothing is missing"; a changed report un-ticks it', async ({ browser }) => {
  const e = ids['e'] as string;
  ids['minutes'] = await published('Made-up minutes', e, ContentKind.MINUTES, 'We began with $1,000.47 and took in **250**.00. Checks came to 1,049.53 in all. We end with $1,200.94.');
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}`);
  const table = still(p).getByRole('table', { name: "The Treasurer's report against the minutes" });
  // Where each amount appears, the amount marked, the words around it shown for the Editor to read; never "found".
  await expect(still(p).getByText(AMOUNTS_LEAD)).toBeVisible();
  await expect(table.getByRole('columnheader', { name: 'Where the minutes show it' })).toBeVisible();
  await expect(table.getByRole('row', { name: /Beginning balance/ }).locator('mark')).toHaveText('1,000.47');
  await expect(table.getByRole('row', { name: /Beginning balance/ }).getByRole('listitem')).toHaveText('We began with $1,000.47 and took in 250.00. Checks came to \u2026');
  // Cut at a space, never inside a word or a number, and marked as cut.
  await expect(table.getByRole('row', { name: /Ending balance/ }).getByRole('listitem')).toHaveText(/^\u2026 [A-Za-z0-9,.$ ]+\$1,200\.94\.$/);
  await expect(table.getByRole('row', { name: /Deposits/ }).locator('mark')).toHaveText('250.00');
  await expect(table.getByRole('row', { name: /Checks and deductions/ })).toContainText(NOT_SEEN);
  await expect(table.getByRole('row', { name: /Checks and deductions/ }).locator('mark')).toHaveCount(0);
  await expect(table.getByRole('row', { name: /Ending balance/ }).locator('mark')).toHaveText('1,200.94');
  await expect(table).not.toContainText(/found|match/i);
  await accessible(p, `${ISSUES}/${e}`, 'issue-compare');
  await p.getByRole('button', { name: 'The report agrees with the minutes' }).click();
  await expect(p).toHaveURL(new RegExp(`${ISSUES}/${e}\\?tick=done#still-needed$`));
  await expect(still(p).getByRole('status')).toHaveText("Ticked: the Treasurer's report is compared with the minutes as they are now.");
  await expect(still(p).getByText('Nothing is missing', { exact: false })).toHaveText(
    "Nothing is missing: the minutes, the Treasurer's report (compared with the minutes) and the membership figures are all in.",
  );
  await expect(needed(p)).toHaveCount(0);
  await p.screenshot({ path: path.join(shots, 'issue-nothing-missing-1280.png'), fullPage: true });

  await content.saveTreasurerReport({ editionId: e, report: { periodLabel: 'Made-up period', beginningCents: 100047n, depositsCents: 25001n, checksCents: 4953n, endingCents: 120095n } }, as(await tokenFor('treasurer')));
  await p.goto(`${ISSUES}/${e}`);
  await expect(needed(p).nth(1)).toHaveText("Treasurer's report: in. It was compared with the minutes, but the minutes or the report changed since: compare them again.");
  await editor.context.close();
});

test('the layout page says where each piece prints', async ({ browser }) => {
  const e = ids['e'] as string;
  const editor = await person(browser, 'editor');
  await editor.page.goto(`${ISSUES}/${e}/layout`);
  await expect(editor.page.getByText('Not placed yet: the site prints it in Front pages, 1st there.')).toBeVisible();
  await editor.context.close();
});

test('an issue without minutes: wait for them before the sign-off; the freeze needs "Print without minutes"', async ({ browser }) => {
  const x = await edition('2038-05', 46, 3);
  await published('Made-up article', x, ContentKind.ARTICLE, 'Made-up text.');
  // Its figures are in, so the freeze page shows their tables (not the links to their forms).
  await content.saveTreasurerReport({ editionId: x, report: { periodLabel: 'Made-up period', beginningCents: 120094n, depositsCents: 0n, checksCents: 0n, endingCents: 120094n } }, as(await tokenFor('treasurer')));
  await content.saveMembershipStats({ editionId: x, stats: { periodLabel: 'Made-up period', entered: 0, exited: 0, total: 103 } }, as(await tokenFor('approver')));
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${x}/sign`);
  await expect(p.getByRole('note').filter({ hasText: 'minutes' })).toHaveText(
    'The minutes are not in this issue yet. Wait for them before you ask for the sign-off: adding them later changes the issue, and a change cancels the sign-off.',
  );
  await signOffNow(x);
  await accessible(p, `${ISSUES}/${x}/freeze`, 'freeze-no-minutes');
  await p.goto(`${ISSUES}/${x}/freeze`);
  await p.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(p.getByRole('alert')).toHaveText(
    'Nothing was frozen: the issue has no minutes in it, and an issue without minutes is frozen only when "Print without minutes" is ticked on the freeze page.',
  );
  expect((await content.getIssueChecks({ editionId: x }, as(await tokenFor('editor')))).edition?.status).toBe(EditionStatus.COLLECTING);
  await p.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await p.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(p).toHaveURL(new RegExp(`${ISSUES}/${x}\\?frozen=1$`));
  await editor.context.close();
});

test('a newer version of the minutes waits: both pages say the amounts were compared with the version that will print', async ({ browser }) => {
  const e = ids['e'] as string;
  const minutes = ids['minutes'] as string;
  const t = as(await tokenFor('treasurer'));
  // The newer version holds the checks' amount; it waits for approval, so it is not compared.
  await content.saveDraft({ itemId: minutes, title: 'Made-up minutes', visibility: ItemVisibility.PUBLIC, bodyMarkup: 'We began with $1,000.47, took in $250.01, paid $49.53 and end with $1,200.95.' }, t);
  await content.markReady({ itemId: minutes, editionId: e, targets: { website: true, newsletter: true, email: false } }, t);
  const line = 'A newer version of the minutes is waiting for approval. The amounts were compared with the version that will print.';
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}`);
  await expect(needed(p).first()).toHaveText(`Minutes: in. ${line}`);
  const table = still(p).getByRole('table', { name: "The Treasurer's report against the minutes" });
  await expect(table.getByRole('row', { name: /Checks and deductions/ })).toContainText(NOT_SEEN);
  await p.goto(`${ISSUES}/${e}/freeze`);
  await expect(p.locator('#newer-minutes')).toHaveText(`${line} The freeze prints the version that is in now.`);
  await accessible(p, `${ISSUES}/${e}/freeze`, 'freeze-newer-minutes');
  await editor.context.close();
});

test('a long unbroken token beside an amount never makes the issue page wider than a phone', async ({ browser }) => {
  const x = await edition('2038-07', 46, 4);
  ids['long'] = x;
  await content.saveTreasurerReport({ editionId: x, report: { periodLabel: 'Made-up period', beginningCents: 120094n, depositsCents: 1234n, checksCents: 0n, endingCents: 121328n } }, as(await tokenFor('treasurer')));
  const token = `example.org/${'statement-of-made-up-accounts-'.repeat(4)}`.slice(0, 120);
  await published('Made-up minutes', x, ContentKind.MINUTES, `We began with ${token}$1,200.94 and took in $12.34${token} at the meeting.`);
  const editor = await person(browser, 'editor');
  const p = editor.page;
  for (const scheme of ['light', 'dark'] as const) {
    await p.emulateMedia({ colorScheme: scheme });
    await p.setViewportSize({ width: 375, height: 900 });
    await p.goto(`${ISSUES}/${x}`);
    await expect(still(p).locator('mark').first()).toHaveText('1,200.94');
    const wide = await p.evaluate(() => {
      const page = document.scrollingElement as Element;
      return page.scrollWidth - page.clientWidth;
    });
    expect(wide, `sideways at 375 ${scheme}`).toBeLessThanOrEqual(0);
    await p.screenshot({ path: path.join(shots, `issue-long-token-375-${scheme}.png`), fullPage: true });
  }
  await editor.context.close();
});
