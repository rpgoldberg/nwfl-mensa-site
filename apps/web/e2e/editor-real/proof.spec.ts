// NEWS-RENDER R5a on the REAL stack (playwright.editor-real.config.ts): the Editor's proof. The stack runs the
// render job as the worker's role, with the real Typst when NWFL_TYPST names it (else a stand-in PDF; /fixture
// says which). Synthetic data only. In order:
//   - by role: the public is sent to sign in (303) from the proof's page, its PDF and Build proof; a plain
//     officer is turned away (403); the Editor is admitted;
//   - the Editor clicks "Build proof: members copy" on the issue page, lands on the proof's page, checks again
//     until it is ready, and the PDF opens in the site's reader (pages drawn); a screenshot is kept (the 12-17
//     next proof); a piece still waiting for approval is named in a note, and is in the proof only (S5): never
//     in the members or public issue file;
//   - the PDF and the page are private, no-store;
//   - the edition is frozen at the end, so no later spec picks it as the only open issue;
//   - accessibility of the proof's page: axe 0, 18 px body text, 44 px targets, no sideways scroll at 360 px,
//     the same controls outside the reader at 360 and 1280 px (the reader's own are the reader specs').
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { type Page, expect, test } from '@playwright/test';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { as, content, freezeChecked, tokenFor } from './api';
import { UUID, marker, person } from './helpers';
import { EDITOR_REAL } from './servers';
import { largestText } from '../words';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjs: Promise<PdfJs> | undefined;

/** Every page's text as pdf.js reads it, spaces dropped (Typst may split a word into runs). */
async function pdfText(bytes: Uint8Array): Promise<string> {
  const { getDocument } = await (pdfjs ??= import('pdfjs-dist/legacy/build/pdf.mjs'));
  const task = getDocument({ data: new Uint8Array(bytes), verbosity: 0, disableFontFace: true });
  try {
    const doc = await task.promise;
    const parts: string[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      parts.push((await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join(''));
    }
    return parts.join('').replace(/\s+/g, '');
  } finally {
    await task.destroy();
  }
}

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];
const ISSUES = '/officer-area/issues';
const PROOF_PAGE = new RegExp(`${ISSUES}/(${UUID})/proof/(${UUID})$`);

let treasurerOffice = '';
let renderer = '';
const ids: Record<string, string> = {};
const canary = { pending: marker('PendingProofCanary'), published: marker('PublishedProofPiece') };

test.beforeAll(async ({ playwright }) => {
  const ctx = await playwright.request.newContext();
  const fixture = (await (await ctx.get(`${EDITOR_REAL.stackUrl}/fixture`)).json()) as { ids: Record<string, string>; renderer: string };
  treasurerOffice = fixture.ids['treasurer'] as string;
  renderer = fixture.renderer;
  await ctx.dispose();
});

// The edition is frozen at the end: an open one would be the picker's default for every later piece in the run
// (editionChoice: the only open edition), and its far period would widen each piece's event window.
test.afterAll(async () => {
  if (ids['e'] && !ids['frozen']) await freezeChecked(ids['e'], await tokenFor('admin'));
});

/** A piece by the Treasurer in the edition: published, or (pending) sent for approval and not approved. */
async function piece(title: string, body: string, editionId: string, pending = false): Promise<string> {
  const t = as(await tokenFor('treasurer'));
  const id = (await content.createItem({ kind: ContentKind.ARTICLE, officeId: treasurerOffice, slug: marker('proof-'), title }, t)).item?.id as string;
  await content.saveDraft({ itemId: id, title, visibility: ItemVisibility.PUBLIC, bodyMarkup: body }, t);
  await content.markReady({ itemId: id, editionId, targets: { website: true, newsletter: true, email: false } }, t);
  if (pending) return id;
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

test('the proof pages: 303 for the public, 403 for a plain officer, 200 for the Editor', async ({ browser, playwright }) => {
  const saved = await content.saveEdition(
    {
      edition: {
        slug: '2033-02',
        title: 'February-March 2033',
        kind: EditionKind.REGULAR,
        status: EditionStatus.COLLECTING,
        periodStart: { year: 2033, month: 2, day: 1 },
        periodEnd: { year: 2033, month: 3, day: 31 },
        volume: 44,
        issueNumber: 1,
      },
    },
    as(await tokenFor('admin')),
  );
  ids['e'] = saved.edition?.id as string;
  await piece(`Proof notes ${marker('p')}`, `${canary.published} opens the issue.`, ids['e']);
  ids['pending'] = await piece(`Waiting piece ${marker('w')}`, `${canary.pending} waits for approval.`, ids['e'], true);
  const job = (await content.buildProof({ editionId: ids['e'], audience: Audience.PUBLIC }, as(await tokenFor('editor')))).job?.id as string;
  ids['job'] = job;
  const page = `${ISSUES}/${ids['e']}/proof/${job}`;
  const anon = await playwright.request.newContext({ baseURL: EDITOR_REAL.siteUrl, ignoreHTTPSErrors: true });
  for (const path of [page, `${page}.pdf`]) {
    const res = await anon.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(303);
    expect(res.headers()['location']).toBe(`/sign-in?return=${encodeURIComponent(page)}`);
  }
  const post = await anon.post(`${ISSUES}/${ids['e']}/proof`, { form: { copy: 'members' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
  expect(post.status()).toBe(303);
  await anon.dispose();
  for (const [login, status] of [
    ['treasurer', 403],
    ['editor', 200],
  ] as const) {
    const who = await person(browser, login);
    expect((await who.page.request.get(page, { maxRedirects: 0 })).status(), login).toBe(status);
    if (status === 403) {
      expect((await who.page.request.get(`${page}.pdf`, { maxRedirects: 0 })).status(), `${login} pdf`).toBe(403);
      const refused = await who.page.request.post(`${ISSUES}/${ids['e']}/proof`, { form: { copy: 'members' }, headers: { Origin: EDITOR_REAL.siteUrl }, maxRedirects: 0 });
      expect(refused.status(), `${login} post`).toBe(403);
    }
    await who.context.close();
  }
});

test('the Editor clicks Build proof and the PDF opens in the reader; the waiting piece is in the proof only', async ({ browser }, testInfo) => {
  const e = ids['e'] as string;
  const editor = await person(browser, 'editor');
  const p = editor.page;
  await p.setViewportSize({ width: 1280, height: 900 });
  await p.goto(`${ISSUES}/${e}`);
  await p.getByRole('button', { name: 'Build proof: members copy' }).click();
  await expect(p).toHaveURL(PROOF_PAGE);
  const [, , jobId] = PROOF_PAGE.exec(p.url()) as RegExpExecArray;
  ids['members'] = jobId as string;
  for (let tries = 0; tries < 60 && !(await p.getByRole('status').filter({ hasText: 'is ready' }).isVisible()); tries++) {
    await p.waitForTimeout(1000);
    await p.getByRole('link', { name: 'Check again' }).click();
  }
  await expect(p.getByRole('status').filter({ hasText: 'This proof of the members copy is ready' })).toBeVisible();
  await expect(p.getByRole('note').filter({ hasText: '1 piece in this proof still waits for approval' })).toBeVisible();
  // The site's reader: its pages drawn, the page count shown.
  const pages = p.getByRole('region', { name: 'Pages of the issue' });
  await expect(pages).toBeVisible();
  await expect(pages.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
  await expect(p.locator('[data-viewer-count]')).not.toHaveText('');
  const shots = process.env['R5A_SHOT_DIR'] ?? testInfo.outputDir;
  mkdirSync(shots, { recursive: true });
  await p.screenshot({ path: path.join(shots, `proof-opens-in-reader-${renderer}.png`), fullPage: false });

  // S5: the PDF is private, no-store, and holds the waiting piece (with the real Typst); the issue files never do.
  const pdf = await p.request.get(`${ISSUES}/${e}/proof/${jobId}.pdf`);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()['content-type']).toBe('application/pdf');
  expect(pdf.headers()['cache-control']).toBe('private, no-store');
  expect((await p.request.get(p.url())).headers()['cache-control']).toBe('private, no-store');
  if (renderer === 'typst') {
    // Read by pdf.js over every page (the reader draws the text of the pages in view only).
    const text = await pdfText(await pdf.body());
    expect(text).toContain(canary.pending);
    expect(text).toContain(canary.published);
  }
  for (const copy of ['members', 'public']) {
    const file = await p.request.post(`${ISSUES}/${e}/download`, { form: { copy }, headers: { Origin: EDITOR_REAL.siteUrl } });
    expect(file.status(), copy).toBe(200);
    const json = await file.text();
    expect(json, copy).toContain(canary.published);
    expect(json, copy).not.toContain(canary.pending);
  }
  await editor.context.close();
});

test('the proof page is accessible: axe 0, 18 px text, 44 px targets, no sideways scroll at 360 px, the same controls at 1280 px', async ({ browser }) => {
  const editor = await person(browser, 'editor');
  const p = editor.page;
  const path = `${ISSUES}/${ids['e']}/proof/${ids['members']}`;
  expect.soft(await largestText(p, path)).toEqual([]);
  const controls: string[][] = [];
  for (const width of [360, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    await p.goto(path);
    await expect(p.getByRole('region', { name: 'Pages of the issue' }).locator('canvas').first()).toBeVisible({ timeout: 30_000 });
    expect(await axe(p), `${path} at ${width}`).toEqual([]);
    expect(await p.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize)), 'body text').toBeGreaterThanOrEqual(18);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways at ${width}`).toBeLessThanOrEqual(0);
    const found = await p.locator('main').evaluate((main) =>
      [...main.querySelectorAll('a, button')]
        .filter((el) => (el as HTMLElement).offsetParent !== null)
        .map((el) => {
          const r = el.getBoundingClientRect();
          return { name: `${el.tagName} ${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40)}`, w: r.width, h: r.height, reader: el.closest('[data-viewer]') !== null };
        }),
    );
    for (const c of found) {
      expect(c.h, `${c.name} height at ${width}`).toBeGreaterThanOrEqual(44);
      expect(c.w, `${c.name} width at ${width}`).toBeGreaterThanOrEqual(44);
    }
    expect(await p.locator('main [draggable="true"]').count(), 'draggable').toBe(0);
    controls.push(found.filter((c) => !c.reader).map((c) => c.name));
  }
  expect(controls[0]).toEqual(controls[1]);
  await editor.context.close();
});

// A21.5: the members proof above shows the waiting piece; the frozen issue does not print it.
test('a proof the frozen issue no longer prints is not given: the page says to build it again, and does', async ({ browser }) => {
  const e = ids['e'] as string;
  await freezeChecked(e, await tokenFor('admin'));
  ids['frozen'] = e;
  const editor = await person(browser, 'editor');
  const p = editor.page;
  const old = `${ISSUES}/${e}/proof/${ids['members']}`;
  for (const width of [360, 1280]) {
    await p.setViewportSize({ width, height: 900 });
    await p.goto(old);
    const says = p.getByRole('status').filter({ hasText: 'This proof of the members copy is out of date' });
    await expect(says).toBeVisible();
    expect(await says.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)), 'the line').toBeGreaterThanOrEqual(18);
    await expect(p.getByRole('region', { name: 'Pages of the issue' })).toHaveCount(0);
    expect(await axe(p), `${old} at ${width}`).toEqual([]);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `sideways at ${width}`).toBeLessThanOrEqual(0);
  }
  const refused = await p.request.get(`${old}.pdf`);
  expect(refused.status()).toBe(409);
  expect(refused.headers()['cache-control']).toBe('private, no-store');
  expect(await refused.text()).toBe('This proof is out of date. Go back to it and build it again.');
  await p.getByRole('button', { name: 'Build a new proof of the members copy' }).click();
  await expect(p).toHaveURL(PROOF_PAGE);
  expect(p.url()).not.toContain(ids['members'] as string);
  for (let tries = 0; tries < 60 && !(await p.getByRole('status').filter({ hasText: 'is ready' }).isVisible()); tries++) {
    await p.waitForTimeout(1000);
    await p.getByRole('link', { name: 'Check again' }).click();
  }
  const pdf = await p.request.get(`${new URL(p.url()).pathname}.pdf`);
  expect(pdf.status()).toBe(200);
  if (renderer === 'typst') {
    const text = await pdfText(await pdf.body());
    expect(text).toContain(canary.published);
    expect(text).not.toContain(canary.pending);
  }
  await editor.context.close();
});
