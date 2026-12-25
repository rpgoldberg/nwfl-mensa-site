// Signing in at the local test identity provider (e2e/idp.mjs), as one of its
// made-up people, from any page with the site header; done once the site shows
// them signed in.
import { expect, type Locator, type Page } from '@playwright/test';
import { IDP_ORIGIN } from './servers';

export const AT_PROVIDER = new RegExp(`^${IDP_ORIGIN.replaceAll('.', '\\.')}/`);

export const banner = (page: Page) => page.getByRole('banner');

/** At the provider, wherever the site sent the browser there from: the form filled in and sent. */
export async function atProvider(page: Page, login: Login) {
  await expect(page).toHaveURL(AT_PROVIDER);
  await page.locator('input[name="login"]').fill(login);
  await page.locator('input[name="password"]').fill('any');
  await page.getByRole('button', { name: 'Sign-in' }).click();
}

export type Login = 'member' | 'mixed' | 'officer' | 'pending' | 'long-name' | 'refused' | 'lapsed' | 'articles-down' | 'stale' | 'officer-only' | 'enrolee' | 'enrolee-pending' | 'lapsed-outsider' | 'admin' | 'webmaster' | 'lone-admin' | 'lapsed-admin' | 'newcomer' | 'invitee' | 'approver' | 'turned-down' | 'ended' | 'returned' | 'lone-approver' | 'lone-webmaster' | 'reopen-desktop' | 'reopen-phone' | 'reopen-iphone' | 'seat-only' | 'seat-refused' | 'writer-lapsing' | 'treasurer' | 'two-seats' | 'officer-unverified' | 'officer-recheck' | 'officer-guest' | 'unconfirmed' | 'check-failed' | 'name-confirmed' | 'name-checking' | 'officer-confirmed' | 'pictures-officer' | 'pictures-approver' | 'pictures-admin';

export async function signIn(page: Page, login: Login) {
  await banner(page).getByRole('link', { name: 'Sign in with a passkey', exact: true }).click();
  await atProvider(page, login);
  // Back on the site and signed in, before the test goes anywhere else: the
  // click returns while the provider is still redirecting. W-LOOK2: Sign out
  // is in the row on a wide screen, and in the Account menu below 1200 px.
  await expect(banner(page).locator('[data-account="signed-in"]')).toBeAttached();
  await styled(page);
}

/** The header's Account button (W-LOOK2), the menu's <summary>: shown below 1200 px wide. */
export const accountButton = (page: Page) => page.locator('[data-account-menu] > summary');

/** The signed-in header as its styles show it: the row or the Account button, by the width. Before the styles are there, both are visible. */
async function styled(page: Page) {
  const row = banner(page).locator('.account__inline');
  await expect.poll(async () => (await row.isVisible()) !== (await accountButton(page).isVisible()), { message: 'the header shows its row or the Account button, one of the two' }).toBe(true);
}

/**
 * The signed-in header's controls wherever this width shows them: the Account menu, opened, below
 * 1200 px; the header's own row above it.
 */
export async function openAccount(page: Page): Promise<Locator> {
  const button = accountButton(page);
  await styled(page);
  if (!(await button.isVisible())) return banner(page);
  const menu = page.locator('[data-account-menu]');
  if ((await menu.getAttribute('open')) === null) await button.click();
  await expect(menu).toHaveAttribute('open', '');
  return menu;
}

/** Sign out, wherever this width shows it: in the header's row, or in the Account menu, opened. */
export async function signOutButton(page: Page): Promise<Locator> {
  return (await openAccount(page)).getByRole('button', { name: 'Sign out' });
}
