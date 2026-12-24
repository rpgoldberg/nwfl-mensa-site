// A name or a title can hold a word longer than a phone is wide: it is broken, never the page widened. And an ordinary
// word at the same place stays whole. The words are put into the page as it is served, so that no other test's names change.
import { type Page, expect, test } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { setPrefs } from './prefs';
import { type Login, signIn } from './signin';
import { addDays, centralToday, LUNCH_SERIES } from './stand-in';
import { brokenWords, tooNarrow } from './words';
import { OWN_VISITOR } from './visitor';

// It searches.
test.use(OWN_VISITOR);

const SURNAME = 'Featherstonehaughwaytons';
const TITLE = 'Sommerfestvorbereitungsausschusssitzung at https://club.example/how-to-find-the-picnic-by-the-water';
const ORDINARY = 'Announcements: International events, Treasurer, Membership Verification';

/** A Wednesday's lunch, so many weeks after the next one: the next has a text about it, the cancelled one a note beside its status. */
const lunch = (weeks: number) => `/events/${LUNCH_SERIES}_${addDays(centralToday(), ((3 - new Date(`${centralToday()}T00:00:00Z`).getUTCDay() + 7) % 7) + 7 * weeks)}`;
const LUNCH = lunch(1);
const CANCELLED = lunch(2);

interface Place {
  at: string;
  /** The element whose own text it is. */
  text: string;
  long: string;
  /** The sentence it stands in. */
  says?: (words: string) => string;
  /** Where the same title stands a second time. */
  again?: { text: string; says: (words: string) => string };
  /** What is done on the page before the words are there. */
  first?: (page: Page) => Promise<void>;
}
const welcome = (name: string) => `Welcome, ${name}.`;
const REPORT = '/officer-area/news/c0e20000-0000-4000-8000-000000000003';
/** The step before a change of the approval setting: it repeats the reason. Nothing is changed by it. */
async function askForRule(page: Page) {
  const form = page.locator('main form').first();
  await form.getByRole('radio', { checked: false }).first().check();
  await form.getByRole('textbox').fill('A reason');
  await form.getByRole('button', { name: 'Review this change' }).click();
}
const PLACES: { who?: Login; places: Place[] }[] = [
  {
    places: [
      { at: '/', text: '.ev .t :is(h2, h3) a', long: TITLE },
      { at: '/', text: '.ev .t > :is(h2, h3) + p', long: TITLE },
      { at: '/events?view=list', text: '.ecard__t h3 a', long: TITLE },
      { at: '/events?view=month', text: '.ecard__t h3 a', long: TITLE },
      { at: '/events?view=week', text: '.ecard__t h3 a', long: TITLE },
      { at: LUNCH, text: 'main h1', long: TITLE, again: { text: '#about-title', says: (title) => `About ${title}` } },
      { at: LUNCH, text: 'dl.facts div:nth-child(1) dd', long: TITLE },
      { at: LUNCH, text: 'dl.facts div:nth-child(2) dd', long: TITLE },
      { at: LUNCH, text: '#about-title + p', long: TITLE },
      { at: CANCELLED, text: 'main > .status > :not(.chip)', long: TITLE },
      ...['/minutes', '/finances', '/news'].flatMap((at) => ['.item > :is(h2, h3)', '.item > .prose > p'].map((text) => ({ at, text, long: TITLE }))),
      { at: '/officers', text: '.offices .holder', long: SURNAME },
      { at: '/search?q=picnic', text: '.hit__link', long: TITLE },
      { at: '/search?q=picnic', text: '.hit__snippet', long: TITLE },
    ],
  },
  { who: 'newcomer', places: [{ at: '/account', text: 'main .lead', long: SURNAME, says: welcome }] },
  {
    who: 'admin',
    places: [
      { at: '/officer-area', text: 'main .lead', long: SURNAME, says: welcome },
      { at: '/officer-area', text: '.link-list a', long: TITLE },
      { at: '/officer-area/sign-ups', text: '.signup-card .signup-who h2', long: SURNAME },
      { at: '/officer-area/member-records', text: '.record-card .signup-who h2', long: SURNAME },
      { at: REPORT, text: '.report-events__list li p b', long: TITLE },
      { at: REPORT, text: '.report-events__list .status > :not(.chip)', long: TITLE },
      { at: '/officer-area/approval-rules', text: '#review-title ~ p:last-of-type', long: TITLE, first: askForRule, says: (reason) => `Reason: ${reason}` },
    ],
  },
];

for (const width of [320, 360, 375, 390]) {
  test.describe(`${width} px wide`, () => {
    test.use({ viewport: { width, height: 740 } });

    for (const { who, places } of PLACES) {
      test(`a long word in a name or a title keeps the page as wide as the screen, and an ordinary one stays whole: ${who ?? 'signed out'}`, async ({ page, context, baseURL }) => {
        test.setTimeout(120_000);
        await page.goto('/');
        if (who) await signIn(page, who);
        const finds: string[] = [];
        for (const size of SIZES.slice(3)) {
          await setPrefs(context, baseURL!, { size });
          for (const { at, text, long, says = String, again, first } of places) {
            await page.goto(at);
            await first?.(page);
            const place = page.locator(text).filter({ visible: true }).first();
            await expect(place, at).toBeVisible();
            // The very sentence, not another at its place.
            if (says === welcome) await expect(place, at).toHaveText(/^Welcome, /);
            for (const words of [long, ORDINARY]) {
              // The words stand wherever the old ones stood: a title may be on its page more than once.
              await place.evaluate((el, now) => {
                const old = el.textContent!;
                el.textContent = now;
                const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                for (let node = texts.nextNode(); node; node = texts.nextNode()) if (!el.contains(node)) node.textContent = node.textContent!.replaceAll(old, now);
              }, says(words));
              if (again) await expect(page.locator(again.text), at).toHaveText(again.says(words));
              finds.push(...(await tooNarrow(page, `${at} ${text} at ${size} %, ${words.slice(0, 12)}`)));
            }
          }
        }
        expect(finds).toEqual([]);
      });
    }
  });
}

test('on a card under 17.5 text sizes wide the date is above the words, and on a wider one beside them', async ({ page, context, baseURL }) => {
  await setPrefs(context, baseURL!, { size: SIZES[4] });
  for (const [width, above] of [[350, true], [360, false]] as const) {
    await page.setViewportSize({ width, height: 740 });
    await page.goto('/events?view=list');
    const card = page.locator('.ecard').first();
    const cards = await page.locator('.ecards').first().evaluate((el) => el.clientWidth / parseFloat(getComputedStyle(document.documentElement).fontSize));
    expect(cards).toBeGreaterThan(above ? 17 : 17.5);
    expect(cards).toBeLessThan(above ? 17.5 : 18);
    const date = (await card.locator('.dt').boundingBox())!;
    const words = (await card.locator('.ecard__t').boundingBox())!;
    expect(date.y + date.height <= words.y, `${width} px`).toBe(above);
  }
});

test('the ordinary words of this test are ones the check looks at', async ({ page }) => {
  await page.goto('/about');
  const title = page.getByRole('heading', { level: 1 });
  await title.evaluate((h1, words) => ((h1.textContent = words), (h1.style.width = '2ch'), (h1.style.overflowWrap = 'anywhere')), ORDINARY);
  expect(await brokenWords(page)).toEqual(expect.arrayContaining(ORDINARY.match(/\p{L}+/gu)!));
});
