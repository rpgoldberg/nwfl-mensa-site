// Sign-in (W4) end to end, against the local test identity provider
// (e2e/idp.mjs), with JavaScript off: the site needs none, and neither do the
// provider's own forms.
import { expect, test, type BrowserContext } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { crawlSeeds } from './routes';
import { IDP_ORIGIN } from './servers';
import { AT_PROVIDER, banner, openAccount, signIn, signOutButton } from './signin';
import { BOARD_GAMES, centralToday } from './stand-in';
import { OWN_VISITOR } from './visitor';

// It searches.
test.use(OWN_VISITOR);

test.use({ javaScriptEnabled: false });

const cookie = async (context: BrowserContext, name: string) => (await context.cookies()).find((c) => c.name === name);

test('a member signs in from a page, comes back to it, and the header names them', async ({ page, context }) => {
  await page.goto('/events');
  await signIn(page, 'member');
  await expect(page).toHaveURL(/\/events$/);
  await expect(banner(page)).toContainText('Jordan Example');
  await expect(await signOutButton(page)).toBeVisible();
  await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toHaveCount(0);
  await expect(banner(page).locator('a[href="/officer-area"]')).toHaveCount(0);

  // A prerendered page shows the same header, and nothing signed in is cached.
  const about = await page.goto('/about');
  await expect(banner(page)).toContainText('Jordan Example');
  expect(about?.headers()['cache-control']).toBe('private, no-store');

  // The session is a host-only cookie; no token is in it, or anywhere in the browser.
  const session = await cookie(context, '__Host-nwfl-session');
  expect(session).toMatchObject({ domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
  expect(session!.value).toMatch(/^v1\./);
  expect(session!.value.length).toBeLessThan(3500);
  for (const c of await context.cookies()) expect(c.value, c.name).not.toMatch(/^eyJ|\.eyJ/);
  expect(await cookie(context, '__Host-nwfl-auth')).toBeUndefined();
});

// REDACT R2b: whatever a page shows a signed-in reader is theirs alone, so no shared cache may keep it.
test('signed in, every route under src/pages answers private, no-store: nothing a reader sees is stored publicly', async ({ page }) => {
  await page.goto('/about');
  await signIn(page, 'officer');
  const wrong: string[] = [];
  for (const url of crawlSeeds({ eventIds: [BOARD_GAMES], months: [centralToday().slice(0, 7)] })) {
    const res = await page.request.get(url, { maxRedirects: 0 });
    if (res.headers()['cache-control'] !== 'private, no-store') wrong.push(`${url}: ${res.status()} ${res.headers()['cache-control']}`);
  }
  expect(wrong).toEqual([]);
  // Still signed in after the crawl, so every request above was a signed-in one.
  await page.goto('/about');
  await expect(await signOutButton(page)).toBeVisible();
});

test('the sign-in transaction is a host-only cookie that lasts ten minutes, and asks for PKCE, state and nonce', async ({ page, context }) => {
  await page.goto('/');
  const asked = page.waitForRequest((r) => r.url().startsWith(`${IDP_ORIGIN}/auth?`));
  await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
  const authorize = new URL((await asked).url());
  expect(authorize.searchParams.get('response_type')).toBe('code');
  expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
  expect(authorize.searchParams.get('code_challenge')).toMatch(/^[\w-]{43}$/);
  expect(authorize.searchParams.get('state')).toMatch(/^[\w-]{20,}$/);
  expect(authorize.searchParams.get('nonce')).toMatch(/^[\w-]{20,}$/);
  await expect(page).toHaveURL(AT_PROVIDER);
  const tx = await cookie(context, '__Host-nwfl-auth');
  expect(tx).toMatchObject({ domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' });
  expect(tx!.expires - Date.now() / 1000).toBeGreaterThan(590);
  expect(tx!.expires - Date.now() / 1000).toBeLessThanOrEqual(600);
});

test('an officer gets the Officer area; a member is told it is not theirs', async ({ page, browser, baseURL }) => {
  await page.goto('/');
  await signIn(page, 'officer');
  await expect(banner(page)).toContainText('Alex Sample');
  await (await openAccount(page)).getByRole('link', { name: 'Officer area' }).click();
  await expect(page.locator('h1')).toHaveText('Officer area');
  await expect(page.getByRole('main')).toContainText('Welcome, Alex Sample.');

  const other = await browser.newContext({ javaScriptEnabled: false, ignoreHTTPSErrors: true, baseURL: baseURL! });
  const memberPage = await other.newPage();
  await memberPage.goto('/');
  await signIn(memberPage, 'member');
  const res = await memberPage.goto('/officer-area');
  expect(res?.status()).toBe(403);
  await expect(memberPage.getByRole('main')).toContainText("This area is for the club's officers.");
  await other.close();
});

test('signing in from the signed-out page goes to the home page', async ({ page }) => {
  await page.goto('/signed-out');
  await signIn(page, 'member');
  await expect(page).toHaveURL(/^https?:\/\/[^/]+\/$/);
  await expect(page.locator('h1')).not.toHaveText("You're signed out");
});

test('the Officer area sends someone not signed in to sign in first', async ({ page }) => {
  await page.goto('/officer-area');
  await expect(page).toHaveURL(AT_PROVIDER);
});

test('signing out expires the session, ends the provider’s session with its own cookie, and keeps text size and theme', async ({ page, context, browserName }) => {
  await page.goto('/about#reader-menu');
  await page.locator('#reader-menu').getByRole('button', { name: 'A+ Larger' }).click();
  await page.locator('#reader-menu').getByRole('button', { name: /^Dark/ }).click();
  await signIn(page, 'member');

  // Every Clear-Site-Data the browser sees, from here to the signed-out page.
  const cleared: string[] = [];
  page.on('response', async (r) => {
    const value = (await r.allHeaders())['clear-site-data'];
    if (value) cleared.push(value);
  });
  // SIGNOUT-A: through the provider's cancel view first, then on to its end-session endpoint.
  const cancelled = page.waitForRequest((r) => r.url().startsWith(`${IDP_ORIGIN}/flows/-/cancel/?`));
  const endSession = page.waitForRequest((r) => r.url().startsWith(`${IDP_ORIGIN}/session/end?`));
  await (await signOutButton(page)).click();
  const cancel = await cancelled;
  const end = await endSession;
  expect(new URL(end.url()).searchParams.get('id_token_hint')).toBeTruthy();
  expect(`${IDP_ORIGIN}${new URL(cancel.url()).searchParams.get('next')}`).toBe(end.url());
  // The provider got its own session cookie: it asks to end that session (with
  // none, it would skip this page). Chromium reports the header too.
  await expect(page.locator('h1')).toHaveText('Sign out of the provider?');
  if (browserName === 'chromium') expect((await end.allHeaders())['cookie']).toMatch(/(^|; )_session=/);
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();

  await expect(page).toHaveURL(/\/signed-out\?done$/);
  await expect(page.locator('h1')).toHaveText("You're signed out");
  await expect(page.locator('html')).toHaveAttribute('data-size', String(SIZES[4]));
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const ours = (await context.cookies()).filter((c) => c.name.startsWith('__Host-'));
  // And, for a minute, the short one by which /signed-out knows the reader came back from the provider.
  expect(ours.filter((c) => c.name !== '__Host-nwfl-signed-out').map((c) => `${c.name}=${c.value}`).sort()).toEqual([`__Host-nwfl-size=${SIZES[4]}`, '__Host-nwfl-theme=dark']);
  await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
  // SIGNOUT: no Clear-Site-Data on the way at all: never "cookies" (nor "*"), and no longer "cache"
  // or "storage" (e2e/signout.spec.ts pins why that is safe). Chromium reports the header on the
  // redirect; WebKit's tooling does not, and test/pages/sign-out.test.ts covers it there.
  expect(cleared).toEqual([]);

  // The provider's session ended: signing in asks who you are again.
  await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
  await expect(page.locator('input[name="login"]')).toBeVisible();
});

test('the stand-in provider’s cancel view is never more lenient than Authentik’s', async ({ request }) => {
  const via = (next: string) => request.get(`${IDP_ORIGIN}/flows/-/cancel/?${new URLSearchParams({ next })}`, { maxRedirects: 0 });
  const location = async (next: string) => {
    const res = await via(next);
    expect(res.status(), next).toBe(302);
    return res.headers()['location'];
  };
  // Its own end-session path goes on unchanged; login_hint is dropped, as Authentik's cancel view drops it.
  expect(await location('/session/end?state=a%2Fb')).toBe('/session/end?state=a%2Fb');
  expect(await location('/session/end?login_hint=someone&state=s')).toBe('/session/end?state=s');
  // Anything else, some of which Authentik would follow, goes to the default sign-out flow: never more lenient.
  for (const next of ['', 'https://evil.example/', '//evil.example/', '/\\evil.example/', '/\t/evil.example/', '/%2F/evil.example/', '/a b', 'session/end', '/elsewhere']) {
    expect(await location(next), next).toBe('/flows/-/default/invalidation/');
  }
});

test('a session cookie kept from before sign-out, sent again, reads as nobody', async ({ page, context }) => {
  await page.goto('/');
  await signIn(page, 'officer');
  const kept = (await cookie(context, '__Host-nwfl-session'))!;
  await (await signOutButton(page)).click();
  await page.getByRole('button', { name: 'Yes, sign me out' }).click();
  await expect(page).toHaveURL(/\/signed-out\?done$/);

  await context.addCookies([kept]);
  for (const path of ['/', '/about']) {
    await page.goto(path);
    await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }), path).toBeVisible();
    await expect(banner(page), path).not.toContainText('Alex Sample');
  }
  await page.goto('/officer-area');
  await expect(page).toHaveURL(AT_PROVIDER);
});

test('sign-out answers a POST only, and only from this site, with a 303 that clears no site data', async ({ page, request, baseURL }) => {
  const get = await page.goto('/sign-out');
  expect(get?.status()).toBe(405);
  const foreign = await request.post('/sign-out', { headers: { Origin: 'https://evil.example' }, maxRedirects: 0 });
  expect(foreign.status()).toBe(403);
  expect(await foreign.text()).toContain('<h1>Sign out did not work</h1>');
  const ours = await request.post('/sign-out', { headers: { Origin: baseURL! }, maxRedirects: 0 });
  expect(ours.status()).toBe(303);
  // SIGNOUT: no Clear-Site-Data, so never "cache" (it stalled the installed app's navigation).
  expect(ours.headers()['clear-site-data']).toBeUndefined();
  // This POST carries no session, so there is no ID token to send, and no return address: the provider takes none then.
  expect(ours.headers()['location']).toBe(`${IDP_ORIGIN}/flows/-/cancel/?next=%2Fsession%2Fend`);
  expect(ours.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value)).toEqual([
    '__Host-nwfl-session=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure',
    '__Host-nwfl-auth=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure',
    '__Host-nwfl-signed-out=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure',
  ]);
});

test('the signed-out page is plain: it checks nothing and sets no cookie', async ({ request }) => {
  // The bare address, whatever comes with it, only decides which of its two addresses to show.
  for (const path of ['/signed-out', '/signed-out?state=anything']) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect([res.status(), res.headers()['location'], res.headers()['cache-control']], path).toEqual([303, '/signed-out?here', 'private, no-store']);
    expect(res.headers()['set-cookie'], path).toBeUndefined();
  }
  for (const path of ['/signed-out?here', '/signed-out?done']) {
    const res = await request.get(path, { maxRedirects: 0 });
    expect(res.status(), path).toBe(200);
    expect(res.headers()['set-cookie'], path).toBeUndefined();
    expect(res.headers()['clear-site-data'], path).toBeUndefined();
    expect(res.headers()['cache-control'], path).toBe('private, no-store');
    // Nothing is known of a visitor who did not come from a sign-out.
    expect(await res.text(), path).toContain('<h1>Signed out of this site</h1>');
  }
});

test.describe('the callback refuses, in plain words', () => {
  test('a cancelled sign-in, without repeating what the provider said', async ({ page }) => {
    await page.goto('/');
    await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
    await page.getByRole('link', { name: '[ Cancel ]' }).click();
    await expect(page).toHaveURL(/\/auth\/callback\?/);
    await expect(page.locator('h1')).toHaveText('We could not sign you in');
    await expect(page.getByRole('main')).toContainText('Sign-in was cancelled.');
    expect(await page.content()).not.toContain('End-User aborted interaction');
  });

  test('a state that is not this browser’s', async ({ page, context }) => {
    // Two sign-ins started; the browser keeps the first one's transaction and
    // comes back from the second: what a forged sign-in link looks like.
    const loginForm = page.locator('input[name="login"]');
    await page.goto('/');
    await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
    await expect(loginForm).toBeVisible();
    const first = (await cookie(context, '__Host-nwfl-auth'))!;
    await page.goto('/');
    await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
    await expect(loginForm).toBeVisible();
    expect((await cookie(context, '__Host-nwfl-auth'))!.value).not.toBe(first.value);
    await context.addCookies([first]);
    await page.locator('input[name="login"]').fill('member');
    await page.locator('input[name="password"]').fill('any');
    await page.getByRole('button', { name: 'Sign-in' }).click();
    await expect(page.locator('h1')).toHaveText('We could not sign you in');
    await expect(page.getByRole('main')).toContainText('does not match the one started in this browser');
    await expect(banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true })).toBeVisible();
  });

  test('a callback used a second time, even with its transaction cookie put back', async ({ page, context }) => {
    let callback = '';
    page.on('request', (r) => {
      if (r.url().includes('/auth/callback?')) callback = r.url();
    });
    await page.goto('/');
    await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
    await expect(page.locator('input[name="login"]')).toBeVisible();
    const tx = (await cookie(context, '__Host-nwfl-auth'))!;
    await page.locator('input[name="login"]').fill('member');
    await page.locator('input[name="password"]').fill('any');
    await page.getByRole('button', { name: 'Sign-in' }).click();
    await expect(banner(page)).toContainText('Jordan Example');

    await context.clearCookies();
    await context.addCookies([tx]);
    // SIGNIN-SLOW: the first time, one fresh sign-in instead, marked in its own transaction (no cookie of its own).
    await page.goto(callback);
    await expect(page.locator('input[name="login"]')).toBeVisible();
    expect(page.url()).toMatch(AT_PROVIDER);
    expect((await context.cookies()).map((c) => c.name).filter((n) => n.startsWith('__Host-nwfl-')).sort()).toEqual(['__Host-nwfl-auth']);
    const freshTx = (await cookie(context, '__Host-nwfl-auth'))!;
    expect(freshTx.value).not.toBe(tx.value);
    await page.locator('input[name="login"]').fill('member');
    await page.locator('input[name="password"]').fill('any');
    await page.getByRole('button', { name: 'Sign-in' }).click();
    await expect(banner(page)).toContainText('Jordan Example');
    // The fresh round's own callback, used again: the page, never another round.
    await context.clearCookies();
    await context.addCookies([freshTx]);
    const replay = await page.goto(callback);
    expect(replay?.status()).toBe(400);
    await expect(page.getByRole('main')).toContainText('has already been used');
    expect(await cookie(context, '__Host-nwfl-session')).toBeUndefined();
  });
});
