// The public pages (W2): About, Join and Governance from content/site/. The
// pages that read the API are in live.spec.ts and news.spec.ts.
import { expect, test } from '@playwright/test';

test.describe('About', () => {
  test('tells the history, and has the sections the old links land on', async ({ page }) => {
    await page.goto('/about');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 2, name: 'Our history' })).toBeVisible();
    await expect(main).toContainText('1987');
    await expect(main).toContainText('Apalachicola River');
    for (const id of ['gifted-youth', 'scholarships']) await expect(page.locator(`#${id}`), id).toHaveCount(1);
  });

  test('keeps the old home page’s outbound links (R1)', async ({ page }) => {
    await page.goto('/about');
    const links = page.getByRole('main').getByRole('link');
    for (const href of ['https://www.us.mensa.org/', 'https://region10.us.mensa.org/', 'https://www.mensa.org/', 'https://www.facebook.com/groups/167192940095851/']) {
      await expect(links.and(page.locator(`[href="${href}"]`)), href).toHaveCount(1);
    }
  });
});

test('Join points to American Mensa, the events and the officers', async ({ page }) => {
  await page.goto('/join');
  const main = page.getByRole('main');
  await expect(main.locator('a[href="https://www.us.mensa.org/join/"]')).toHaveCount(1);
  await expect(main.locator('a[href="/events"]')).toHaveCount(1);
  await expect(main.locator('a[href="/officers"]')).toHaveCount(1);
  await expect(main).toContainText('top 2 percent');
});

test('Governance covers the charter, the bylaws and elections, and links out to American Mensa and Mensa International', async ({ page }) => {
  await page.goto('/governance');
  const main = page.getByRole('main');
  for (const name of ['Our charter', 'Our bylaws', 'Elections']) await expect(main.getByRole('heading', { level: 2, name }), name).toBeVisible();
  await expect(main.locator('a[href="https://www.us.mensa.org/lead/policydocuments/bylaws/"]')).toHaveCount(1);
  await expect(main.locator('a[href="https://www.mensa.org/about-us/"]')).toHaveCount(1);
  await expect(main.locator('.prose a[href="/minutes"]')).toHaveCount(1);
});

// The design draft's About subnav (W-LOOK), on each page it names, the current one marked.
test('About, Officers, Governance, Minutes and Finances share the About subnav', async ({ page }) => {
  for (const path of ['/about', '/officers', '/governance', '/minutes', '/finances']) {
    await page.goto(path);
    const subnav = page.getByRole('navigation', { name: 'About the group' });
    await expect(subnav.getByRole('link'), path).toHaveText(['Who we are', 'Officers', 'Governance', 'Minutes', 'Finances']);
    await expect(subnav.locator('[aria-current="page"]'), path).toHaveAttribute('href', path);
  }
  await page.goto('/join');
  await expect(page.getByRole('navigation', { name: 'About the group' })).toHaveCount(0);
});
