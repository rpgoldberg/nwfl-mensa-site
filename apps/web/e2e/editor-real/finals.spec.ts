// NEWS-RENDER R5b-1 on the REAL stack (playwright.editor-real.config.ts): the stored final PDFs. The stack runs the
// render job as the worker's role (the real Typst when NWFL_TYPST names it, else a stand-in PDF; /fixture says which),
// every final through the PDF gate's text check in its capped child, and the API keeps the finals current every
// second. Synthetic data only. In order:
//   - an issue with two published pieces is frozen; on the issue page the Editor sees "Final PDFs", waits until both
//     are ready, and opens each in the site's reader (screenshots: the 12-18 next proof);
//   - a piece is taken down: the issue page says both finals are being made again (screenshot), then shows the new
//     ones ready, and the new members final opens in the reader without the piece (screenshot);
//   - a plain officer is turned away from a final's page and PDF (403); the public is sent to sign in (303);
//   - the issue page with its finals is accessible: axe 0 at 360 and 1280 px.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { ContentKind, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, tokenFor } from './api';
import { UUID, marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjs: Promise<PdfJs> | undefined;

/** Every page's text as pdf.js reads it, spaces dropped. */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const { getDocument } = await (pdfjs ??= import('pdfjs-dist/legacy/build/pdf.mjs'));
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0, disableFontFace: true });
  try {
    const doc = await task.promise;
    const parts: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) parts.push((await (await doc.getPage(n)).getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join(''));
    return parts.join('').replace(/\s+/g, '');
  } finally {
    await task.destroy();
  }
}

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';
const FINAL_LINK = new RegExp(`${ISSUES}/(${UUID})/proof/(${UUID})$`);

let treasurerOffice = '';
let renderer = '';
let shots = '';
const ids: Record<string, string> = {};
const canary = { kept: marker('FinalKeptPiece'), taken: marker('FinalTakenDownPiece') };

test.beforeAll(async ({ playwright }, testInfo) => {
  const ctx = await playwright.request.newContext();
  const fixture = (await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { ids: Record<string, string>; renderer: string };
  treasurerOffice = fixture.ids['treasurer'] as string;
  renderer = fixture.renderer;
  await ctx.dispose();
  shots = process.env['R5B1_SHOT_DIR'] ?? testInfo.outputDir;
  mkdirSync(shots, { recursive: true });
});

/** A published piece by the Treasurer in the edition. */
async function piece(title: string, body: string, editionId: string): Promise<string> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: treasurerOffice, slug: marker('final-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: body }, t);
  await content.markReady({ itemId: id, editionId, targets: { website: true, newsletter: true, email: false } }, t);
  const p = as(await tokenFor('officer'));
  const hash = (await content.getWorkingItem({ itemId: id }, p)).item?.working?.contentHash as Uint8Array;
  await content.approve({ itemId: id, contentHash: hash }, p);
  await content.publish({ itemId: id, contentHash: hash }, as(await tokenFor('webmaster')));
  return id;
}

/** The final PDF lines on the issue page, reloaded until every one matches `ready` (or 90 s). */
async function finalsUntil(p: Page, ready: RegExp): Promise<string[]> {
  const section = p.getByRole('region', { name: 'Final PDFs' });
  for (let tries = 0; tries < 90; tries++) {
    await p.goto(`${ISSUES}/${ids['e']}`);
    const lines = await section.getByRole('link').allTextContents();
    if (lines.length === 2 && lines.every((line) => ready.test(line))) return lines;
    await p.waitForTimeout(1000);
  }
  return section.getByRole('link').allTextContents();
}

/** Opens a final from the issue page and waits for the reader to draw it. */
async function openFinal(p: Page, copy: 'members' | 'public'): Promise<string> {
  await p.goto(`${ISSUES}/${ids['e']}`);
  await p.getByRole('region', { name: 'Final PDFs' }).getByRole('link', { name: `The final PDF of the ${copy} copy is ready` }).click();
  await expect(p).toHaveURL(FINAL_LINK);
  await expect(p.getByRole('heading', { level: 1 })).toHaveText(`Final PDF of the ${copy} copy`);
  const pages = p.getByRole('region', { name: 'Pages of the issue' });
  await expect(pages.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(p.locator('[data-viewer-count]')).not.toHaveText('');
  return (FINAL_LINK.exec(p.url()) as RegExpExecArray)[2] as string;
}

test('freezing an issue makes both final PDFs, and each opens in the site’s reader', async ({ browser }) => {
  const saved = await content.saveEdition(
    {
      edition: {
        slug: '2037-04',
        title: 'April-May 2037',
        kind: EditionKind.REGULAR,
        status: EditionStatus.COLLECTING,
        periodStart: { year: 2037, month: 4, day: 1 },
        periodEnd: { year: 2037, month: 5, day: 31 },
        volume: 48,
        issueNumber: 2,
      },
    },
    as(await tokenFor('admin')),
  );
  ids['e'] = saved.edition?.id as string;
  await piece(`Kept notes ${marker('k')}`, `${canary.kept} stays in the issue.`, ids['e']);
  ids['taken'] = await piece(`Taken notes ${marker('t')}`, `${canary.taken} is taken down after the freeze.`, ids['e']);
  await freezeChecked(ids['e'], await tokenFor('editor'));

  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.setViewportSize({ width: 1280, height: 900 });
  const ready = await finalsUntil(p, /is ready/);
  expect(ready).toHaveLength(2);
  expect(ready[0]).toMatch(/^The final PDF of the members copy is ready: \d+ pages?\.$/);
  expect(ready[1]).toMatch(/^The final PDF of the public copy is ready: \d+ pages?\.$/);
  await p.getByRole('region', { name: 'Final PDFs' }).screenshot({ path: path.join(shots, `finals-ready-${renderer}.png`) });
  for (const copy of ['members', 'public'] as const) {
    ids[`first-${copy}`] = await openFinal(p, copy);
    await p.screenshot({ path: path.join(shots, `final-${copy}-opens-in-reader-${renderer}.png`), fullPage: false });
    const pdf = await p.request.get(`${p.url()}.pdf`);
    expect(pdf.status()).toBe(200);
    expect(pdf.headers()['cache-control']).toBe('private, no-store');
    if (renderer === 'typst') expect(await pdfText(await pdf.body())).toContain(canary.taken);
  }
  await editor.context.close();
});

test('a takedown: the finals are being made again, then the new ones open without the piece', async ({ browser }) => {
  await content.withdraw({ itemId: ids['taken'] as string }, as(await tokenFor('treasurer')));
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.setViewportSize({ width: 1280, height: 900 });
  // The stored finals are withheld at once; the keeper (every second) queues them again.
  await p.goto(`${ISSUES}/${ids['e']}`);
  const section = p.getByRole('region', { name: 'Final PDFs' });
  await expect(section.getByRole('link')).toHaveCount(2);
  const lines = await section.getByRole('link').allTextContents();
  if (lines.every((line) => /being made again/.test(line))) await section.screenshot({ path: path.join(shots, `finals-being-made-again-${renderer}.png`) });
  else {
    // The worker may have made both already; what a member sees in between is still asserted below, on the old pages.
    expect(lines.every((line) => /is ready/.test(line)), lines.join(' | ')).toBe(true);
  }
  // The old finals: withheld, their pages say they are being made again, their PDFs are not given.
  for (const copy of ['members', 'public'] as const) {
    const old = `${ISSUES}/${ids['e']}/proof/${ids[`first-${copy}`]}`;
    await p.goto(old);
    await expect(p.getByRole('status')).toContainText('is being made again');
    expect((await p.request.get(`${old}.pdf`)).status()).toBe(409);
  }
  await p.goto(`${ISSUES}/${ids['e']}`);
  await p.getByRole('region', { name: 'Final PDFs' }).screenshot({ path: path.join(shots, `finals-old-withheld-${renderer}.png`) });
  expect(await finalsUntil(p, /is ready/)).toHaveLength(2);
  await p.getByRole('region', { name: 'Final PDFs' }).screenshot({ path: path.join(shots, `finals-made-again-${renderer}.png`) });
  const fresh = await openFinal(p, 'members');
  expect(fresh).not.toBe(ids['first-members']);
  await p.screenshot({ path: path.join(shots, `final-members-made-again-${renderer}.png`), fullPage: false });
  if (renderer === 'typst') {
    const text = await pdfText(await (await p.request.get(`${p.url()}.pdf`)).body());
    expect(text).toContain(canary.kept);
    expect(text).not.toContain(canary.taken);
  }
  ids['fresh'] = fresh;
  await editor.context.close();
});

test('a final’s page and PDF: 303 for the public, 403 for a plain officer', async ({ browser, playwright }) => {
  const page = `${ISSUES}/${ids['e']}/proof/${ids['fresh']}`;
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  for (const where of [page, `${page}.pdf`]) expect((await anon.get(where, { maxRedirects: 0 })).status(), where).toBe(303);
  await anon.dispose();
  const officer = await person(browser, 'treasurer');
  for (const where of [page, `${page}.pdf`]) expect((await officer.page.request.get(where, { maxRedirects: 0 })).status(), where).toBe(403);
  await officer.context.close();
});

// Fix round 1 (B-3): "Make the final PDFs again" posts to the real API (RemakeFinals): the Editor is sent back to the
// issue page, which says it was asked; a plain officer is turned away (403); the public is sent to sign in (303).
test('Make the final PDFs again: 303 for the public, 403 for a plain officer, back to the issue for the Editor', async ({ browser, playwright }) => {
  const remake = `${ISSUES}/${ids['e']}/finals`;
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  expect((await anon.post(remake, { form: { go: '1' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 })).status()).toBe(303);
  await anon.dispose();
  const officer = await person(browser, 'treasurer');
  expect((await officer.page.request.post(remake, { form: { go: '1' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 })).status()).toBe(403);
  await officer.context.close();
  const editor = await person(browser, 'editor');
  const asked = await editor.page.request.post(remake, { form: { go: '1' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(asked.status()).toBe(303);
  expect(asked.headers()['location']).toBe(`${ISSUES}/${ids['e']}?finals=asked`);
  await editor.page.goto(`${ISSUES}/${ids['e']}?finals=asked`);
  await expect(editor.page.getByRole('region', { name: 'Final PDFs' }).getByRole('status')).toContainText('asked for again');
  // Both finals stand, so nothing is made again: the same two are ready.
  expect(await finalsUntil(editor.page, /is ready/)).toHaveLength(2);
  await editor.context.close();
});

test('the issue page with its final PDFs is accessible at 360 and 1280 px', async ({ browser }) => {
  const editor = await person(browser, 'editor');
  const p = editor.page;
  expect.soft(await largestText(p, `${ISSUES}/${ids['e']}`)).toEqual([]);
  for (const width of [360, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    await p.goto(`${ISSUES}/${ids['e']}`);
    await expect(p.getByRole('region', { name: 'Final PDFs' })).toBeVisible();
    await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const result = await new AxeBuilder({ page: p }).withTags(TAGS).analyze();
    expect(result.violations.map((v) => v.id), `axe at ${width}`).toEqual([]);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways at ${width}`).toBeLessThanOrEqual(0);
  }
  await editor.context.close();
});
