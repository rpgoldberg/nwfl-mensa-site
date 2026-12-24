// NEWS-RENDER R5b-2 (A26) on the REAL stack (playwright.editor-real.config.ts): the Member at Large's sign-off and
// Publish, end to end through the site's own pages, with made-up people (e2e/idp.mjs: 'two-seats' holds the Member
// at Large's seat). Synthetic data only. In order:
//   - the Editor opens the sign page, asks for a sign-off, and records that the Member at Large was told;
//   - the officer home tells the Member at Large the issue waits for their sign-off (screenshot);
//   - the Member at Large reads the sign page at 360 px (screenshot), opens the members copy in the reader, signs off
//     through the confirm step that names the issue and both short hashes;
//   - the Editor freezes it; both finals are stored; the Webmaster publishes it on the publish page;
//   - the public issue reads signed out in the site's reader (screenshot); the members final is a member's only;
//   - a second issue: the Member at Large sends it back, the Editor asks again for the same pair, and a later turn
//     (an officer, 200 h after "told") is refused for that pair (screenshot of the message);
//   - the sign page and the publish page are accessible: axe 0 at 360 and 1280 px;
//   - fix round 1 (N-14): send back, sign and publish each work with script off, and each refuses a cross-site POST.
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { ContentKind, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { answerEveryLink, as, content, tokenFor } from './api';
import { marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';

let database = '';
let treasurerOffice = '';
let shots = '';
const ids: Record<string, string> = {};

test.beforeAll(async ({ playwright }, testInfo) => {
  const ctx = await playwright.request.newContext();
  const fixture = (await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { database: string; ids: Record<string, string> };
  database = fixture.database;
  treasurerOffice = fixture.ids['treasurer'] as string;
  await ctx.dispose();
  shots = process.env['R5B2_SHOT_DIR'] ?? testInfo.outputDir;
  mkdirSync(shots, { recursive: true });
});

/** One value from the stack's database, run as the superuser inside the throwaway Postgres container. */
function psql(sql: string): Promise<string> {
  const pg = new URL(String(process.env['NWFL_TEST_DATABASE_URL']));
  const args = ['exec', '-i', '-e', `PGPASSWORD=${decodeURIComponent(pg.password)}`, String(process.env['NWFL_TEST_PG_CONTAINER'])];
  args.push('psql', '-h', '127.0.0.1', '-U', decodeURIComponent(pg.username), '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-c', sql);
  return new Promise((resolve, reject) => {
    execFile('docker', args, (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim())));
  });
}
const uuid = (id: string) => id.replace(/[^0-9a-f-]/g, '');

async function edition(slug: string, volume: number): Promise<string> {
  const [year, month] = slug.split('-').map(Number) as [number, number];
  const saved = await content.saveEdition(
    {
      edition: { slug, title: `Made-up Issue ${slug}`, kind: EditionKind.REGULAR, status: EditionStatus.COLLECTING, periodStart: { year, month, day: 1 }, periodEnd: { year, month, day: 28 }, volume, issueNumber: 1 },
    },
    as(await tokenFor('admin')),
  );
  return saved.edition?.id as string;
}

/** A published piece by the Treasurer in the edition. */
async function piece(title: string, body: string, editionId: string): Promise<void> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: treasurerOffice, slug: marker('sign-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: body }, t);
  await content.markReady({ itemId: id, editionId, targets: { website: true, newsletter: true, email: false } }, t);
  // No link checker runs on this stack: a reviewer answers any link the piece lists (as the other specs do).
  await answerEveryLink(id);
  const p = as(await tokenFor('officer'));
  const hash = (await content.getWorkingItem({ itemId: id }, p)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: id, contentHash: hash }, p);
  await content.publish({ itemId: id, contentHash: hash }, as(await tokenFor('webmaster')));
}

async function accessible(p: Page, url: string): Promise<void> {
  expect.soft(await largestText(p, url)).toEqual([]);
  for (const width of [360, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    await p.goto(url);
    const results = await new AxeBuilder({ page: p }).withTags(TAGS).analyze();
    expect(results.violations.map((v) => v.id), `${url} at ${width}`).toEqual([]);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${url} at ${width}: no sideways scroll`).toBe(true);
  }
}

/** Reloads `url` until `ready` is visible (or 90 s). */
async function until(p: Page, url: string, ready: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 90; tries++) {
    await p.goto(url);
    if (await ready()) return;
    await p.waitForTimeout(1000);
  }
}

test('the Editor asks for a sign-off and records that the Member at Large was told', async ({ browser }) => {
  ids['e'] = await edition('2038-02', 49);
  await piece('Made-up notes from the lake', `${marker('SignedPiece')} stays in the issue.`, ids['e']);
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.goto(`${ISSUES}/${ids['e']}`);
  await p.getByRole('region', { name: 'Sign-off' }).getByRole('link', { name: 'Sign-off' }).click();
  await expect(p).toHaveURL(`${EDITOR_REAL.siteUrl}${ISSUES}/${ids['e']}/sign`);
  await expect(p.getByRole('status').first()).toHaveText('No sign-off has been asked for yet.');
  await p.getByRole('button', { name: 'Ask for a sign-off' }).click();
  await expect(p.getByRole('status').first()).toContainText('The sign-off was asked for.');
  await p.getByRole('radio', { name: 'by phone' }).check();
  await p.getByRole('button', { name: 'Record it' }).click();
  await expect(p.getByRole('status').first()).toHaveText('Recorded: the Member at Large was told.');
  await expect(p.getByText('The President: may sign from')).toBeVisible();
  expect(await psql(`SELECT status || ':' || notified_how FROM signoff_request WHERE edition_id = '${uuid(ids['e'] ?? '')}'`)).toBe('open:phone');
  await editor.context.close();
});

test('the Member at Large sees the issue waiting, reads it, and signs it off through the confirm step', async ({ browser }) => {
  const mal = await person(browser, 'two-seats');
  const p = mal.page;
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto('/officer-area');
  const line = p.getByRole('region', { name: 'Sign-off' }).getByRole('link', { name: /Made-up Issue 2038-02 .* waits for your sign-off\./ });
  await expect(line).toBeVisible();
  await p.getByRole('region', { name: 'Sign-off' }).screenshot({ path: path.join(shots, 'officer-home-waits-for-signoff.png') });
  await line.click();
  await until(p, `${ISSUES}/${ids['e']}/sign`, () => p.getByRole('link', { name: 'Read the members copy' }).isVisible());
  await p.setViewportSize({ width: 360, height: 900 });
  await p.screenshot({ path: path.join(shots, 'sign-page-360.png'), fullPage: true });
  await p.getByRole('link', { name: 'Read the members copy' }).click();
  await expect(p.getByRole('region', { name: 'Pages of the issue' }).locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await p.goto(`${ISSUES}/${ids['e']}/sign`);
  const members = (await p.locator('dd code').first().textContent())?.trim() ?? '';
  expect(members).toMatch(/^[0-9a-f]{12}$/);
  await p.getByRole('button', { name: 'Sign off', exact: true }).click();
  await expect(p.getByRole('heading', { name: 'Sign off this issue?' })).toBeVisible();
  await expect(p.getByText('Made-up Issue 2038-02 (Volume 49, Issue 1)').first()).toBeVisible();
  await expect(p.getByText(members, { exact: true })).toBeVisible();
  await p.screenshot({ path: path.join(shots, 'sign-confirm-360.png'), fullPage: true });
  await p.getByRole('button', { name: 'Yes, sign it off' }).click();
  await expect(p.getByRole('status').first()).toHaveText('You signed off this issue. The Editor can freeze it now.');
  expect(await psql(`SELECT decision || ':' || tier || ':' || reason FROM signoff_decision d JOIN signoff_request r ON r.id = d.request_id WHERE r.edition_id = '${uuid(ids['e'] ?? '')}'`)).toBe('signed:1:holder');
  await mal.context.close();
});

test('the Editor freezes it, both finals are stored, and the Webmaster publishes it', async ({ browser }) => {
  const editor = await person(browser, 'editor');
  await editor.page.goto(`${ISSUES}/${ids['e']}/freeze`);
  // COMPOSE C1-6: this issue has no minutes; the Editor ticks "Print without minutes".
  await editor.page.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await editor.page.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(editor.page).toHaveURL(new RegExp(`${ISSUES}/${ids['e']}\\?frozen=`));
  await editor.context.close();

  const web = await person(browser, 'webmaster');
  const p = web.page;
  await p.setViewportSize({ width: 1280, height: 900 });
  await until(p, `${ISSUES}/${ids['e']}/publish`, () => p.getByRole('button', { name: 'Publish this issue' }).isVisible());
  await expect(p.getByText('Signed off by the Member at Large')).toBeVisible();
  await p.getByRole('button', { name: 'Publish this issue' }).click();
  await expect(p.getByRole('status').first()).toHaveText('Published. The issue is on the site now.');
  const href = (await p.getByRole('link', { name: 'Read the published issue' }).getAttribute('href')) as string;
  expect(href).toMatch(/^\/read\/[0-9a-f-]{36}$/);
  ids['read'] = href;
  ids['members'] = await psql(`SELECT members_pdf_file_id FROM edition WHERE id = '${uuid(ids['e'] ?? '')}'`);
  expect(await psql(`SELECT status FROM edition WHERE id = '${uuid(ids['e'] ?? '')}'`)).toBe('published');
  await web.context.close();
});

test('the published issue reads signed out in the site’s reader; the members final is a member’s only', async ({ browser }) => {
  const visitor = await browser.newContext();
  const p = await visitor.newPage();
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto(ids['read'] as string);
  await expect(p.getByRole('heading', { level: 1 })).toHaveText('Read the newsletter');
  await expect(p.getByRole('region', { name: 'Pages of the issue' }).locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await p.screenshot({ path: path.join(shots, 'published-reader-signed-out.png') });
  expect((await p.request.get(`/documents/${ids['members']}.pdf`)).status()).toBe(404);
  await visitor.close();
  const member = await person(browser, 'member');
  expect((await member.page.request.get(`/documents/${ids['members']}.pdf`)).status()).toBe(200);
  await member.context.close();
});

test('a send-back: asked again for the same issue, a later turn is refused for that pair', async ({ browser }) => {
  ids['b'] = await edition('2038-04', 50);
  await piece('Made-up notes sent back', `${marker('SentBack')} has the wrong date.`, ids['b']);
  const editor = await person(browser, 'editor');
  await editor.page.goto(`${ISSUES}/${ids['b']}/sign`);
  await editor.page.getByRole('button', { name: 'Ask for a sign-off' }).click();
  await expect(editor.page.getByRole('status').first()).toContainText('The sign-off was asked for.');

  const mal = await person(browser, 'two-seats');
  await until(mal.page, `${ISSUES}/${ids['b']}/sign`, () => mal.page.getByRole('link', { name: 'Read the members copy' }).isVisible());
  await mal.page.getByRole('textbox', { name: 'What should change (needed to send it back)' }).fill('Made-up: page 2 has the wrong date.');
  await mal.page.getByRole('button', { name: 'Send back' }).click();
  await expect(mal.page.getByRole('heading', { name: 'Send this issue back?' })).toBeVisible();
  await mal.page.getByRole('button', { name: 'Yes, send it back' }).click();
  await expect(mal.page.getByRole('status').first()).toHaveText('You sent this issue back with your note. The Editor will change it and ask again.');
  await mal.context.close();

  // The Editor asks again for the same issue, records "told", and 200 hours pass (moved back in the database).
  await editor.page.goto(`${ISSUES}/${ids['b']}/sign`);
  await expect(editor.page.getByText('Made-up: page 2 has the wrong date.')).toBeVisible();
  await editor.page.getByRole('button', { name: 'Ask for a sign-off' }).click();
  await editor.page.getByRole('radio', { name: 'by email' }).check();
  await editor.page.getByRole('button', { name: 'Record it' }).click();
  await editor.context.close();
  await psql(`UPDATE signoff_request SET requested_at = now() - interval '201 hours', notified_at = now() - interval '200 hours' WHERE edition_id = '${uuid(ids['b'] ?? '')}' AND status = 'open'`);

  const officer = await person(browser, 'webmaster');
  const p = officer.page;
  await p.setViewportSize({ width: 360, height: 900 });
  await p.goto(`${ISSUES}/${ids['b']}/sign`);
  await expect(p.getByText('Another officer: cannot sign this issue as it is (an earlier signer sent it back).')).toBeVisible();
  const refused = p.getByText('An earlier signer sent this issue back as it is, so your turn cannot sign it.');
  await expect(refused).toBeVisible();
  await expect(p.getByRole('button', { name: 'Sign off', exact: true })).toHaveCount(0);
  await p.screenshot({ path: path.join(shots, 'later-turn-refused-360.png'), fullPage: true });
  // The API refuses it too, whatever the page shows.
  const requestId = await psql(`SELECT id FROM signoff_request WHERE edition_id = '${uuid(ids['b'] ?? '')}' AND status = 'open'`);
  const pair = await psql(`SELECT encode(members_input_sha256, 'hex') || ' ' || encode(public_input_sha256, 'hex') FROM signoff_request WHERE id = '${requestId}'`);
  const [membersInputSha256 = '', publicInputSha256 = ''] = pair.split(' ');
  const answer = await content.signOffEdition({ requestId, membersInputSha256, publicInputSha256 }, as(await tokenFor('webmaster'))).then(
    () => 'signed',
    (error: Error) => error.message,
  );
  expect(answer).toMatch(/sent this issue back/);
  await officer.context.close();
});

/** The signed-in person again in a context with script off (the same session cookie). */
async function noScript(browser: Browser, login: string): Promise<{ context: BrowserContext; page: Page }> {
  const signedIn = await person(browser, login);
  const state = await signedIn.context.storageState();
  await signedIn.context.close();
  const context = await browser.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true, javaScriptEnabled: false, storageState: state });
  return { context, page: await context.newPage() };
}
const ELSEWHERE = 'https://elsewhere.example';

test('send back, sign and publish each work with script off and refuse a cross-site POST (N-14)', async ({ browser }) => {
  ids['n'] = await edition('2038-06', 51);
  await piece('Made-up notes with no script', `${marker('NoScript')} reads the same.`, ids['n']);
  const e = uuid(ids['n'] ?? '');
  const ask = async () => {
    const editor = await person(browser, 'editor');
    await editor.page.goto(`${ISSUES}/${ids['n']}/sign`);
    await editor.page.getByRole('button', { name: 'Ask for a sign-off' }).click();
    await expect(editor.page.getByRole('status').first()).toContainText('The sign-off was asked for.');
    // RS-1: a decision waits for both sign-off copies.
    await until(editor.page, `${ISSUES}/${ids['n']}/sign`, () => editor.page.getByRole('link', { name: 'Read the members copy' }).isVisible());
    await editor.context.close();
  };
  const open = async () => {
    const row = await psql(`SELECT id || ' ' || encode(members_input_sha256, 'hex') || ' ' || encode(public_input_sha256, 'hex') FROM signoff_request WHERE edition_id = '${e}' AND status = 'open'`);
    const [request = '', members_hash = '', public_hash = ''] = row.split(' ');
    return { request, members_hash, public_hash };
  };
  await ask();
  const mal = await noScript(browser, 'two-seats');
  const p = mal.page;
  const signPath = `${ISSUES}/${ids['n']}/sign`;

  // Send back: refused cross-site (nothing decided), then done with script off.
  const forged = await p.request.post(signPath, { form: { step: 'back', ...(await open()), note: 'Made-up forged note' }, headers: { Origin: ELSEWHERE }, maxRedirects: 0 });
  expect(forged.status()).toBe(403);
  expect(await psql(`SELECT count(*) FROM signoff_decision d JOIN signoff_request r ON r.id = d.request_id WHERE r.edition_id = '${e}'`)).toBe('0');
  await p.goto(signPath);
  await p.getByRole('textbox', { name: 'What should change (needed to send it back)' }).fill('Made-up: no script, one change.');
  await p.getByRole('button', { name: 'Send back' }).click();
  await p.getByRole('button', { name: 'Yes, send it back' }).click();
  await expect(p.getByRole('status').first()).toHaveText('You sent this issue back with your note. The Editor will change it and ask again.');

  // Sign: asked again; refused cross-site, then signed with script off.
  await ask();
  const again = await p.request.post(signPath, { form: { step: 'sign', ...(await open()) }, headers: { Origin: ELSEWHERE }, maxRedirects: 0 });
  expect(again.status()).toBe(403);
  expect(await psql(`SELECT status FROM signoff_request WHERE edition_id = '${e}' ORDER BY seq DESC LIMIT 1`)).toBe('open');
  await p.goto(signPath);
  await p.getByRole('button', { name: 'Sign off', exact: true }).click();
  await p.getByRole('button', { name: 'Yes, sign it off' }).click();
  await expect(p.getByRole('status').first()).toHaveText('You signed off this issue. The Editor can freeze it now.');
  await mal.context.close();

  const editor = await person(browser, 'editor');
  await editor.page.goto(`${ISSUES}/${ids['n']}/freeze`);
  // COMPOSE C1-6: this issue has no minutes; the Editor ticks "Print without minutes".
  await editor.page.getByRole('checkbox', { name: 'Print without minutes' }).check();
  await editor.page.getByRole('button', { name: 'Freeze for print' }).click();
  await expect(editor.page).toHaveURL(new RegExp(`${ISSUES}/${ids['n']}\\?frozen=`));
  await editor.context.close();

  // Publish: refused cross-site, then published with script off.
  const web = await noScript(browser, 'webmaster');
  const publishPath = `${ISSUES}/${ids['n']}/publish`;
  await until(web.page, publishPath, () => web.page.getByRole('button', { name: 'Publish this issue' }).isVisible());
  const crossSite = await web.page.request.post(publishPath, { form: { confirm: 'yes' }, headers: { Origin: ELSEWHERE }, maxRedirects: 0 });
  expect(crossSite.status()).toBe(403);
  expect(await psql(`SELECT status FROM edition WHERE id = '${e}'`)).toBe('proof');
  await web.page.getByRole('button', { name: 'Publish this issue' }).click();
  await expect(web.page.getByRole('status').first()).toHaveText('Published. The issue is on the site now.');
  expect(await psql(`SELECT status FROM edition WHERE id = '${e}'`)).toBe('published');
  await web.context.close();
});

test('the sign page, the copy to read there and the publish page are accessible at 360 and 1280 px', async ({ browser }) => {
  const mal = await person(browser, 'two-seats');
  await accessible(mal.page, `${ISSUES}/${ids['b']}/sign`);
  const copy = (await mal.page.getByRole('link', { name: 'Read the members copy' }).getAttribute('href')) as string;
  expect(copy).toMatch(new RegExp(`^${ISSUES}/${ids['b']}/sign/[0-9a-f-]{36}$`));
  await accessible(mal.page, copy);
  // It was the copy itself, not a page it led on to.
  await expect(mal.page).toHaveURL(`${EDITOR_REAL.siteUrl}${copy}`);
  await expect(mal.page.getByRole('region', { name: 'Pages of the issue' }).locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await mal.context.close();
  const web = await person(browser, 'webmaster');
  await accessible(web.page, `${ISSUES}/${ids['e']}/publish`);
  await web.context.close();
  const editor = await person(browser, 'editor');
  await accessible(editor.page, `${ISSUES}/${ids['b']}/sign`);
  await editor.context.close();
});
