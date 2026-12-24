// SIGNOUT: in the installed app (Android Chrome, standalone), Sign out did nothing: its 303 carried
// Clear-Site-Data "cache", "storage", and the browser held the navigation while it cleared. Sign-out
// now clears no site data, which is safe only while both of these hold, so both are pinned here:
//   - every members-only answer is private, no-store, so no members' copy is ever in a cache to clear
//     (the members copy in /read, its PDF bytes, /account, the Officer area and /news signed in);
//   - the site keeps nothing in the browser's storage (no localStorage, sessionStorage, IndexedDB,
//     Cache Storage or service worker) but an officer's unsent text and answers in the tab, which the
//     page drops as Sign out is pressed (public/scripts/tab-copies.js). A change that stores anything
//     else fails here, and must see to its own clearing.
// With JavaScript on, as the installed app runs, and a tap on a phone.
import { expect, test, type Page } from '@playwright/test';
import { MEMBERS_COPY } from '../src/lib/reader';
import { IDP_ORIGIN } from './servers';
import { accountButton, banner, openAccount, signIn, signOutButton } from './signin';
import { NEWSLETTER, REVIEW } from './stand-in';

const MEMBERS_ID = NEWSLETTER.issues[0]!.membersPdf;

/** Each answer's status and cache headers, for the paths given, as this browser's session asks. */
async function cacheOf(page: Page, paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const path of paths) {
    const res = await page.request.get(path, { maxRedirects: 0 });
    out.push(`${path} ${res.status()} ${res.headers()['cache-control']} | cdn ${res.headers()['cdn-cache-control']}`);
  }
  return out;
}

const NEVER_STORED = 'private, no-store | cdn no-store';

test('every members-only answer to a member is private and never stored, by the browser or any cache', async ({ page }) => {
  await page.goto('/news');
  await signIn(page, 'member');
  const paths = [`/read/${MEMBERS_ID}`, `/documents/${MEMBERS_ID}.pdf`, `/documents/${MEMBERS_ID}.pdf?download=1`, '/account', '/news'];
  const seen = await cacheOf(page, paths);
  expect(seen).toEqual(paths.map((p) => `${p} 200 ${NEVER_STORED}`));
  // The members copy really is what was answered: the reader says so.
  await page.goto(`/read/${MEMBERS_ID}`);
  await expect(page.getByText(MEMBERS_COPY, { exact: true })).toBeVisible();
});

test('every Officer area answer to the Admin is private and never stored', async ({ page }) => {
  await page.goto('/about');
  // The Admin reaches every page of it: the approval rule and the sign-ups queue are not every officer's.
  await signIn(page, 'admin');
  const paths = ['/officer-area', '/officer-area/approval-rules', '/officer-area/sign-ups'];
  expect(await cacheOf(page, paths)).toEqual(paths.map((p) => `${p} 200 ${NEVER_STORED}`));
});

test('the site keeps nothing in the browser’s storage, even after a member reads the members copy', async ({ page }) => {
  await page.goto('/news');
  await signIn(page, 'member');
  await page.goto(`/read/${MEMBERS_ID}`);
  await expect(page.locator('[data-viewer-count]')).toHaveText('2');
  await page.goto('/account');
  const kept = await page.evaluate(async () => ({
    localStorage: localStorage.length,
    sessionStorage: sessionStorage.length,
    indexedDB: typeof indexedDB.databases === 'function' ? (await indexedDB.databases()).length : 0,
    cacheStorage: 'caches' in self ? (await caches.keys()).length : 0,
    serviceWorkers: 'serviceWorker' in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0,
  }));
  expect(kept).toEqual({ localStorage: 0, sessionStorage: 0, indexedDB: 0, cacheStorage: 0, serviceWorkers: 0 });
});

/** The names of what the tab keeps of an officer's typing. */
const keptNames = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).filter((name) => /^nwfl-(draft|review):/.test(name)));
const noteField = (page: Page) => page.getByRole('textbox', { name: 'Note for the writer' });

/** Signed in as `login`, with a note typed on the review page and a text typed in the editor, neither saved; the item's id. */
async function typedBoth(page: Page, login: 'officer' | 'webmaster'): Promise<string> {
  await page.goto('/');
  await signIn(page, login);
  await page.goto('/officer-area/news/new');
  await page.getByRole('radio', { name: 'Announcement', exact: true }).check();
  await page.getByRole('textbox', { name: 'Title', exact: true }).fill(`Unsent ${test.info().project.name} ${Date.now().toString(36)}`);
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page).toHaveURL(/\/officer-area\/news\/[0-9a-f-]{36}/);
  const id = /[0-9a-f-]{36}/.exec(page.url())![0];
  await page.goto(`/officer-area/approvals/${REVIEW.links.id}`);
  await noteField(page).fill('A note nobody has sent');
  await page.goto(`/officer-area/news/${id}`);
  await page.getByRole('textbox', { name: 'The text', exact: true }).fill('A text nobody has saved');
  expect(await keptNames(page)).toHaveLength(2);
  return id;
}

test('an officer’s unsent text and answers go from the tab as they press Sign out', async ({ page }) => {
  await typedBoth(page, 'officer');
  // The editor asks before unsent text is left; the officer goes on.
  page.on('dialog', (dialog) => void dialog.accept());
  await (await signOutButton(page)).click();
  await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page).toHaveURL(/\/signed-out$/);
  expect(await keptNames(page)).toEqual([]);
});

test('after a sign-in that ran out, the same officer finds the text again; another officer in the tab finds nothing', async ({ page, context }) => {
  const id = await typedBoth(page, 'officer');
  page.on('dialog', (dialog) => void dialog.accept());
  await context.clearCookies();
  await page.goto('/about');
  expect(await keptNames(page)).toHaveLength(2);
  await signIn(page, 'officer');
  await page.goto(`/officer-area/approvals/${REVIEW.links.id}`);
  await expect(noteField(page)).toHaveValue('A note nobody has sent');
  await page.goto(`/officer-area/news/${id}`);
  await expect(page.getByRole('region', { name: 'Text you had not saved' })).toBeVisible();

  await context.clearCookies();
  await page.goto('/about');
  await signIn(page, 'webmaster');
  await page.goto(`/officer-area/approvals/${REVIEW.links.id}`);
  await expect(noteField(page)).toHaveValue('');
  expect(await keptNames(page)).toEqual([]);
});

test('Sign out, tapped with JavaScript on, goes on at once: no Clear-Site-Data on the way, the provider’s session ended', async ({ page, isMobile, browserName }) => {
  await page.goto('/news');
  await signIn(page, 'member');
  const cleared: string[] = [];
  page.on('response', async (r) => {
    const value = (await r.allHeaders())['clear-site-data'];
    if (value !== undefined) cleared.push(`${r.url()} ${value}`);
  });
  // The request, not its answer: WebKit's tooling never reports the 303 itself. Its process swap on
  // the cross-site redirect reports the POST as "Frame load interrupted" and the provider's GET as a
  // fresh request, while the page goes on to the provider as it should.
  const posted = page.waitForRequest((r) => new URL(r.url()).pathname === '/sign-out' && r.method() === 'POST');
  // SIGNOUT-A: through the provider's cancel view first, then on to its end-session endpoint.
  const cancelled = page.waitForRequest((r) => r.url().startsWith(`${IDP_ORIGIN}/flows/-/cancel/?`));
  const endSession = page.waitForRequest((r) => r.url().startsWith(`${IDP_ORIGIN}/session/end?`));
  // W-LOOK2: below 1200 px Sign out is in the Account menu, so a phone taps that open first.
  const account = accountButton(page);
  if (isMobile) {
    await expect(account).toBeVisible();
    await account.tap();
    await expect(page.locator('[data-account-menu]')).toHaveAttribute('open', '');
  }
  const button = (await openAccount(page)).getByRole('button', { name: 'Sign out' });
  if (isMobile) await button.tap();
  else await button.click();
  const post = await posted;
  // Only the sign-out's answer sends the reader to end the provider's session with this token.
  const cancel = await cancelled;
  const end = await endSession;
  expect(new URL(end.url()).searchParams.get('id_token_hint')).toBeTruthy();
  expect(`${IDP_ORIGIN}${new URL(cancel.url()).searchParams.get('next')}`).toBe(end.url());
  if (browserName === 'chromium') {
    // Chromium reports the hops: this very POST answered 303, with no Clear-Site-Data, to the cancel
    // view, which went on to end-session.
    expect(`${cancel.redirectedFrom()?.method()} ${cancel.redirectedFrom()?.url()}`).toBe(`POST ${post.url()}`);
    expect(end.redirectedFrom()?.url()).toBe(cancel.url());
    const res = await post.response();
    expect(res?.status()).toBe(303);
    expect((await res!.allHeaders())['clear-site-data']).toBeUndefined();
  }
  await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page).toHaveURL(/\/signed-out$/);
  await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
  expect(cleared).toEqual([]);
});
