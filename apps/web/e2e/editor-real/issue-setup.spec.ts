// PR2a (NEWS-SITE-ISSUE) on the REAL stack (playwright.editor-real.config.ts): putting an issue together.
// Synthetic data only. In order:
//   - the edition picker on the Send page: with one open issue it is preselected, and the piece is sent
//     in it; with two, "Not in an issue yet" is preselected; the old "Newsletter Editor places it" hint
//     is gone;
//   - the Approve page's picker: the approver moves a piece into an issue, and the API audits it
//     (edition_changed);
//   - the issue pages, by role: the public is sent to sign in (303), a plain officer is turned away
//     (403), the Editor and the Admin are admitted (200); "Put together an issue" only for those two;
//   - the freeze: opening its page changes nothing; it states the pinned count and that it cannot be
//     undone; only its own post freezes; without volume and issue nothing is frozen (D4);
//   - the download: a POST, an attachment, never stored, the issue JSON, one export_read row; a GET 405;
//   - the save rule: a bidi override in the text is refused with the officer's message;
//   - accessibility of the new pages and pickers: axe 0, 18 px body text, 44 px targets, no sideways
//     scroll at 360 px, the same controls at 1280 px.
import { execFile } from 'node:child_process';
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, codeOf, content, freezeChecked, signOffNow, tokenFor } from './api';
import { LIST, createItem, marker, person, saveTop, textBox } from './helpers';
import { addDays, centralToday } from '../stand-in';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';

let database = '';
test.beforeAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  database = ((await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { database: string }).database;
  await ctx.dispose();
});

/** One number from the stack's database, read as the superuser inside the throwaway Postgres container. */
function count(sql: string): Promise<number> {
  const pg = new URL(String(process.env['NWFL_TEST_DATABASE_URL']));
  const args = ['exec', '-i', '-e', `PGPASSWORD=${decodeURIComponent(pg.password)}`, String(process.env['NWFL_TEST_PG_CONTAINER'])];
  args.push('psql', '-h', '127.0.0.1', '-U', decodeURIComponent(pg.username), '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-c', sql);
  return new Promise((resolve, reject) => {
    execFile('docker', args, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(Number(stdout.trim()))));
  });
}

const uuid = (id: string) => id.replace(/[^0-9a-f-]/g, '');
/** export_read rows on an edition. */
const auditRows = (action: string, editionId: string) =>
  count(`SELECT count(*) FROM audit_event WHERE action = '${action}' AND subject_kind = 'edition' AND subject_id = '${uuid(editionId)}'`);
/** edition_changed rows on a piece (its version is the subject; the item is named beside it), to this edition. */
const editionChanges = (itemId: string, to: string) =>
  count(`SELECT count(*) FROM audit_event WHERE action = 'edition_changed' AND item_id = '${uuid(itemId)}' AND payload->>'to' = '${uuid(to)}'`);

/** An edition, set up by the Admin on the API (its setup page is not in this unit). */
async function edition(slug: string, numbers: { volume?: number; issueNumber?: number } = { volume: 41, issueNumber: 1 }): Promise<string> {
  const [year, month] = slug.split('-').map(Number) as [number, number];
  const saved = await content.saveEdition(
    {
      edition: {
        slug,
        title: `Issue ${slug}`,
        kind: EditionKind.REGULAR,
        status: EditionStatus.COLLECTING,
        periodStart: { year, month, day: 1 },
        periodEnd: { year, month, day: 28 },
        ...numbers,
      },
    },
    as(await tokenFor('admin')),
  );
  return saved.edition?.id as string;
}

const issue = async (editionId: string, audience = Audience.MEMBERS) => content.getEditionIssue({ editionId, audience }, as(await tokenFor('editor')));

/** A piece by the Treasurer, saved and opened at its Send page. */
async function draftAtSend(page: Page, title: string): Promise<string> {
  const id = await createItem(page, title);
  await textBox(page).fill(`Made-up text for ${title}.`);
  await saveTop(page).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await page.goto(`/officer-area/news/${id}/preview`);
  return id;
}

const picker = (page: Page) => page.getByRole('group', { name: 'Which issue of the newsletter' });

/** axe at the site's own tags; the page scrolled to its end, as e2e/a11y.spec.ts does. */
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
    controls.push(found.map((c) => c.name));
  }
  expect(controls[0], `${path}: the same controls at 360 and 1280`).toEqual(controls[1]);
}

const ids: Record<string, string> = {};

test('the Send page preselects the one open issue and sends the piece in it; with two, none is preselected', async ({ browser }) => {
  ids['x'] = await edition('2031-02');
  const treasurer = await person(browser, 'treasurer');
  const t = treasurer.page;

  const one = `Picked piece ${marker('p')}`;
  ids['one'] = await draftAtSend(t, one);
  await expect(t.getByText('The Newsletter Editor places it')).toHaveCount(0);
  await expect(picker(t).getByRole('radio', { name: 'Issue 2031-02 (Volume 41, Issue 1)' })).toBeChecked();
  await expect(picker(t).getByRole('radio', { name: 'Not in an issue yet' })).not.toBeChecked();
  await t.getByRole('button', { name: 'Send for approval' }).click();
  await expect(t).toHaveURL(`${EDITOR_REAL.siteUrl}${LIST}?sent=1`);
  // The API has it in X, waiting for approval.
  expect((await issue(ids['x'])).pending.map((i) => i.id)).toContain(ids['one']);

  ids['y'] = await edition('2031-04', { volume: 41, issueNumber: 2 });
  const two = `Unplaced piece ${marker('u')}`;
  ids['two'] = await draftAtSend(t, two);
  await expect(picker(t).getByRole('radio', { name: 'Not in an issue yet' })).toBeChecked();
  await expect(picker(t).getByRole('radio')).toHaveCount(3);
  await t.getByRole('button', { name: 'Send for approval' }).click();
  await expect(t).toHaveURL(`${EDITOR_REAL.siteUrl}${LIST}?sent=1`);
  const x = await issue(ids['x']);
  expect(x.unplaced.map((i) => i.id)).toContain(ids['two']);
  expect(x.pending.map((i) => i.id)).not.toContain(ids['two']);

  // A forged edition id is refused by the page, with the problem named; nothing is sent.
  const three = `Forged piece ${marker('f')}`;
  ids['three'] = await draftAtSend(t, three);
  const forged = await t.request.post(`/officer-area/news/${ids['three']}/preview`, {
    form: { website: 'yes', newsletter: 'yes', edition: 'e0000000-0000-4000-8000-0000000000ff' },
    headers: { Origin: EDITOR_REAL.siteUrl },
    maxRedirects: 0,
  });
  expect(forged.status()).toBe(400);
  expect(await forged.text()).toContain('Choose an issue from the list.');
  await accessible(t, `/officer-area/news/${ids['three']}/preview`);
  await treasurer.context.close();
});

test('the Approve page moves a piece into an issue, and the API audits the change', async ({ browser }) => {
  const president = await person(browser, 'officer');
  const p = president.page;
  await p.goto(`/officer-area/approvals/${ids['two']}`);
  // Sent in no issue: "Not in an issue yet" is offered and, with two open, preselected.
  await expect(picker(p).getByRole('radio', { name: 'Not in an issue yet' })).toBeChecked();
  await accessible(p, `/officer-area/approvals/${ids['two']}`);
  expect(await editionChanges(ids['two'] as string, ids['y'] as string)).toBe(0);
  // A forged issue id is refused by the page, with the problem named; nothing is approved.
  const seen = (await content.getWorkingItem({ itemId: ids['two'] as string }, as(await tokenFor('officer')))).item?.working?.contentHash as Uint8Array;
  const forged = await p.request.post(`/officer-area/approvals/${ids['two']}`, {
    form: { step: 'approve', hash: Buffer.from(seen).toString('hex'), edition: 'e0000000-0000-4000-8000-0000000000ff' },
    headers: { Origin: EDITOR_REAL.siteUrl },
    maxRedirects: 0,
  });
  expect(forged.status()).toBe(400);
  expect(await forged.text()).toContain('Choose an issue from the list.');
  expect((await content.getWorkingItem({ itemId: ids['two'] as string }, as(await tokenFor('officer')))).item?.working?.editionId).toBe('');
  await picker(p).getByRole('radio', { name: 'Issue 2031-04 (Volume 41, Issue 2)' }).check();
  await p.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(p).toHaveURL(new RegExp(`/officer-area/approvals/${ids['two']}\\?done=approved$`));
  expect(await editionChanges(ids['two'] as string, ids['y'] as string)).toBe(1);
  expect((await issue(ids['y'] as string)).pending.map((i) => i.id)).toContain(ids['two']);
  expect((await issue(ids['x'] as string)).unplaced.map((i) => i.id)).not.toContain(ids['two']);

  // The piece sent in X: approved as it is (its issue preselected, no "Not in an issue yet"), then published.
  await p.goto(`/officer-area/approvals/${ids['one']}`);
  await expect(picker(p).getByRole('radio', { name: 'Issue 2031-02 (Volume 41, Issue 1)' })).toBeChecked();
  await expect(picker(p).getByRole('radio', { name: 'Not in an issue yet' })).toHaveCount(0);
  await p.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(p).toHaveURL(new RegExp(`\\?done=approved$`));
  expect(await count(`SELECT count(*) FROM audit_event WHERE action = 'edition_changed' AND item_id = '${uuid(ids['one'] as string)}'`)).toBe(0);
  await president.context.close();
  const hash = (await content.getWorkingItem({ itemId: ids['one'] as string }, as(await tokenFor('webmaster')))).item?.working?.contentHash as Uint8Array;
  await content.publish({ itemId: ids['one'] as string, contentHash: hash }, as(await tokenFor('webmaster')));
  expect((await issue(ids['x'] as string)).items.map((i) => i.itemId)).toEqual([ids['one']]);
});

test('the issue pages: 303 for the public, 403 for a plain officer, 200 for the Editor and the Admin', async ({ browser, playwright }) => {
  const x = ids['x'] as string;
  const pages = [ISSUES, `${ISSUES}/${x}`, `${ISSUES}/${x}/freeze`];
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  for (const path of pages) {
    const res = await anon.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(303);
    expect(res.headers()['location'], path).toMatch(/^\/sign-in\?return=/);
  }
  const anonDownload = await anon.post(`${ISSUES}/${x}/download`, { form: { copy: 'public' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(anonDownload.status()).toBe(303);
  await anon.dispose();

  for (const [login, status, linked] of [
    ['treasurer', 403, false],
    ['webmaster', 403, false],
    ['editor', 200, true],
    ['admin', 200, true],
  ] as const) {
    const who = await person(browser, login);
    for (const path of pages) expect((await who.page.request.get(path, { maxRedirects: 0 })).status(), `${login} ${path}`).toBe(status);
    await who.page.goto('/officer-area');
    await expect(who.page.getByRole('link', { name: 'Put together an issue' }), login).toHaveCount(linked ? 1 : 0);
    if (status === 403) {
      const res = await who.page.request.post(`${ISSUES}/${x}/download`, { form: { copy: 'public' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
      expect(res.status(), `${login} download`).toBe(403);
      expect(res.headers()['content-disposition'], `${login} download`).toBeUndefined();
    }
    await who.context.close();
  }
});

test('the issue page and the freeze: opening the confirm page changes nothing; only its post freezes; D4 refuses one without numbers', async ({ browser }) => {
  const x = ids['x'] as string;
  const editor = await person(browser, 'editor');
  const e = editor.page;
  await e.goto('/officer-area');
  await e.getByRole('link', { name: 'Put together an issue' }).click();
  await expect(e).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}`);
  await e.getByRole('link', { name: 'Issue 2031-02 (Volume 41, Issue 1)' }).click();
  await expect(e.getByRole('region', { name: 'In this issue, in print order' })).toContainText('Picked piece');
  await accessible(e, ISSUES);
  await accessible(e, `${ISSUES}/${x}`);

  // FIX-PR2A-1 (N2): a piece picked for X, approved but not published: the confirm page names it before the freeze.
  const treasurer = await person(browser, 'treasurer');
  const left = `Announcement of the summer lunch ${marker('l')}`;
  const leftId = await draftAtSend(treasurer.page, left);
  await picker(treasurer.page).getByRole('radio', { name: 'Issue 2031-02 (Volume 41, Issue 1)' }).check();
  await treasurer.page.getByRole('button', { name: 'Send for approval' }).click();
  await expect(treasurer.page).toHaveURL(`${EDITOR_REAL.siteUrl}${LIST}?sent=1`);
  await treasurer.context.close();
  const approver = as(await tokenFor('officer'));
  const leftHash = (await content.getWorkingItem({ itemId: leftId }, approver)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: leftId, contentHash: leftHash }, approver);

  // GET the confirm page, twice: still open, nothing pinned.
  await e.goto(`${ISSUES}/${x}/freeze`);
  const confirm = e.getByRole('note').filter({ hasText: 'This cannot be undone.' });
  await expect(confirm).toContainText('1 piece will be pinned in this issue');
  const leftOut = e.getByRole('note').filter({ has: e.getByRole('heading', { name: 'Left out of this issue' }) });
  await expect(leftOut).toContainText('1 piece picked for this issue is not published yet. The freeze leaves it out');
  await expect(leftOut.getByRole('listitem')).toHaveText([`${left} (approved, not published yet)`]);
  // Said before the button, in the page's own body text size.
  expect(await leftOut.evaluate((el, button) => Boolean(el.compareDocumentPosition(button as Node) & Node.DOCUMENT_POSITION_FOLLOWING), await e.getByRole('button', { name: 'Freeze for print' }).elementHandle())).toBe(true);
  expect(await leftOut.locator('li').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(18);
  await e.reload();
  expect((await issue(x)).edition?.status).toBe(EditionStatus.COLLECTING);
  expect(await count(`SELECT count(*) FROM edition_item WHERE edition_id = '${x}'`)).toBe(0);
  await accessible(e, `${ISSUES}/${x}/freeze`);
  // A cross-site post freezes nothing (Astro's origin check).
  const crossSite = await e.request.post(`${ISSUES}/${x}/freeze`, { form: { confirm: 'yes' }, headers: { Origin: 'https://evil.example' }, maxRedirects: 0 });
  expect(crossSite.status()).toBe(403);
  // A post without the confirm field freezes nothing.
  const bare = await e.request.post(`${ISSUES}/${x}/freeze`, { form: {}, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(bare.status()).toBe(400);
  expect((await issue(x)).edition?.status).toBe(EditionStatus.COLLECTING);

  // R5b-2 (A26 S1): the Member at Large signs off the issue as it is, before it is frozen.
  await signOffNow(x);
  // COMPOSE C1-6: this issue has no minutes; the Editor ticks "Print without minutes".
  await e.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await e.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(e).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}/${x}?frozen=1`);
  await expect(e.getByRole('status')).toHaveText('Frozen for print: 1 piece is pinned in it. It cannot be changed now.');
  expect((await issue(x)).edition?.status).toBe(EditionStatus.PROOF);
  expect(await count(`SELECT count(*) FROM edition_item WHERE edition_id = '${x}' AND item_id = '${ids['one']}'`)).toBe(1);
  // The piece picked into X is pinned by the freeze; the one named as left out is not, and cannot be published in X now.
  expect((await issue(x)).items.map((i) => i.itemId)).toEqual([ids['one']]);
  expect(await count(`SELECT count(*) FROM edition_item WHERE item_id = '${uuid(leftId)}'`)).toBe(0);
  const webmaster = as(await tokenFor('webmaster'));
  const cleared = (await content.getWorkingItem({ itemId: leftId }, webmaster)).item?.working?.contentHash as Uint8Array;
  expect(await codeOf(() => content.publish({ itemId: leftId, contentHash: cleared }, webmaster))).toBe('FailedPrecondition');

  // D4: an issue without its volume and issue number is not frozen, even by a forged post.
  const z = await edition('2031-06', {});
  await e.goto(`${ISSUES}/${z}/freeze`);
  await expect(e.getByRole('note')).toContainText('Set the volume and issue number before it is frozen.');
  await expect(e.getByRole('button', { name: 'Freeze for print' })).toHaveCount(0);
  const forced = await e.request.post(`${ISSUES}/${z}/freeze`, { form: { confirm: 'yes' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(forced.status()).toBe(409);
  expect(await forced.text()).toContain('Nothing was frozen: set the volume and issue number before the edition is frozen.');
  expect((await issue(z)).edition?.status).toBe(EditionStatus.COLLECTING);
  expect(await count(`SELECT count(*) FROM edition_item WHERE edition_id = '${z}'`)).toBe(0);
  ids['z'] = z;
  await editor.context.close();
});

test('the download: a POST gives the issue JSON as an attachment, never stored, with one export_read row; a GET is 405', async ({ browser }) => {
  const x = ids['x'] as string;
  const editor = await person(browser, 'editor');
  const e = editor.page;
  const get = await e.request.get(`${ISSUES}/${x}/download`, { maxRedirects: 0 });
  expect(get.status()).toBe(405);
  expect(get.headers()['allow']).toBe('POST');

  await e.goto(`${ISSUES}/${x}`);
  const before = await auditRows('export_read', x);
  const [download] = await Promise.all([e.waitForEvent('download'), e.getByRole('button', { name: 'Download the members copy' }).click()]);
  expect(download.suggestedFilename()).toBe('issue-2031-02-members.json');
  expect(await auditRows('export_read', x)).toBe(before + 1);

  const res = await e.request.post(`${ISSUES}/${x}/download`, { form: { copy: 'public' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('application/json; charset=utf-8');
  expect(res.headers()['content-disposition']).toBe('attachment; filename="issue-2031-02-public.json"');
  expect(res.headers()['cache-control']).toBe('private, no-store');
  const body = await res.text();
  expect(await auditRows('export_read', x)).toBe(before + 2);
  expect(body).toBe((await issue(x, Audience.PUBLIC)).contentJson);
  expect((JSON.parse(body) as { audience: string }).audience).toBe('public');
  await editor.context.close();
});

test('the save rule: a bidi override in the text is refused, with a message the officer can act on', async ({ browser }) => {
  const treasurer = await person(browser, 'treasurer');
  const t = treasurer.page;
  const id = await createItem(t, `Hidden text ${marker('h')}`);
  await textBox(t).fill('First line.\nSecond \u202Eline.');
  await saveTop(t).click();
  await expect(t.getByRole('alert').or(t.getByRole('status')).filter({ hasText: 'Nothing was saved' })).toHaveText(
    'Nothing was saved: The text has a hidden character on line 2 (U+202E) that cannot be saved. Delete it, or type that part again by hand.',
  );
  const item = (await content.getWorkingItem({ itemId: id }, as(await tokenFor('treasurer')))).item;
  expect(item?.working?.bodyMarkup).not.toContain('\u202E');
  await treasurer.context.close();
});

test("the save rule on an event (FIX-PR2A-1): a bidi override in its calendar note is refused with the officer's message, the text kept", async ({ browser }) => {
  const { context, page } = await person(browser, 'officer');
  const title = `Games night ${marker('g')}`;
  await page.goto('/officer-area/events/new');
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Date', { exact: true }).fill(addDays(centralToday(), 30));
  await page.getByLabel('Start time, in Central time').fill('19:00');
  await page.getByRole('radio', { name: 'Sample Bistro' }).check();
  await page.getByRole('radio', { name: 'Everyone' }).check();
  await page.getByLabel('Note shown on the calendar').fill('Bring \u202Edice');
  await page.getByRole('button', { name: 'Add the event' }).click();
  await expect(page).toHaveURL(/\/officer-area\/events\/new\?form=[0-9a-f-]{36}$/);
  await expect(page.getByText('Nothing was saved: The note shown on the calendar has a hidden character in it (U+202E) that cannot be saved.')).toBeVisible();
  await expect(page.getByLabel('Title')).toHaveValue(title);
  // Nothing was written: the public calendar feed has no such event.
  expect(await (await page.request.get('/calendar.ics')).text()).not.toContain(title);
  await context.close();
});

test.afterAll(async () => {
  // Leave no issue open for the specs after this one: the Send page preselects an only open issue.
  const admin = as(await tokenFor('admin'));
  for (const key of ['y', 'z']) {
    const id = ids[key];
    if (id === undefined) continue;
    const e = (await content.getEditionIssue({ editionId: id, audience: Audience.MEMBERS }, admin)).edition;
    if (e === undefined || e.status === EditionStatus.PROOF) continue;
    await content.saveEdition({ edition: { ...e, volume: e.volume || 41, issueNumber: e.issueNumber || 9 } }, admin);
    await freezeChecked(id, await tokenFor('admin'));
  }
});
