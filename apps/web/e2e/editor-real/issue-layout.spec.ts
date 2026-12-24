// NEWS-RENDER R2 on the REAL stack (playwright.editor-real.config.ts): the Newsletter Editor's layout page.
// Synthetic data only. In order:
//   - by role: the public is sent to sign in (303), a plain officer and the Webmaster are turned away (403),
//     the Editor and the Admin are admitted (200); the issue page links to it;
//   - the Editor places the issue's pieces by section and size with radio buttons, and moves one up with its
//     button (no dragging); the API holds the layout;
//   - a page opened before someone else's save saves nothing and says so;
//   - a page is added to the pieces printed in every issue;
//   - the freeze copies the layout into the pins; the page then shows it read only, with no form; and a
//     frozen pin's layout cannot be changed (55000, read in the database);
//   - accessibility of the open and the frozen page: axe 0, 18 px body text, 44 px targets, no sideways
//     scroll at 360 px, the same controls at 1280 px.
// The pieces printed in every issue are emptied again at the end: they would change every later freeze.
import { execFile } from 'node:child_process';
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { ContentKind, ItemVisibility, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, signOffNow, tokenFor } from './api';
import { marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';

let database = '';
let treasurerOffice = '';
test.beforeAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  const fixture = (await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { database: string; ids: Record<string, string> };
  database = fixture.database;
  treasurerOffice = fixture.ids['treasurer'] as string;
  await ctx.dispose();
});

/** One value from the stack's database, read as the superuser inside the throwaway Postgres container. */
function psql(sql: string): Promise<string> {
  const pg = new URL(String(process.env['NWFL_TEST_DATABASE_URL']));
  const args = ['exec', '-i', '-e', `PGPASSWORD=${decodeURIComponent(pg.password)}`, String(process.env['NWFL_TEST_PG_CONTAINER'])];
  args.push('psql', '-h', '127.0.0.1', '-U', decodeURIComponent(pg.username), '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-c', sql);
  return new Promise((resolve, reject) => {
    execFile('docker', args, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim())));
  });
}
const uuid = (id: string) => id.replace(/[^0-9a-f-]/g, '');

async function edition(slug: string): Promise<string> {
  const [year, month] = slug.split('-').map(Number) as [number, number];
  const saved = await content.saveEdition(
    {
      edition: { slug, title: `Issue ${slug}`, kind: EditionKind.REGULAR, status: EditionStatus.COLLECTING, periodStart: { year, month, day: 1 }, periodEnd: { year, month, day: 28 }, volume: 43, issueNumber: 1 },
    },
    as(await tokenFor('admin')),
  );
  return saved.edition?.id as string;
}

/** A piece by the Treasurer, published in the edition (or a page, published in none). */
async function published(title: string, editionId?: string, kind = ContentKind.ARTICLE): Promise<string> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind, officeId: treasurerOffice, slug: marker('lay-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: `Made-up text for ${title}.` }, t);
  await content.markReady({ itemId: id, ...(editionId ? { editionId } : {}), targets: { website: true, newsletter: editionId !== undefined, email: false } }, t);
  const p = as(await tokenFor('officer'));
  const hash = (await content.getWorkingItem({ itemId: id }, p)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: id, contentHash: hash }, p);
  await content.publish({ itemId: id, contentHash: hash }, as(await tokenFor('webmaster')));
  return id;
}

const layoutOf = async (editionId: string) => content.getEditionLayout({ editionId }, as(await tokenFor('editor')));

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
      [...main.querySelectorAll('a, button, .choice')]
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { name: `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 40)}`, w: r.width, h: r.height };
        }),
    );
    for (const c of found) {
      expect(c.h, `${path} ${c.name} height at ${width}`).toBeGreaterThanOrEqual(44);
      expect(c.w, `${path} ${c.name} width at ${width}`).toBeGreaterThanOrEqual(44);
    }
    // No drag: nothing on the page is draggable, and every move is a button.
    expect(await page.locator('main [draggable="true"]').count(), `${path} draggable`).toBe(0);
    controls.push(found.map((c) => c.name));
  }
  expect(controls[0], `${path}: the same controls at 360 and 1280`).toEqual(controls[1]);
}

const ids: Record<string, string> = {};
const piece = (page: Page, title: string) => page.getByRole('group', { name: title, exact: true });
const saved = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

test('the layout page: 303 for the public, 403 for a plain officer and the Webmaster, 200 for the Editor and the Admin', async ({ browser, playwright }) => {
  ids['e'] = await edition('2032-02');
  const path = `${ISSUES}/${ids['e']}/layout`;
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  const res = await anon.get(path, { maxRedirects: 0 });
  expect(res.status()).toBe(303);
  expect(res.headers()['location']).toBe(`/sign-in?return=${encodeURIComponent(path)}`);
  const post = await anon.post(path, { form: { form: 'layout', token: 'x', move: 'save' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(post.status()).toBe(303);
  await anon.dispose();
  for (const [login, status] of [
    ['treasurer', 403],
    ['webmaster', 403],
    ['editor', 200],
    ['admin', 200],
  ] as const) {
    const who = await person(browser, login);
    expect((await who.page.request.get(path, { maxRedirects: 0 })).status(), login).toBe(status);
    if (status === 403) {
      const refused = await who.page.request.post(path, { form: { form: 'layout', token: 'x', move: 'save' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
      expect(refused.status(), `${login} post`).toBe(403);
    }
    await who.context.close();
  }
});

test('the Editor places the pieces by section and size, and moves one with its button; the API holds it', async ({ browser }) => {
  const e = ids['e'] as string;
  ids['a'] = await published(`Announcement of the summer lunch ${marker('a')}`, e);
  ids['b'] = await published(`Puzzle corner ${marker('b')}`, e);
  ids['c'] = await published(`Treasurer's words ${marker('c')}`, e);
  // A page that can be added, its label an ordinary long word and one longer than a phone is wide.
  await published(`Announcement of the Sommerfestvorbereitungsausschuss ${marker('p')}`, undefined, ContentKind.PAGE);
  const titles = Object.fromEntries((await layoutOf(e)).pieces.map((p) => [p.item?.id, p.item?.live?.title as string]));
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}`);
  await p.getByRole('link', { name: 'Set the layout' }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}/${e}/layout`);
  for (const id of [ids['a'], ids['b'], ids['c']] as string[]) await expect(piece(p, titles[id] as string).getByRole('radio', { name: 'Not placed yet' })).toBeChecked();

  await piece(p, titles[ids['a'] as string] as string).getByRole('radio', { name: 'Front pages' }).check();
  await piece(p, titles[ids['b'] as string] as string).getByRole('radio', { name: 'Front pages' }).check();
  await piece(p, titles[ids['b'] as string] as string).getByRole('radio', { name: 'Large' }).check();
  await piece(p, titles[ids['c'] as string] as string).getByRole('radio', { name: 'Columns' }).check();
  await p.getByRole('button', { name: 'Save the layout' }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}/${e}/layout?saved=layout`);
  await expect(saved(p, 'The layout is saved.')).toBeVisible();
  // The unplaced were listed by title (a, b, c), so the two new front pieces keep that order.
  const placed = async () => (await layoutOf(e)).pieces.filter((x) => x.place !== undefined).map((x) => [x.item?.id, x.place?.section, x.place?.position, x.place?.size]);
  expect(await placed()).toEqual([
    [ids['a'], LayoutSection.FRONT, 1, PieceSize.NORMAL],
    [ids['b'], LayoutSection.FRONT, 2, PieceSize.LARGE],
    [ids['c'], LayoutSection.COLUMN, 1, PieceSize.NORMAL],
  ]);

  // Move B up within the front pages: a button, never a drag.
  await piece(p, titles[ids['b'] as string] as string).getByRole('button', { name: /^Move up/ }).click();
  await expect(saved(p, 'The layout is saved.')).toBeVisible();
  expect(await placed()).toEqual([
    [ids['b'], LayoutSection.FRONT, 1, PieceSize.LARGE],
    [ids['a'], LayoutSection.FRONT, 2, PieceSize.NORMAL],
    [ids['c'], LayoutSection.COLUMN, 1, PieceSize.NORMAL],
  ]);
  ids['first'] = ids['b'] as string;
  await accessible(p, `${ISSUES}/${e}/layout`);
  await editor.context.close();
});

test('a page opened before someone else saved saves nothing, and says so', async ({ browser }) => {
  const e = ids['e'] as string;
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}/layout`);
  // The Admin saves meanwhile, on the API.
  const now = await content.getEditionLayout({ editionId: e }, as(await tokenFor('admin')));
  await content.saveEditionLayout({ editionId: e, layoutToken: now.layoutToken, places: now.pieces.flatMap((x) => (x.place ? [{ ...x.place, size: 1 }] : [])) }, as(await tokenFor('admin')));
  const before = await psql(`SELECT string_agg(item_id || section || position || size, ',' ORDER BY item_id) FROM edition_layout WHERE edition_id = '${uuid(e)}'`);
  await p.getByRole('button', { name: 'Save the layout' }).click();
  await expect(p.getByRole('alert').filter({ hasText: 'Nothing was saved' })).toHaveText('Nothing was saved: someone else changed it since you opened this page. It now shows the layout as it is; make your change again.');
  expect(await psql(`SELECT string_agg(item_id || section || position || size, ',' ORDER BY item_id) FROM edition_layout WHERE edition_id = '${uuid(e)}'`)).toBe(before);
  await editor.context.close();
});

test('a page is added to the pieces printed in every issue', async ({ browser }) => {
  const title = `Our purpose ${marker('s')}`;
  ids['s'] = await published(title, undefined, ContentKind.PAGE);
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${ids['e']}/layout`);
  const add = p.getByRole('group', { name: 'Add a page' });
  await add.getByRole('radio', { name: title }).check();
  await add.getByRole('group', { name: 'Where it goes' }).getByRole('radio', { name: 'Page 1 (the cover)' }).check();
  await p.getByRole('button', { name: 'Save the pieces printed in every issue' }).click();
  await expect(saved(p, 'The pieces printed in every issue are saved.')).toBeVisible();
  await expect(piece(p, title).getByRole('radio', { name: 'Page 1 (the cover)' })).toBeChecked();
  expect(await psql(`SELECT section || ':' || position FROM standing_piece WHERE item_id = '${uuid(ids['s'] as string)}'`)).toBe('cover:1');
  await editor.context.close();
});

test('the freeze copies the layout into the pins; the page is then read only, and a frozen pin\'s layout cannot change (55000)', async ({ browser }) => {
  const e = ids['e'] as string;
  const editor = await person(browser, 'editor');
  const p = editor.page;
  // R5b-2 (A26 S1): the Member at Large signs off the issue as it is, before it is frozen.
  await signOffNow(e);
  await p.goto(`${ISSUES}/${e}/freeze`);
  // COMPOSE C1-6: this issue has no minutes; the Editor ticks "Print without minutes".
  await p.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await p.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(p).toHaveURL(new RegExp(`${ISSUES}/${e}\\?frozen=4$`));
  expect(await psql(`SELECT count(*) FROM edition_item WHERE edition_id = '${uuid(e)}' AND section IS NOT NULL`)).toBe('4');
  expect(await psql(`SELECT section || ':' || position FROM edition_item WHERE edition_id = '${uuid(e)}' AND item_id = '${uuid(ids['first'] as string)}'`)).toBe('front:1');
  expect(await psql(`SELECT section FROM edition_item WHERE edition_id = '${uuid(e)}' AND item_id = '${uuid(ids['s'] as string)}'`)).toBe('cover');
  // The 12-10 next proof on the stack's own database, as the app role: the trigger refuses it.
  const refused = await psql(
    `SET ROLE nwfl; DO $$ BEGIN UPDATE edition_item SET section = 'end' WHERE edition_id = '${uuid(e)}'; RAISE EXCEPTION 'updated'; EXCEPTION WHEN SQLSTATE '55000' THEN RAISE NOTICE 'refused'; END $$; SELECT 'refused-55000';`,
  );
  expect(refused).toBe('refused-55000');
  await p.goto(`${ISSUES}/${e}`);
  await p.getByRole('link', { name: 'See the layout' }).click();
  await expect(p.getByText('This issue is frozen for print. This is its layout as it prints; it cannot be changed now.')).toBeVisible();
  await expect(p.locator('main form')).toHaveCount(0);
  await expect(p.getByRole('button', { name: /Move|Save/ })).toHaveCount(0);
  await accessible(p, `${ISSUES}/${e}/layout`);
  // A post to the frozen page saves nothing, in words.
  const late = await p.request.post(`${ISSUES}/${e}/layout`, { form: { form: 'layout', token: '', move: 'save' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(late.status()).toBe(409);
  expect(await late.text()).toContain('Nothing was saved: this issue is frozen for print, so its layout cannot be changed now.');
  await editor.context.close();
});

// FIX-R2-1 S-2: a page both picked for the issue and printed in every issue sits in both forms; each form's
// labels change that form's radios only (unique element ids per form).
test('a label in "Printed in every issue" changes only that form, for a page also in the issue', async ({ browser }) => {
  const e = await edition('2032-04');
  const title = `Both places ${marker('d')}`;
  const both = await published(title, e, ContentKind.PAGE);
  const opened = await layoutOf(e);
  await content.saveStandingPieces({ standingToken: opened.standingToken, places: [{ itemId: both, section: LayoutSection.BACK, position: 5, size: PieceSize.NORMAL }] }, as(await tokenFor('editor')));
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${e}/layout`);
  const [layoutForm, standingForm] = [p.locator('main form').nth(0), p.locator('main form').nth(1)];
  await standingForm.getByRole('group', { name: title, exact: true }).getByText('Large', { exact: true }).click();
  await expect(standingForm.getByRole('group', { name: title, exact: true }).getByRole('radio', { name: 'Large' })).toBeChecked();
  await expect(layoutForm.getByRole('group', { name: title, exact: true }).getByRole('radio', { name: 'Normal' })).toBeChecked();
  await layoutForm.getByRole('group', { name: title, exact: true }).getByText('Front pages', { exact: true }).click();
  await expect(layoutForm.getByRole('group', { name: title, exact: true }).getByRole('radio', { name: 'Front pages' })).toBeChecked();
  await expect(standingForm.getByRole('group', { name: title, exact: true }).getByRole('radio', { name: 'Back pages' })).toBeChecked();
  expect(await p.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
    return ids.filter((id, i) => ids.indexOf(id) !== i);
  })).toEqual([]);
  await editor.context.close();
  // Frozen, so no issue of this spec is left open: issue-setup.spec.ts starts from one open issue.
  await freezeChecked(e, await tokenFor('editor'));
});

test.afterAll(async () => {
  const opened = await content.getEditionLayout({ editionId: ids['e'] as string }, as(await tokenFor('editor')));
  await content.saveStandingPieces({ standingToken: opened.standingToken, places: [] }, as(await tokenFor('editor')));
});
