// The public-only canary build (PUBLIC_ONLY=true), as deployed on a host under
// a parent domain shared with other apps. Run by playwright.public-only.config.ts
// against that build; the four conditions from the multi-tenancy audit.
import { expect, test, type APIResponse } from '@playwright/test';
import { isHostOnlyCookie, parseCsp } from '../../server/policy.mjs';
import { LINKS_COOKIE, SIZES, SIZE_COOKIE, THEME_COOKIE } from '../../server/prefs.mjs';
import { isSignInPath } from '../../src/lib/access';
import { ALL_PAGES } from '../pages';

const GATED = ['/sign-in', '/sign-out', '/signed-out', '/auth', '/auth/callback', '/auth/callback?code=x&state=y', '/auth/sign-out', '/officer-area', '/officer-area/new', '/officer-area/queue', '/officer-area/sign-ups', '/account'];
const PUBLIC = ALL_PAGES.filter((path) => !isSignInPath(path));

const setCookies = (res: APIResponse) => res.headersArray().filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value);

test('(1) no OIDC client and no session route: every sign-in route is the 404 page, for GET and POST', async ({ request, baseURL }) => {
  for (const path of GATED) {
    const get = await request.get(path, { maxRedirects: 0 });
    expect(get.status(), path).toBe(404);
    expect(await get.text(), path).toContain('Page not found');
    const post = await request.post(path, { headers: { Origin: baseURL! }, form: { code: 'x' }, maxRedirects: 0 });
    expect(post.status(), `POST ${path}`).toBe(404);
  }
});

test('(2) only the __Host- reader cookies are ever set: never a session cookie, never a Domain', async ({ request, baseURL }) => {
  const names = new Set<string>();
  const responses = [
    ...(await Promise.all([...PUBLIC, ...GATED].map((path) => request.get(path, { maxRedirects: 0 })))),
    await request.post('/prefs', { headers: { Origin: baseURL! }, form: { size: 'larger', theme: 'dark', back: '/' }, maxRedirects: 0 }),
  ];
  for (const res of responses) {
    for (const cookie of setCookies(res)) {
      expect(isHostOnlyCookie(cookie), cookie).toBe(true);
      expect(cookie, cookie).not.toMatch(/domain=/i);
      names.add(cookie.split('=')[0]!);
    }
  }
  // The three reader cookies: size, theme and (LINKS L4) the leaving page's choice.
  expect([...names].sort()).toEqual([SIZE_COOKIE, THEME_COOKIE, LINKS_COOKIE].sort());
});

test('(3) no officer- or member-submitted content, and no way to sign in, on any page', async ({ request }) => {
  for (const path of PUBLIC) {
    const html = await (await request.get(path)).text();
    expect(html, path).not.toMatch(/data-source="submitted"/);
    expect(html, path).not.toMatch(/href="\/(sign-in|auth|officer-area|account)\b/);
  }
  // The archive pipeline's items still show.
  expect(await (await request.get('/news')).text()).toMatch(/data-source="pipeline"/);
});

test('(4) the CSP on every response: script-src self only, no unsafe-*, object-src, base-uri and frame-ancestors none', async ({ request }) => {
  for (const path of [...PUBLIC, ...GATED, '/manifest.webmanifest', '/scripts/install.js', '/scripts/size.js']) {
    const policy = (await request.get(path, { maxRedirects: 0 })).headers()['content-security-policy'] ?? '';
    const csp = parseCsp(policy);
    expect(csp['script-src'], path).toEqual(["'self'"]);
    expect(policy, path).not.toMatch(/unsafe-/);
    expect(csp['object-src'], path).toEqual(["'none'"]);
    expect(csp['base-uri'], path).toEqual(["'none'"]);
    expect(csp['frame-ancestors'], path).toEqual(["'none'"]);
    // No sign-in provider to lead a form to.
    expect(csp['form-action'], path).toEqual(["'self'"]);
  }
});

test('(6) with no API, the live pages keep their bundled content: no events, no roster, an empty calendar file', async ({ request }) => {
  for (const path of ['/', '/events', '/officers', '/finances']) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const html = await res.text();
    expect(html, path).not.toMatch(/temporarily unavailable|class="evs"|<table class="month"/);
  }
  // W-LOOK: the calendar says that no events are listed yet, and who to ask, never a bare heading.
  for (const path of ['/', '/events']) {
    const text = (await (await request.get(path)).text()).replace(/<[^>]+>/g, '');
    expect(text, path).toContain('No events are listed');
    expect(text, path).toContain('Check back soon, or ask any of our officers.');
  }
  expect((await request.get('/events.ics')).status()).toBe(200);
  const feed = await request.get('/calendar.ics');
  expect(feed.status()).toBe(200);
  expect(feed.headers()['content-type']).toBe('text/calendar; charset=utf-8');
  const text = await feed.text();
  expect(text).toMatch(/^BEGIN:VCALENDAR\r\n/);
  expect(text).not.toContain('BEGIN:VEVENT');
  expect((await request.get('/events/0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20')).status()).toBe(404);
});

test('the reader still has the header controls, with no Sign in, and the site works', async ({ page }) => {
  await page.goto('/about');
  const banner = page.getByRole('banner');
  await expect(banner.getByRole('link', { name: /^Aa\b/ })).toBeVisible();
  await expect(banner.getByRole('link', { name: 'Sign in' })).toHaveCount(0);
  await expect(page.getByRole('contentinfo').getByRole('link', { name: 'Help', exact: true })).toBeVisible();
  await page.goto('/about#reader-menu');
  await page.locator('#reader-menu').getByRole('button', { name: 'A+ Larger' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-size', String(SIZES[4]));
});

// Every way the challenger found to spell a gated route (.html, encoded
// letters and dots, doubled slashes, a query), for every W4 route, by GET,
// HEAD and POST: a 404, or for GET and HEAD a 301 to the route's one address,
// as any address gets, which is a 404 itself.
const SPELLINGS = (route: string) => {
  const rest = route.slice(2);
  const first = route.charCodeAt(1).toString(16);
  return [route, `${route}.html`, `/%${first}${rest}.html`, `/%${first}${rest}`, `${route}%2ehtml`, `/${route}.html`, `/${route}`, `${route}.html?x=1`, `/.${route}.html`, `${route}/index.html`];
};

test('(5) the gate holds however the path is spelled, for every sign-in route and method', async ({ request, baseURL }) => {
  for (const route of ['/sign-in', '/sign-out', '/signed-out', '/auth/callback', '/officer-area', '/officer-area/new', '/account']) {
    for (const path of SPELLINGS(route)) {
      // Joined by hand: a leading // would otherwise be read as another host.
      const url = `${baseURL}${path}`;
      const get = await request.get(url, { maxRedirects: 0 });
      if (get.status() === 301) expect(get.headers()['location'], `GET ${path}`).toBe(path.endsWith('?x=1') ? `${route}?x=1` : route);
      else {
        expect(get.status(), `GET ${path}`).toBe(404);
        expect(await get.text(), `GET ${path}`).toContain('Page not found');
      }
      expect((await request.head(url, { maxRedirects: 0 })).status(), `HEAD ${path}`).toBe(get.status());
      expect((await request.post(url, { headers: { Origin: baseURL! }, form: { a: 'b' }, maxRedirects: 0 })).status(), `POST ${path}`).toBe(404);
    }
  }
});
