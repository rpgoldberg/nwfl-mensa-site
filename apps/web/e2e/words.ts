// Our readers use large text on small phones: no ordinary word may stand on two lines, and no page may be wider than the
// screen. An ordinary word is letters alone, at most 16 of them, which has room on a narrow phone at the largest text; a
// web address or a longer word may be broken there.
import type { Page } from '@playwright/test';
import { SIZE_COOKIE, SIZES } from '../server/prefs.mjs';
import { axe } from './axe';
import { setPrefs } from './prefs';

/** The narrowest phone we promise, and a common one. A page is loaded at its width, as on a phone, never resized to it. */
export const PHONE_WIDTHS = [320, 390] as const;

/** The ordinary words shown on the page that stand on two lines. */
export const brokenWords = (page: Page) =>
  page.evaluate(() => {
    const broken: string[] = [];
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      if (!node.parentElement?.checkVisibility() || node.parentElement.closest('.visually-hidden, script, style, option')) continue;
      for (const { 0: word, index } of (node.textContent ?? '').matchAll(/(?<![^\s“(])\p{L}{2,16}(?![^\s”).,:;?!])/gu)) {
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + word.length);
        if (new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size > 1) broken.push(word);
      }
    }
    return broken;
  });

/** By how many pixels the page is wider than the screen; 0 and less is right. */
export const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** The innermost elements that reach past the screen's edge: what makes a page too wide. */
const pastTheEdge = (page: Page) =>
  page.evaluate(() => {
    const past = (el: Element) => el.checkVisibility() && el.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5;
    const inner = [...document.querySelectorAll('body *')].filter((el) => past(el) && ![...el.children].some(past));
    return inner.slice(0, 3).map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}"`);
  });

/** What is wrong with the open page, in words; nothing when all is well. */
export async function tooNarrow(page: Page, name: string): Promise<string[]> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const finds = [...new Set(await brokenWords(page))].map((word) => `${name}: "${word}" on two lines`);
  const over = await sideways(page);
  return over > 0 ? [...finds, `${name}: ${over} px too wide, by ${(await pastTheEdge(page)).join(', ')}`] : finds;
}

/** What is wrong with this page at the largest text on each phone width, axe's finds with it; the reader's own size is back after it. */
export async function largestText(page: Page, at: string): Promise<string[]> {
  const finds: string[] = [];
  const { origin } = new URL(at, page.url());
  await setPrefs(page.context(), origin, { size: SIZES[6] });
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 740 });
    await page.goto(new URL(at, origin).href);
    finds.push(...(await tooNarrow(page, `${at} at ${width}`)), ...(await axe(page, `${at} at ${width}`)));
  }
  await page.context().clearCookies({ name: SIZE_COOKIE });
  return finds;
}
