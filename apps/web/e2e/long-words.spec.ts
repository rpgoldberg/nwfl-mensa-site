// A name or a title can hold a word longer than a phone is wide: it is broken, never the page widened. And an ordinary
// word at the same place stays whole. The words are put into the page as it is served, so that no other test's names change.
import { expect, test } from '@playwright/test';
import { SIZES } from '../server/prefs.mjs';
import { setPrefs } from './prefs';
import { type Login, signIn } from './signin';
import { BOARD_GAMES } from './stand-in';
import { brokenWords, tooNarrow } from './words';

const SURNAME = 'Featherstonehaughwaytons';
const TITLE = 'Sommerfestvorbereitungsausschusssitzung at https://club.example/how-to-find-the-picnic-by-the-water';
const ORDINARY = 'Announcements: International events, Treasurer, Membership Verification';

interface Place {
  at: string;
  /** The element whose own text it is. */
  text: string;
  long: string;
  /** The sentence it stands in. */
  says?: (words: string) => string;
}
const welcome = (name: string) => `Welcome, ${name}.`;
const PLACES: { who?: Login; places: Place[] }[] = [
  {
    places: [
      { at: '/', text: '.ev .t :is(h2, h3) a', long: TITLE },
      { at: '/events?view=list', text: '.ecard__t h3 a', long: TITLE },
      { at: '/events?view=month', text: '.ecard__t h3 a', long: TITLE },
      { at: '/events?view=week', text: '.ecard__t h3 a', long: TITLE },
      { at: `/events/${BOARD_GAMES}`, text: 'main h1', long: TITLE },
      { at: '/officers', text: '.offices .holder', long: SURNAME },
      { at: '/search?q=picnic', text: '.hit__link', long: TITLE },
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
          for (const { at, text, long, says = String } of places) {
            await page.goto(at);
            const place = page.locator(text).filter({ visible: true }).first();
            await expect(place, at).toBeVisible();
            // The very sentence, not another at its place.
            if (says === welcome) await expect(place, at).toHaveText(/^Welcome, /);
            for (const words of [long, ORDINARY]) {
              await place.evaluate((el, now) => (el.textContent = now), says(words));
              finds.push(...(await tooNarrow(page, `${at} ${text} at ${size} %, ${words.slice(0, 12)}`)));
            }
          }
        }
        expect(finds).toEqual([]);
      });
    }
  });
}

test('the ordinary words of this test are ones the check looks at', async ({ page }) => {
  await page.goto('/about');
  const title = page.getByRole('heading', { level: 1 });
  await title.evaluate((h1, words) => ((h1.textContent = words), (h1.style.width = '2ch'), (h1.style.overflowWrap = 'anywhere')), ORDINARY);
  expect(await brokenWords(page)).toEqual(expect.arrayContaining(ORDINARY.match(/\p{L}+/gu)!));
});
