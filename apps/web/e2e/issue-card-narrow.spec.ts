// FOLD-CARD (12-08): on a narrow phone at a large size, signed in as a member, /news's current-issue
// card pushed its words off the right edge and the page scrolled sideways. The card's lines below the
// buttons (the members rule, the public-copy line) fell into the cover's column, which grew to their
// width and left the words none. Only a member's view has those lines, so the public checks never saw it.
// Every width here, at each size and in the default and soft-yellow themes: nothing scrolls sideways,
// the words stay inside the card, and beside a cover they start in the card's left half.
import { expect, test, type Page } from '@playwright/test';
import { SIZES, THEME_COOKIE } from '../server/prefs.mjs';
import { setPrefs } from './prefs';
import { signIn } from './signin';
import { NEWSLETTER } from './stand-in';

const RULE = "Members only, please don't forward";
const current = NEWSLETTER.issues[0]!;
// The narrowest (320), common phones (344, 360, 412), a Fold cover screen at a high pixel ratio (420-476), and wider screens.
const WIDTHS = [320, 344, 360, 412, 420, 440, 476, 600, 768];
// Each width at every text size a reader can choose (SIZES), in the default theme and the soft yellow.
const THEMES = [undefined, 'contrast-yellow'] as const;

interface Fit { overflow: number; cardRight: number; textRight: number; textLeft: number; cardMiddle: number; cover: boolean; childOut: string[] }

async function measure(page: Page): Promise<Fit> {
  return page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('section.card.issue')!;
    const text = card.querySelector<HTMLElement>('.issue-text')!;
    const cover = card.querySelector<HTMLElement>('.cover')!;
    const c = card.getBoundingClientRect();
    const t = text.getBoundingClientRect();
    // Every line of the card, and every link and word in it, within the card's own box.
    const childOut = [...card.querySelectorAll<HTMLElement>(':scope > *, :scope > * > *')]
      .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > c.right + 0.5)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
    return {
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      cardRight: c.right,
      textRight: Math.max(t.right, text.scrollWidth + t.left),
      textLeft: t.left,
      cardMiddle: c.left + c.width / 2,
      cover: getComputedStyle(cover).display !== 'none',
      childOut,
    };
  });
}

for (const login of ['member', 'mixed'] as const) {
  test.describe(`/news current-issue card, signed in (${login})`, () => {
    for (const width of WIDTHS) {
      test(`fits at ${width}px at every size, in the default and soft-yellow themes`, async ({ page, context, baseURL }) => {
        test.setTimeout(120_000);
        await page.setViewportSize({ width, height: 800 });
        await page.goto('/news');
        await signIn(page, login);
        const card = page.getByRole('region', { name: current.title });
        const problems: string[] = [];
        for (const theme of THEMES) {
          for (const size of SIZES) {
            await setPrefs(context, baseURL!, theme ? { size, theme } : { size });
            if (!theme) await context.clearCookies({ name: THEME_COOKIE });
            await page.goto('/news');
            await expect(page.locator('html')).toHaveAttribute('data-size', String(size));
            if (theme) await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            else await expect(page.locator('html')).not.toHaveAttribute('data-theme', /./);
            // The member's lines are there: both copies, and the rule or the public-copy line.
            await expect(card.getByRole('link', { name: /^PDF file/ })).toBeVisible();
            if (login === 'member') {
              await expect(card.getByRole('link', { name: /^Members PDF file/ })).toBeVisible();
              await expect(card.getByText(RULE)).toBeVisible();
            }
            const f = await measure(page);
            const at = `${width}px, ${size} %, ${theme ?? 'default'} theme`;
            if (f.overflow > 0) problems.push(`${at}: the page scrolls sideways by ${f.overflow}px`);
            if (f.textRight > f.cardRight + 0.5) problems.push(`${at}: the words end ${Math.round(f.textRight - f.cardRight)}px past the card`);
            if (f.cover && f.textLeft >= f.cardMiddle) problems.push(`${at}: beside the cover the words start right of the card's middle`);
            for (const el of f.childOut) problems.push(`${at}: ${el} runs past the card`);
          }
        }
        expect(problems).toEqual([]);
      });
    }
  });
}
