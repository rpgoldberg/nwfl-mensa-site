// What axe finds on the open page: WCAG 2.2 A and AA, AAA (7:1 body text) and best practice, as in a11y.spec.ts.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice'];

/** From the end of the page: in the middle of it a phone's bottom bar lies over controls, which axe counts as small targets. */
export async function axe(page: Page, name: string): Promise<string[]> {
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const { violations } = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return violations.map((v) => `${name}: axe ${v.id}, ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}
