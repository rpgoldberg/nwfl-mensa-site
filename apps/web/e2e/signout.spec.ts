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
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { MEMBERS_COPY } from '../src/lib/reader';
import { axe } from './axe';
import { setPrefs } from './prefs';
import { IDP_ORIGIN, NO_ISSUES_SITE_URL, SITE_URL } from './servers';
import { accountButton, banner, openAccount, signIn, signOutButton } from './signin';
import { LINKS, NEWSLETTER, REVIEW } from './stand-in';
import { tooNarrow } from './words';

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
  await expect(page).toHaveURL(/\/signed-out\?done$/);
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
  await expect(page).toHaveURL(/\/signed-out\?done$/);
  await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
  expect(cleared).toEqual([]);
});

// Every sign-out request for a session gets one answer: each is led to the provider with the same token, and the
// reader comes to the signed-out page.
test.describe('one answer for every sign-out request', () => {
  /** Signed in, with a slow provider; the site's sign-out posts and the provider's end-session asks, as they go. */
  async function slowly(page: Page): Promise<{ posts: string[]; ends: string[] }> {
    await page.goto('/about');
    await signIn(page, 'member');
    await page.context().addCookies([{ name: 'idp-slow-ms', value: '2500', url: IDP_ORIGIN }]);
    const seen = { posts: [] as string[], ends: [] as string[] };
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.pathname === '/sign-out' && r.method() === 'POST') seen.posts.push(r.url());
      if (url.origin === IDP_ORIGIN && url.pathname === '/session/end') seen.ends.push(url.searchParams.get('id_token_hint') ? 'with the token' : 'without');
    });
    return seen;
  }
  /** Raw presses at the button's place: a locator would wait for the navigation the first one starts. */
  async function sendTwo(page: Page, apart: number): Promise<void> {
    const box = (await (await signOutButton(page)).boundingBox())!;
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.click(x, y);
    if (apart > 0) await page.waitForTimeout(apart);
    await page.mouse.click(x, y);
  }
  async function finish(page: Page): Promise<void> {
    await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
    await page.getByRole('button', { name: 'Yes, sign me out' }).click();
    await expect(page).toHaveURL(/\/signed-out\?done$/);
    await expect(page.locator('h1')).toHaveText("You're signed out");
  }

  test.describe('without scripts', () => {
    test.use({ javaScriptEnabled: false });
    for (const apart of [0, 250, 700]) {
      test(`two requests, ${apart} ms apart: the way out of one`, async ({ page }) => {
        const seen = await slowly(page);
        await sendTwo(page, apart);
        await finish(page);
        // At the same instant a browser may send one only: both arriving is the next test's.
        expect(seen.posts.length).toBeGreaterThanOrEqual(apart === 0 ? 1 : 2);
        expect(seen.ends).toEqual(['with the token']);
      });
    }
  });

  test('ten requests at the same instant, from the same session: one answer for all', async ({ page, context, request, baseURL }) => {
    await page.goto('/about');
    await signIn(page, 'member');
    const session = (await context.cookies()).find((c) => c.name === '__Host-nwfl-session')!;
    // Sent as they are, outside the browser, so that all of them carry the session's cookie.
    const headers = { Origin: baseURL!, Cookie: `${session.name}=${session.value}` };
    const answers = await Promise.all(Array.from({ length: 10 }, () => request.post('/sign-out', { headers, maxRedirects: 0 })));
    expect(answers.map((a) => a.status())).toEqual(Array(10).fill(303));
    const locations = new Set(answers.map((a) => a.headers()['location']));
    expect(locations.size).toBe(1);
    expect([...locations][0]).toContain('id_token_hint');
  });

  test('with scripts, the button says "Signing out..." and one request is sent', async ({ page }) => {
    // Told by the page itself: a locator would wait for the navigation, and look at the next page.
    const said: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('sign-out buttons: ')) said.push(m.text().slice(18));
    });
    await page.addInitScript(() => {
      // Once per document: WebKit's tooling runs this again in the page as it begins to leave it.
      if ('told' in window) return;
      Object.assign(window, { told: true });
      window.addEventListener('submit', (event) => {
        const form = event.target as HTMLFormElement;
        if (form.getAttribute('action') !== '/sign-out') return;
        // After every other listener, so that what they did shows.
        setTimeout(() => {
          const buttons = [...document.querySelectorAll('form[action="/sign-out"] button')].map((b) => `${b.textContent} ${b.getAttribute('aria-disabled')}`);
          console.log(`sign-out buttons: ${event.defaultPrevented ? 'stopped' : 'sent'}, ${buttons.join(', ')}`);
        });
      });
    });
    const seen = await slowly(page);
    await sendTwo(page, 250);
    await finish(page);
    // The header has the button in its row and in the menu.
    expect(said).toEqual(['sent', 'stopped'].map((what) => `${what}, Signing out... true, Signing out... true`));
    expect(seen.posts).toHaveLength(1);
    expect(seen.ends).toEqual(['with the token']);
  });

  test('in a second tab, once the first has signed out: our own signed-out page', async ({ page, context }) => {
    await page.goto('/about');
    await signIn(page, 'member');
    const second = await context.newPage();
    await second.goto('/news');
    const button = await signOutButton(second);
    await (await signOutButton(page)).click();
    await finish(page);
    const asked: string[] = [];
    second.on('request', (r) => {
      if (r.url().startsWith(IDP_ORIGIN)) asked.push(r.url());
    });
    await button.click();
    await expect(second).toHaveURL(/\/signed-out\?done$/);
    await expect(second.locator('h1')).toHaveText("You're signed out");
    expect(asked).toEqual([]);
  });

  test('after going back from the provider: the way out is there, or the page shows the reader signed out', async ({ page }) => {
    await page.goto('/about');
    await signIn(page, 'member');
    await (await signOutButton(page)).click();
    await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
    await page.goBack();
    await expect(page).toHaveURL(/\/about$/);
    const signInLink = banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true });
    await expect(signInLink.or(banner(page).locator('[data-account="signed-in"]'))).toBeAttached();
    if ((await signInLink.count()) > 0) return;
    await (await signOutButton(page)).click();
    await finish(page);
  });
});

/** The button beside "The sign-in page may still remember you on this device." */
const signInPageToo = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Sign out of the sign-in page too', exact: true });

/** The sign-in page's own. */
const sessionsThere = async (context: BrowserContext) => (await context.cookies(IDP_ORIGIN)).filter((c) => c.name === '_session').length;
/** What the browser asks of the provider from now on, by path. */
function askedOfProvider(page: Page): string[] {
  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(IDP_ORIGIN)) asked.push(r.url().slice(IDP_ORIGIN.length));
  });
  return asked;
}
/** At the sign-in page, signed out there: through the cancel view, with neither a token nor a return address. */
async function expectSignedOutThere(page: Page, context: BrowserContext, asked: string[]): Promise<void> {
  await expect(page.locator('h1')).toHaveText('Sign-in');
  expect(asked[0]).toBe('/flows/-/cancel/?next=%2Fsession%2Fend');
  expect(page.url()).toBe(`${IDP_ORIGIN}/session/end`);
  expect(await sessionsThere(context)).toBe(0);
}

for (const scripts of [true, false]) {
  test.describe(`${scripts ? 'with' : 'without'} scripts`, () => {
    test.use({ javaScriptEnabled: scripts, viewport: { width: 320, height: 740 } });

    test('Sign out with no session here: one press, and the reader is signed out at the sign-in page too', async ({ page, context }) => {
      await page.goto('/about');
      await signIn(page, 'member');
      expect(await sessionsThere(context)).toBe(1);
      const button = await signOutButton(page);
      await context.clearCookies({ name: '__Host-nwfl-session' });
      const asked = askedOfProvider(page);
      await button.click();
      await expectSignedOutThere(page, context, asked);
    });

    test('/signed-out opened by itself: signed out of this site, and one button that signs out of the sign-in page too', async ({ page, context }) => {
      await page.goto('/about');
      await signIn(page, 'member');
      expect(await sessionsThere(context)).toBe(1);
      await context.clearCookies({ name: '__Host-nwfl-session' });
      await setPrefs(context, SITE_URL, { size: SIZES[6] });
      const asked = askedOfProvider(page);
      await page.goto('/signed-out');
      await expect(page).toHaveURL(/\/signed-out\?here$/);
      await expect(page.locator('h1')).toHaveText('Signed out of this site');
      await expect(page.getByRole('main')).toContainText('You are signed out of this site. The sign-in page may still remember you on this device.');
      await expect(page.getByRole('main')).toContainText('You will then see the sign-in page. You need not sign in again.');
      expect(asked).toEqual([]);
      const box = (await signInPageToo(page).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(48);
      // Its words are one text inside it, however large, not a column for each part.
      const words = await signInPageToo(page).evaluate((a) => {
        const range = document.createRange();
        range.selectNodeContents(a);
        const { left, right } = range.getBoundingClientRect();
        return { left, right, parts: a.children.length };
      });
      expect(words.parts).toBe(1);
      expect(words.left).toBeGreaterThanOrEqual(box.x);
      expect(words.right).toBeLessThanOrEqual(box.x + box.width);
      if (scripts) expect([...(await tooNarrow(page, '/signed-out')), ...(await axe(page, '/signed-out'))]).toEqual([]);
      // Told by the page itself, after its own listeners: a locator would wait for the navigation, and look at the next page.
      const said = scripts ? page.waitForEvent('console', (m) => m.text().startsWith('pressed: ')) : undefined;
      if (scripts) await page.evaluate(() => window.addEventListener('submit', () => console.log(`pressed: ${document.querySelector('main button')!.textContent}`)));
      await signInPageToo(page).click();
      if (said) expect((await said).text()).toBe('pressed: Signing out...');
      await expectSignedOutThere(page, context, asked);
    });
  });
}

test('Sign out of the sign-in page too, pressed in one tab after a sign-in in another: signed out of this site there as well', async ({ page, context }) => {
  await page.goto('/signed-out');
  await expect(signInPageToo(page)).toBeVisible();
  const other = await context.newPage();
  await other.goto('/about');
  await signIn(other, 'member');
  await signInPageToo(page).click();
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page).toHaveURL(/\/signed-out\?done$/);
  await expect(page.locator('h1')).toHaveText("You're signed out");
  await other.reload();
  await expect(banner(other).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
});

test('/signed-out keeps saying what happened when loaded again, and sends a signed-in reader home', async ({ page }) => {
  await page.goto('/about');
  await signIn(page, 'member');
  await page.goto('/signed-out');
  await expect(page).toHaveURL(/\/$/);
  await (await signOutButton(page)).click();
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page).toHaveURL(/\/signed-out\?done$/);
  await expect(page.locator('h1')).toHaveText("You're signed out");
  await page.reload();
  await expect(page.locator('h1')).toHaveText("You're signed out");
  await expect(signInPageToo(page)).toHaveCount(0);
});

test('back from a provider that shows no page of its own: signed out, and the sign-in form comes next', async ({ page, context }) => {
  await page.goto('/about');
  await signIn(page, 'member');
  await context.addCookies([{ name: 'idp-straight-back', value: '1', url: IDP_ORIGIN }]);
  await (await signOutButton(page)).click();
  await expect(page).toHaveURL(/\/signed-out\?done$/);
  await expect(page.locator('h1')).toHaveText("You're signed out");
  await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
  await expect(page.locator('input[name="login"]')).toBeVisible();
});

test('/signed-out typed while the provider is still being asked: says only what is known', async ({ page }) => {
  await page.goto('/about');
  await signIn(page, 'member');
  await (await signOutButton(page)).click();
  await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
  await page.goto('/signed-out');
  await expect(page).toHaveURL(/\/signed-out\?here$/);
  await expect(page.locator('h1')).toHaveText('Signed out of this site');
});

test('a /signed-out already open, shown again while the provider is still being asked: says only what is known', async ({ page, context }) => {
  await page.goto('/about');
  await signIn(page, 'member');
  await (await signOutButton(page)).click();
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page.locator('h1')).toHaveText("You're signed out");
  // Another tab, left at the provider's question.
  const other = await context.newPage();
  await other.goto('/about');
  await signIn(other, 'member');
  await (await signOutButton(other)).click();
  await expect(other.locator('h1')).toHaveText('Sign out of the provider?');
  await page.reload();
  await expect(page.locator('h1')).toHaveText('Signed out of this site');
  await expect(signInPageToo(page)).toBeVisible();
  // The text-size form comes back to the page it was on.
  await page.locator('#reader-menu form').first().evaluate((form: HTMLFormElement) => form.submit());
  await expect(page).toHaveURL(/\/signed-out\?done#reader-menu$/);
  await expect(page.locator('h1')).toHaveText('Signed out of this site');
  // The provider's answer in the other tab still counts there.
  await other.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(other.locator('h1')).toHaveText("You're signed out");
});

test('Sign out on the leaving page, which sends no referrer, works as on any other', async ({ page }) => {
  await page.goto('/about');
  await signIn(page, 'member');
  await page.goto(`/out/${LINKS.web.id}`);
  await (await signOutButton(page)).click();
  await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
});

test.describe('a page at another address of the same site', () => {
  // Its own policy would keep these requests in; a page made to send them has none.
  test.use({ bypassCSP: true });

  test('cannot sign the reader out, whatever kind of body it sends', async ({ page, context }) => {
    await page.goto('/about');
    await signIn(page, 'member');
    const other = await context.newPage();
    await other.goto(`${NO_ISSUES_SITE_URL}/about`);
    for (const type of ['application/json', 'text/csv', 'application/octet-stream', 'text/plain', '']) {
      const posted = context.waitForEvent('request', (r) => r.url() === `${SITE_URL}/sign-out` && r.method() === 'POST');
      await other.evaluate(([url, kind]) => fetch(url!, { method: 'POST', mode: 'no-cors', credentials: 'include', body: new Blob(['{}'], { type: kind! }) }).catch(() => undefined), [`${SITE_URL}/sign-out`, type]);
      await posted;
      await page.goto('/about');
      await expect(banner(page).locator('[data-account="signed-in"]'), type).toBeAttached();
    }
  });

  test('its form comes to a page that says it did not work, with the button, which does', async ({ page }) => {
    await page.goto('/about');
    await signIn(page, 'member');
    await page.goto(`${NO_ISSUES_SITE_URL}/about`);
    await page.evaluate((url) => {
      const form = document.createElement('form');
      form.method = 'post';
      form.action = url;
      document.body.append(form);
      form.submit();
    }, `${SITE_URL}/sign-out`);
    await expect(page.locator('h1')).toHaveText('Sign out did not work');
    await expect(page.getByRole('main')).toContainText('You are still signed in.');
    await page.getByRole('main').getByRole('button', { name: 'Sign out' }).click();
    await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
    await page.getByRole('button', { name: 'Yes, sign me out' }).click();
    await expect(page).toHaveURL(/\/signed-out\?done$/);
  });
});

test.describe('a sign-in left open in another tab', () => {
  /** One tab at the provider's question, not answered; the other signed in, then out. */
  async function signedOutBeside(page: Page, context: BrowserContext): Promise<Page> {
    const open = await context.newPage();
    await open.goto('/about');
    await banner(open).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
    await expect(open.locator('input[name="login"]')).toBeVisible();
    await page.goto('/about');
    await signIn(page, 'member');
    await (await signOutButton(page)).click();
    await page.getByRole('button', { name: 'Yes, sign me out' }).click();
    await expect(page.locator('h1')).toHaveText("You're signed out");
    return open;
  }

  test('finished after the sign-out: the page no longer says more than is known, and its way out is there', async ({ page, context }) => {
    const open = await signedOutBeside(page, context);
    await open.locator('input[name="login"]').fill('member');
    await open.locator('input[name="password"]').fill('any');
    await open.getByRole('button', { name: 'Sign-in' }).click();
    // Not signed in here: the sign-out took that sign-in's cookie.
    await expect(open.locator('h1')).toHaveText('We could not sign you in');
    for (const open of [() => page.reload(), () => page.goto('/signed-out')]) {
      await open();
      await expect(page.locator('h1')).toHaveText('Signed out of this site');
      await expect(signInPageToo(page)).toBeVisible();
    }
  });

  test('left as it was: the page keeps its words, whatever else is opened', async ({ page, context }) => {
    const open = await signedOutBeside(page, context);
    await open.goto('/news');
    await open.goto('/auth/callback');
    await expect(open.locator('h1')).toHaveText('We could not sign you in');
    await page.reload();
    await expect(page.locator('h1')).toHaveText("You're signed out");
    await expect(signInPageToo(page)).toHaveCount(0);
  });
});
