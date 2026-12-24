// Every page of the site at the largest text, on two phone widths, as each kind of reader sees it. The pages are found
// as a reader finds them, by the links, so a new page is walked without being named here.
import { expect, test, type Page } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { ALL_PAGES } from './pages';
import { setPrefs } from './prefs';
import { patternOf } from './routes';
import { type Login, signIn } from './signin';
import { LINKS, NEWSLETTER } from './stand-in';
import { PHONE_WIDTHS, brokenWords, tooNarrow } from './words';
import { OWN_VISITOR } from './visitor';

// It searches.
test.use(OWN_VISITOR);

/** No page to read: files, and addresses that do something or only pass the reader on. */
const NO_PAGE = /\.(pdf|ics|xml|txt)$|^\/(auth|prefs|sign-in|sign-out|pictures)(\/|$)|\[size\]$/;
/** So many of one kind: an event is like the next, but a draft is not like a published piece. */
const OF_A_KIND = 4;

/** The leaving page is here by its address: the reader puts its links on the page by script, sooner or later. */
const PUBLIC = [...ALL_PAGES, '/governance', '/gone', '/no-such-page', '/search?q=picnic', `/read/${NEWSLETTER.issues[0]!.publicPdf}`, ...[LINKS.web, LINKS.social, LINKS.mail, LINKS.off].map(({ id }) => `/out/${id}`)];
/** Officers and the Admin walk their own area; the rest is the member's. */
const READERS: { who: string; login?: Login; from: string[]; links: string }[] = [
  { who: 'signed out', from: PUBLIC, links: '/' },
  { who: 'member', login: 'member', from: [...PUBLIC, '/account'], links: '/' },
  { who: 'officer', login: 'pictures-officer', from: ['/account', '/officer-area'], links: '/officer-area' },
  { who: 'admin', login: 'admin', from: ['/account', '/officer-area'], links: '/officer-area' },
];

/** What is wrong on the pages this reader comes to, a few of each kind; and how many pages there were. */
async function walk(page: Page, from: readonly string[], links: string): Promise<{ finds: string[]; pages: string[] }> {
  const finds: string[] = [];
  const pages = new Set<string>();
  const kinds = new Map<string, number>();
  const queue = [...from];
  for (let at = queue.shift(); at; at = queue.shift()) {
    const kind = patternOf(at.split('?')[0]!) ?? at;
    if (pages.has(at) || NO_PAGE.test(kind) || (!from.includes(at) && (kinds.get(kind) ?? 0) >= OF_A_KIND)) continue;
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    pages.add(at);
    await page.goto(at);
    finds.push(...(await tooNarrow(page, at)));
    queue.push(...(await page.locator(`a[href^="${links}"]:not([data-viewer] a)`).evaluateAll((all) => all.map((a) => (a as HTMLAnchorElement).pathname + (a as HTMLAnchorElement).search))));
  }
  return { finds, pages: [...pages] };
}

for (const width of PHONE_WIDTHS) {
  test.describe(`at the largest text, ${width} px wide, no word is broken and no page too wide`, () => {
    test.use({ viewport: { width, height: 740 } });

    test.beforeEach(async ({ page, context, baseURL }) => {
      test.setTimeout(180_000);
      await setPrefs(context, baseURL!, { size: SIZES[6] });
      await page.goto('/');
    });

    for (const { who, login, from, links } of READERS) {
      test(who, async ({ page }) => {
        if (login) await signIn(page, login);
        const { finds, pages } = await walk(page, from, links);
        // It went past the pages it was given: the links were followed.
        expect(pages.length).toBeGreaterThan(from.length + 10);
        expect(finds).toEqual([]);
      });
    }

    test('the steps no link leads to: a form with problems, and what is asked before a sign-up is rejected or reopened, or a record erased', async ({ page }) => {
      await signIn(page, 'admin');
      const finds: string[] = [];
      const step = async (at: string, press: string, comes: RegExp) => {
        await page.goto(at);
        await page.getByRole('button', { name: press, exact: true }).first().click();
        await expect(page.getByRole('heading', { name: comes })).toBeVisible();
        finds.push(...(await tooNarrow(page, `${at}, ${press}`)));
      };
      await step('/officer-area/news/new', 'Create draft', /^There is a problem/);
      await step('/officer-area/sign-ups', 'Reject', /^Reject this/);
      await step('/officer-area/sign-ups', 'Reopen', /^Reopen this/);
      await step('/officer-area/member-records', 'Erase this record', /^Erase this record/);
      expect(finds).toEqual([]);
    });

    test('the check sees a broken word, and a page that is too wide', async ({ page }) => {
      await page.goto('/about');
      expect(await tooNarrow(page, 'about')).toEqual([]);
      const title = page.getByRole('heading', { level: 1 });
      const word = (await title.textContent())!.match(/\p{L}{4,}/u)![0];
      await title.evaluate((h1) => ((h1.style.width = '2ch'), (h1.style.overflowWrap = 'anywhere')));
      expect(await brokenWords(page)).toContain(word);
      await page.locator('main').evaluate((main) => (main.style.width = '600px'));
      expect((await tooNarrow(page, 'about')).at(-1)).toMatch(/^about: \d+ px too wide, by [a-z\d]+ "/);
    });
  });
}
