// PUBLISH-TRUTH on the REAL stack (playwright.editor-real.config.ts): what an officer chooses on the form is what the
// site shows. Synthetic data only.
//   P2: the Treasurer writes Minutes, with a members passage, on the form; saves it, sends it, it is approved and
//       published; the public reads it on /minutes without the passage, and a search hit opens it there; a member
//       signed in reads the passage on /minutes, marked not to forward.
//   P1: a Treasurer's summary sent with "Website" unticked is published, and is on no public page or feed, nor a
//       member's /finances; its revision opens with "Website" still unticked.
// Approve and Publish are called on the API with each person's own token, as round-trip.spec.ts does.
import { type Page, expect, test } from '@playwright/test';
import { answerEveryLink, as, content, tokenFor } from './api';
import { createItem, marker, person, publicBodies, saveTop, textBox } from './helpers';

/** Approved by the President and published by the Webmaster, on the API. */
async function approveAndPublish(id: string): Promise<void> {
  await answerEveryLink(id);
  const pToken = await tokenFor('officer');
  const hash = (await content.getWorkingItem({ itemId: id }, as(pToken))).item?.working?.contentHash ?? new Uint8Array();
  await content.approve({ itemId: id, contentHash: hash }, as(pToken));
  const wToken = await tokenFor('webmaster');
  await content.publish({ itemId: id, contentHash: hash }, as(wToken));
}

/** The preview page's Send form: Website ticked or not, then Send for approval. */
async function send(page: Page, id: string, website: boolean): Promise<void> {
  await page.goto(`/officer-area/news/${id}/preview`);
  const box = page.getByRole('checkbox', { name: 'Website' });
  await expect(box).toBeChecked();
  if (!website) await box.uncheck();
  await page.getByRole('button', { name: 'Send for approval' }).click();
  await expect(page).toHaveURL(/\/officer-area\/news\?sent=1$/);
}

test('P2: minutes written on the form reach /minutes; the public reads them without the members passage, a member with it', async ({ browser }) => {
  const pub = marker('minutespub');
  const span = marker('minutesspan');
  const title = `Committee meeting ${marker('t')}`;
  const treasurer = await person(browser, 'treasurer');
  const t = treasurer.page;

  await t.goto('/officer-area/news/new');
  for (const kind of ['Announcement', 'News article', "President's report", 'Minutes', "Treasurer's summary"]) await expect(t.getByRole('radio', { name: kind, exact: true })).toHaveCount(1);
  const id = await createItem(t, title, 'Minutes');
  await textBox(t).fill(`The committee met. ${pub}\n\n:members[The hall key is with ${span}.]`);
  await saveTop(t).click();
  await expect(t.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await send(t, id, true);
  await approveAndPublish(id);

  const bodies = await publicBodies([], pub);
  const minutes = bodies.get('/minutes')!;
  expect(minutes.body).toContain(title);
  expect(minutes.body).toContain(pub);
  for (const [path, { body }] of bodies) expect(body.includes(span), `${path} holds the members passage`).toBe(false);
  const slug = (await content.getWorkingItem({ itemId: id }, as(await tokenFor('treasurer')))).item?.slug ?? '';
  expect(bodies.get(`/search?q=${encodeURIComponent(pub)}`)!.body).toContain(`href="/minutes#minutes-${slug}"`);

  const member = await person(browser, 'member');
  await member.page.goto('/minutes');
  const section = member.page.locator('section.minutes', { has: member.page.getByRole('heading', { name: title }) });
  await expect(section).toContainText(pub);
  await expect(section).toContainText(span);
  await member.page.goto(`/search?q=${encodeURIComponent(pub)}`);
  await member.page.getByRole('link', { name: title }).click();
  await expect(member.page).toHaveURL(new RegExp(`/minutes#minutes-${slug}$`));
  await expect(member.page.getByRole('heading', { name: title })).toBeInViewport();
  await member.context.close();
  await treasurer.context.close();
});

test('P1: a summary sent with Website unticked is published, and is on no public page, feed or search, nor a member’s /finances', async ({ browser }) => {
  const words = marker('printonly');
  const title = `Quarter figures ${marker('t')}`;
  const treasurer = await person(browser, 'treasurer');
  const t = treasurer.page;
  const id = await createItem(t, title, "Treasurer's summary");
  await textBox(t).fill(`Closing balance. ${words}`);
  await saveTop(t).click();
  await expect(t.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  await send(t, id, false);
  await approveAndPublish(id);
  const live = (await content.getWorkingItem({ itemId: id }, as(await tokenFor('treasurer')))).item;
  expect(live?.live?.targets).toMatchObject({ website: false, newsletter: true });

  for (const [path, { body }] of await publicBodies([], words)) {
    expect(body.includes(words), `${path} holds the newsletter-only summary`).toBe(false);
    expect(body.includes(title), `${path} names the newsletter-only summary`).toBe(false);
  }
  const member = await person(browser, 'member');
  for (const path of ['/finances', `/search?q=${encodeURIComponent(words)}`]) {
    const body = await (await member.page.request.get(path)).text();
    expect(body.includes(title), `the member's ${path}`).toBe(false);
  }
  await member.context.close();

  // A revision keeps the choice: the form opens with Website unticked.
  await t.goto(`/officer-area/news/${id}`);
  await textBox(t).fill(`Closing balance, corrected. ${words}`);
  await saveTop(t).click();
  await t.goto(`/officer-area/news/${id}/preview`);
  await expect(t.getByRole('checkbox', { name: 'Website' })).not.toBeChecked();
  await treasurer.context.close();
});
