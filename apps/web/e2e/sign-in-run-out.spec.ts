// A sign-in that has run out, or whose token the API refuses: every page that differs by reader shows the
// public's view and says so once, with a way back in as tall as a button, returning to the same page. The
// pages that are the same for everybody say nothing of it.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { setPrefs } from './prefs';
import { banner, signIn } from './signin';
import { NEWSLETTER } from './stand-in';

const LINE = "Your sign-in has run out. Sign in again to see members' pages.";
const issue = NEWSLETTER.issues[0]!;
const DIFFER = ['/', '/news', '/minutes', '/finances', `/read/${issue.publicPdf}`, `/read/${issue.membersPdf}`, `/out/${'b'.repeat(26)}`];
const SAME = ['/about', '/events', '/officers', '/help', '/privacy', '/search'];

for (const login of ['lapsed', 'refused'] as const) {
  test(`${login}: says it once on each page that differs by reader, and on no other`, async ({ page }) => {
    await page.goto('/about');
    await signIn(page, login);
    for (const path of DIFFER) {
      await page.goto(path);
      const note = page.getByRole('main').getByRole('note').filter({ hasText: 'Your sign-in has run out' });
      await expect(note, path).toHaveCount(1);
      await expect(note, path).toHaveText(LINE);
      const again = note.getByRole('link', { name: 'Sign in again' });
      await expect(again, path).toHaveAttribute('href', `/sign-in?return=${encodeURIComponent(path)}&again=1`);
      expect((await again.boundingBox())!.height, path).toBeGreaterThanOrEqual(44);
      // The way out stays: Sign out is still offered.
      await expect(banner(page).locator('[data-account="signed-in"]'), path).toBeAttached();
    }
    for (const path of SAME) {
      await page.goto(path);
      await expect(page.getByText('Your sign-in has run out'), path).toHaveCount(0);
    }
  });
}

test('the line passes axe in light and dark, and does not widen the page', async ({ page, context, baseURL }) => {
  await page.goto('/about');
  await signIn(page, 'lapsed');
  for (const theme of ['light', 'dark'] as const) {
    await setPrefs(context, baseURL!, { theme });
    await page.goto('/minutes');
    await expect(page.getByText('Your sign-in has run out')).toBeVisible();
    const found = await new AxeBuilder({ page }).include('.run-out').analyze();
    expect(found.violations.map((v) => v.id), theme).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), theme).toBeLessThanOrEqual(0);
  }
});
