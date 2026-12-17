// The live pages in a browser (W3), read from the stand-in API over gRPC:
// the calendar's list, month grid and event pages, Home, Officers, Finances, Minutes.
import { readFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { banner, signIn } from './signin';
import { FEED_VERSION } from '../src/lib/event-views';
import { NO_ISSUES_SITE_URL } from './servers';
import { BOARD_GAMES, CANARIES, EMPTY_MONTH, centralToday, monthAfter, monthLabel } from './stand-in';

const wide = (width: number | undefined) => (width ?? 0) >= 900;

test.describe('Events, the calendar', () => {
  test('lists what is coming up, each with its time, place and status; a cancelled event stays, marked so', async ({ page }) => {
    await page.goto('/events');
    const list = page.getByRole('list', { name: 'Upcoming events' });
    await expect(list.getByRole('listitem').first()).toBeVisible();
    // Today's lunch reads "Past" once its start time has gone by: check the next one.
    const lunch = list.getByRole('listitem').filter({ hasText: 'Wednesday Lunchers' }).filter({ hasNotText: 'Past' }).first();
    // EVENTS2: the concept's card, the place then its town.
    await expect(lunch).toContainText('11:30 am · Sample Bistro');
    await expect(lunch).toContainText('Destin');
    await expect(lunch).toContainText('Scheduled');
    await expect(list.getByRole('listitem').filter({ hasText: 'Cancelled' }).first()).toContainText('The restaurant is closed for a private party.');
    await expect(list.getByRole('listitem').filter({ hasText: 'Summer picnic planning' })).toContainText('Time to be decided');
    for (const canary of Object.values(CANARIES)) await expect(page.getByText(canary.title)).toHaveCount(0);
    await expect(page.getByText(/members event/i)).toHaveCount(0);
  });

  // W-LOOK2: the table at every width, compact on a phone, the titles in it on a wide screen; EVENTS2: the Month view.
  test('shows the month as a real table on every width; the titles in it on a wide screen', async ({ page }) => {
    await page.goto('/events?view=month');
    const month = centralToday().slice(0, 7);
    const grid = page.getByRole('table', { name: monthLabel(month) });
    await expect(grid).toBeVisible();
    const heads = grid.getByRole('columnheader');
    await expect(heads).toHaveCount(7);
    for (const [i, day] of ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].entries()) await expect(heads.nth(i)).toHaveAccessibleName(day);
    await expect(grid.locator('td[aria-current="date"]')).toHaveCount(1);
    await expect(grid.getByRole('link', { name: /^Wednesday, \d{1,2} \w+(, today)?, 1 event(, cancelled)?: Lunch or meal$/ }).first()).toBeVisible();
    if (wide(page.viewportSize()?.width)) await expect(grid.getByRole('link', { name: /Wednesday Lunchers/ }).first()).toBeVisible();
    else await expect(grid.getByRole('link', { name: /Wednesday Lunchers/ })).toHaveCount(0);
  });

  test('steps to the next month, and back to this one', async ({ page }) => {
    await page.goto('/events?view=month');
    const next = monthAfter(centralToday().slice(0, 7));
    await page.getByRole('navigation', { name: 'Dates' }).getByRole('link', { name: `Next month: ${monthLabel(next)}` }).click();
    await expect(page).toHaveURL(new RegExp(`/events\\?view=month&d=${next}-\\d{2}$`));
    await expect(page.getByRole('table', { name: monthLabel(next) })).toBeVisible();
    await page.getByRole('navigation', { name: 'Dates' }).getByRole('link', { name: /^Previous month: / }).click();
    await expect(page).toHaveURL(new RegExp(`/events\\?view=month&d=${centralToday()}$`));
  });

  test("opens an event: when and where in words, a member's home by its area, who to ask, and the labels explained", async ({ page }) => {
    await page.goto('/events');
    await page.getByRole('list', { name: 'Upcoming events' }).getByRole('link', { name: 'Board games afternoon' }).click();
    await expect(page).toHaveURL(new RegExp(`/events/${BOARD_GAMES}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Board games afternoon');
    const facts = page.locator('dl.facts');
    await expect(facts).toContainText(/When\s*\w+day, \d{1,2} \w+ \d{4}, 2:00 pm to 5:00 pm/);
    await expect(facts).toContainText("A member's home in Okaloosa County. Ask president@nwflorida.us for the address.");
    await expect(facts.getByRole('link', { name: 'president@nwflorida.us' })).toHaveAttribute('href', 'mailto:president@nwflorida.us');
    await expect(page.getByRole('heading', { level: 2, name: 'What the labels mean' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Events' })).toHaveAttribute('href', '/events');
    // As in a11y.spec.ts: at the end of the page the phone's sticky bottom bar is
    // back in its own space; mid-page it overlays a button, which axe counts as a small target.
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const violations = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa', 'wcag2aaa', 'best-practice']).analyze().then((r) => r.violations);
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
  });

  test('Add to my calendar gives that one event as a calendar file', async ({ page, browserName }) => {
    await page.goto(`/events/${BOARD_GAMES}`);
    const add = page.getByRole('link', { name: 'Add to my calendar' });
    await expect(add).toHaveAttribute('href', `/events/${BOARD_GAMES}.ics`);
    // WebKit on an iPhone hands text/calendar to the Calendar app, which a test cannot see; Chromium downloads it.
    test.skip(browserName !== 'chromium', 'the download is checked in Chromium');
    const [download] = await Promise.all([page.waitForEvent('download'), add.click()]);
    expect(download.suggestedFilename()).toMatch(/^board-games-afternoon-\d{4}-\d{2}-\d{2}\.ics$/);
    const text = readFileSync((await download.path())!, 'utf8');
    expect(text).toMatch(/^BEGIN:VCALENDAR\r\n/);
    expect(text.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  });

  // EVENTS2: "Add our calendar", one disclosure closed at first, every address with the feed version.
  const openAdd = (page: Page) => page.locator('details.addcal > summary').click();
  const feed = (host: string) => `webcal://${host}/calendar.ics?v=${FEED_VERSION}`;

  test('offers the whole calendar to subscribe to, and to download', async ({ page, baseURL }) => {
    await page.goto('/events');
    await openAdd(page);
    const host = new URL(baseURL!).host;
    await expect(page.getByRole('link', { name: 'Open in a calendar app (Android: ICSx⁵)' })).toHaveAttribute('href', feed(host));
    await expect(page.getByRole('link', { name: 'Download the calendar file' })).toHaveAttribute('href', '/calendar.ics');
  });

  test('offers Google Calendar on a computer, a plain same-tab link to the same feed', async ({ page, baseURL }) => {
    await page.goto('/events');
    await openAdd(page);
    const host = new URL(baseURL!).host;
    // Hidden where the browser says Android (the Pixel 7 project): public/scripts/events.js puts the Android steps first.
    const google = page.locator('details.addcal [data-not-android] a');
    await expect(google).toHaveText('Google Calendar on a computer');
    await expect(google).not.toHaveAttribute('target', /.+/);
    const url = new URL((await google.getAttribute('href'))!);
    expect(`${url.origin}${url.pathname}`).toBe('https://calendar.google.com/calendar/render');
    expect(url.searchParams.get('cid')).toBe(feed(host));
  });

  test('tells Apple and download readers apart in a short note', async ({ page }) => {
    await page.goto('/events');
    const note = page.locator('details.addcal p.muted');
    await expect(note).toContainText('iPhone, iPad or Mac');
    await expect(note).toContainText("won't update");
    await expect(page.locator('details.addcal')).toContainText('ICSx⁵');
  });

  test('says when a month has no events, and asks the reader to write to the President at the verified address', async ({ page }) => {
    await page.goto(`/events?month=${EMPTY_MONTH}`);
    const empty = page.getByRole('note').filter({ hasText: 'No events are listed' });
    await expect(empty).toHaveText(`No events are listed for ${monthLabel(EMPTY_MONTH)} yet. Check back soon, or ask president@nwflorida.us.`);
    await expect(empty.getByRole('link', { name: 'president@nwflorida.us' })).toHaveAttribute('href', 'mailto:president@nwflorida.us');
  });

  test('the old addresses lead to the new ones: /calendar to /events, an old event page to its new one', async ({ page }) => {
    await page.goto(`/calendar?month=${EMPTY_MONTH}`);
    await expect(page).toHaveURL(new RegExp(`/events\\?month=${EMPTY_MONTH}$`));
    await page.goto(`/calendar/event/${BOARD_GAMES}`);
    await expect(page).toHaveURL(new RegExp(`/events/${BOARD_GAMES}$`));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Board games afternoon');
  });

  test('a signed-in reader sees the same public calendar: the site never passes their token to the API', async ({ page }) => {
    await page.goto('/');
    await signIn(page, 'officer');
    await expect(banner(page)).toContainText('Alex Sample');
    const res = await page.goto('/events');
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('list', { name: 'Upcoming events' }).getByRole('listitem').first()).toBeVisible();
    for (const canary of Object.values(CANARIES)) await expect(page.getByText(canary.title)).toHaveCount(0);
  });
});

test('Home shows this week, the President’s latest report and the announcements, from the API, in the draft’s cards', async ({ page }) => {
  await page.goto('/');
  const week = page.getByRole('region', { name: 'Coming up' });
  await expect(week).toHaveClass(/\bcard\b/);
  await expect(week.getByRole('link', { name: 'Board games afternoon' })).toBeVisible();
  await expect(week.getByRole('link', { name: 'See all events' })).toHaveAttribute('href', '/events');
  const president = page.getByRole('region', { name: /^From the President/ });
  await expect(president).toHaveClass(/\bcard\b/);
  await expect(president.getByRole('heading', { level: 2, name: 'A busy autumn' })).toBeVisible();
  await expect(president).toContainText('Members-only passage, sign in to read.');
  await expect(president.getByRole('link', { name: 'American Mensa' })).toHaveAttribute('href', 'https://www.us.mensa.org/');
  const news = page.getByRole('region', { name: 'Announcements' });
  await expect(news.getByRole('heading', { level: 3 })).toHaveText(['Dues go up in January', 'Helpers wanted']);
  // The draft's other cards: the newsletter, how to join, and Mensa's own sites.
  await expect(page.getByRole('region', { name: 'Pensa Mensa' }).getByRole('link', { name: 'See every issue' })).toHaveAttribute('href', '/news');
  await expect(page.getByRole('region', { name: 'Join Mensa' }).getByRole('link', { name: 'How to join' })).toHaveAttribute('href', '/join');
  await expect(page.getByRole('region', { name: 'Mensa links' }).getByRole('link')).toHaveText(['American Mensa', 'Region 10 of American Mensa', 'Mensa International', 'Our group on Facebook']);
  await expect(page.locator('[data-source="submitted"]').first()).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Sample entries' })).toHaveCount(0);
});

test('Officers lists every office from the API, every holder of a seat with several, and only addresses known to work', async ({ page }) => {
  await page.goto('/officers');
  const roster = page.getByRole('list', { name: 'Officers' });
  await expect(roster.getByRole('listitem')).toHaveCount(8);
  const atLarge = roster.getByRole('listitem').filter({ hasText: 'Member at Large' });
  await expect(atLarge).toContainText('Taylor Sample');
  await expect(atLarge).toContainText('Quinn Example');
  await expect(atLarge.getByRole('link', { name: 'mal@nwflorida.us' })).toHaveAttribute('href', 'mailto:mal@nwflorida.us');
  await expect(roster.getByRole('listitem').filter({ hasText: 'Membership Officer' })).toContainText('Vacant');
  await expect(roster.getByRole('listitem').filter({ hasText: 'Social Chair' })).toContainText('Avery Placeholder (acting)');
  await expect(roster.getByRole('listitem').filter({ hasText: 'Treasurer' })).not.toContainText('@');
  await expect(page.getByRole('note').filter({ hasText: 'Sample entries' })).toHaveCount(0);
});

test('Finances shows each summary the Treasurer published, with the day it was published', async ({ page }) => {
  await page.goto('/finances');
  const q3 = page.getByRole('region', { name: 'July to September' });
  await expect(q3).toContainText('Closing balance: $2,777.35');
  await expect(q3).toContainText(/Published on \w+day, \d{1,2} \w+ \d{4}\./);
  await expect(page.getByRole('region', { name: 'April to June' })).toBeVisible();
  await expect(page.getByRole('note').filter({ hasText: 'Sample entries' })).toHaveCount(0);
});

test.describe('Minutes', () => {
  test('shows each piece officers published, newest first, with its file and the day it was published, and nothing made up', async ({ page }) => {
    await page.goto('/minutes');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1 })).toHaveText('Meeting minutes');
    await expect(main.getByRole('heading', { level: 2 })).toHaveText(['Autumn meeting', 'Summer meeting']);
    const autumn = page.getByRole('region', { name: 'Autumn meeting' });
    await expect(autumn).toContainText('The committee agreed the budget and the picnic.');
    await expect(autumn.getByRole('heading', { level: 3, name: 'Decisions' })).toBeVisible();
    await expect(autumn.getByRole('link', { name: 'Autumn meeting.pdf (PDF)' })).toHaveAttribute('href', '/documents/f0000000-0000-4000-8000-0000000000c1.pdf');
    await expect(autumn).toContainText(/Published on \w+day, \d{1,2} \w+ \d{4}\./);
    const html = await page.content();
    expect(html).not.toMatch(/sample (entries|minutes)|CANARY|minutes-canary/i);
  });

  test('says so plainly when nothing has been published, with no sample', async ({ page }) => {
    await page.goto(`${NO_ISSUES_SITE_URL}/minutes`);
    await expect(page.getByText('No minutes have been published yet.', { exact: true })).toBeVisible();
    expect(await page.content()).not.toMatch(/sample (entries|minutes)/i);
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
    }
  });

  // A piece of minutes has no meeting date, so an old link's #YYYY-MM-DD names nothing here: the reader starts at the top.
  for (const [old, hash] of [['/excom-meeting-minutes-11-nov-2022.html', '#2022-11-11'], ['/excom-meeting-minutes-march-2024.html', '#2024-03']] as const) {
    test(`an old link to one meeting (${hash}) opens the page at the top, without an error`, async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      const res = await page.goto(old);
      expect(res?.status()).toBe(200);
      const at = new URL(page.url());
      expect(at.pathname + at.hash).toBe(`/minutes${hash}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
      expect(errors).toEqual([]);
    });
  }
});
