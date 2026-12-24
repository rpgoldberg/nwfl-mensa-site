// What opens from the bars, the Account menu and the Aa panel, follows the reader's text size; the bars keep theirs. No
// word is broken in it, and on a short screen the menu scrolls inside itself, clear of the bottom bar.
import { type Page, expect, test } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { axe } from './axe';
import { setPrefs } from './prefs';
import { SITE_URL } from './servers';
import { openAccount, signIn } from './signin';
import { PHONE_WIDTHS, tooNarrow } from './words';

const PANEL = '#reader-menu';
const [SMALLEST, , , USUAL, , , LARGEST] = SIZES;

const root = (page: Page) => page.locator('html').evaluate((html) => parseFloat(getComputedStyle(html).fontSize));
const sizes = (page: Page, selector: string) => page.locator(selector).evaluateAll((all) => all.map((el) => parseFloat(getComputedStyle(el).fontSize)));

for (const width of PHONE_WIDTHS) {
  test.describe(`${width} px wide`, () => {
    test.use({ viewport: { width, height: 740 } });

    test('the Account menu: the name, the office and every entry grow with the text, and are never under 16 px', async ({ page, context }) => {
      await page.goto('/');
      await signIn(page, 'long-name');
      for (const size of [SMALLEST, USUAL, LARGEST]) {
        await setPrefs(context, SITE_URL, { size });
        await page.goto('/about');
        const menu = await openAccount(page);
        const text = Math.max(16, await root(page));
        expect(await sizes(page, '.account__panel .hbtn'), `${size} %`).toEqual([text, text, text]);
        expect(await sizes(page, '.account__role'), `${size} %`).toEqual([text]);
        expect((await sizes(page, '.account__who b'))[0], `${size} %`).toBeCloseTo(text * 1.125, 1);
        expect(await tooNarrow(page, `${size} %`)).toEqual([]);
        expect(await sizes(page, '.account__menu > summary'), 'the bar').toEqual([14]);
        for (const entry of await menu.locator('.hbtn:visible').all()) expect((await entry.boundingBox())!.height).toBeGreaterThanOrEqual(48);
        // The whole menu is on the screen, with a margin on both sides.
        const box = (await page.locator('.account__panel').boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(8);
        expect(box.x + box.width).toBeLessThanOrEqual(width - 8);
      }
    });

    test('the Aa panel: its choices and notes grow with the text, and A+ and the slider stay under the finger', async ({ page, context }) => {
      const tops = new Set<number>();
      for (const size of [SMALLEST, USUAL, LARGEST]) {
        await setPrefs(context, SITE_URL, { size });
        // An address of its own each time, so that the page is loaded and not only scrolled.
        await page.goto(`/about?size=${size}${PANEL}`);
        const text = Math.max(16, await root(page));
        for (const part of ['.theme-btn', '.links-btn', '.links-note', 'legend', '.chosen', '.reader-form ~ p', '.reader-form ~ .button']) {
          expect(new Set(await sizes(page, `${PANEL} ${part}`)), `${part} at ${size} %`).toEqual(new Set([text]));
        }
        expect(await tooNarrow(page, `${size} %`)).toEqual([]);
        expect(await axe(page, `${size} %`)).toEqual([]);
        // Above the slider nothing grows: pressed again and again, A+ must not move away from under the finger.
        expect(await sizes(page, `${PANEL} .size-max-note`)).toEqual([16]);
        tops.add(await page.locator(`${PANEL} .sz-row`).evaluate((row, panel) => Math.round(row.getBoundingClientRect().top - document.querySelector(panel)!.getBoundingClientRect().top), PANEL));
      }
      expect([...tops]).toHaveLength(1);
    });
  });
}

test.describe('on a short phone screen with its bottom bar', () => {
  test.use({ viewport: { width: 320, height: 480 } });

  test('the Account menu ends above the bar and scrolls inside itself to Sign out', async ({ page, context }) => {
    await page.goto('/');
    await signIn(page, 'long-name');
    await setPrefs(context, SITE_URL, { size: LARGEST });
    await page.goto('/about');
    const menu = await openAccount(page);
    const bar = (await page.locator('.bottom-nav').boundingBox())!;
    const panel = page.locator('.account__panel');
    const box = (await panel.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(bar.y);
    expect(await panel.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    const last = menu.getByRole('button', { name: 'Sign out' });
    await last.scrollIntoViewIfNeeded();
    const end = (await last.boundingBox())!;
    expect(end.y + end.height).toBeLessThanOrEqual(bar.y);
    // The menu moved, not the page under it.
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    await last.click({ trial: true });
  });
});

test.describe('on a phone turned sideways', () => {
  test.use({ viewport: { width: 480, height: 320 } });

  test('the Account menu ends inside the screen, and shows the whole focus ring of each entry', async ({ page, browserName }) => {
    await page.goto('/');
    await signIn(page, 'long-name');
    await page.goto('/about');
    const menu = await openAccount(page);
    const panel = page.locator('.account__panel');
    const box = (await panel.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(320);
    // Otherwise nothing could be cut.
    expect(await panel.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    // WebKit's Tab skips links by default, as Safari does.
    if (browserName === 'webkit') return;
    const entries = await menu.locator('.account__items .hbtn').all();
    expect(entries.length).toBeGreaterThan(1);
    const whole = async (entry: (typeof entries)[number]) => {
      await expect(entry).toBeFocused();
      const cut = await entry.evaluate((el) => {
        const view = el.closest('.account__panel')!;
        const style = getComputedStyle(el);
        if (style.outlineStyle === 'none') return ['no ring'];
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const at = el.getBoundingClientRect();
        const top = view.getBoundingClientRect().top + view.clientTop;
        return [top - (at.top - ring), at.bottom + ring - (top + view.clientHeight)].filter((px) => px > 0.5).map((px) => `${el.textContent!.trim()}: ${px} px cut`);
      });
      expect(cut).toEqual([]);
    };
    // A press does not focus the button in every browser; the keyboard starts from it.
    await menu.locator('summary').focus();
    for (const entry of entries) {
      await page.keyboard.press('Tab');
      await whole(entry);
    }
    for (const entry of entries.reverse().slice(1)) {
      await page.keyboard.press('Shift+Tab');
      await whole(entry);
    }
  });
});
