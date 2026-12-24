// Seeing a picture set as visitors will, sending it, and approving it: rendered by Astro's container against a stand-in API.
// Every person, office and picture is made up.
import { create } from '@bufbuild/protobuf';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ item: {} as Record<string, unknown>, set: {} as unknown, rule: {} as unknown, ready: undefined as unknown, sent: [] as unknown[], order: [] as string[], approved: [] as unknown[] }));
const settle = (value: unknown) => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<object>()),
  editorApi: () => ({
    offices: () => Promise.resolve([{ id: '11111111-1111-4111-8111-111111111111', slug: 'secretary', title: 'Secretary' }, { id: '22222222-2222-4222-8222-222222222222', slug: 'president', title: 'President' }]),
    getWorkingItem: async () => {
      site.order.push('item asked');
      await new Promise((resolve) => setTimeout(resolve, 5));
      site.order.push('item read');
      return site.item;
    },
    previewWorkingItem: () => Promise.resolve({ title: 'x', summary: '', publicBody: undefined, membersBody: undefined, problems: [] }),
    listItemHistory: () => Promise.resolve([]),
    listOpenEditions: () => Promise.resolve([]),
    getItemLinks: () => Promise.resolve({ links: [], linksSha256: new Uint8Array(32) }),
    confirmLinks: () => Promise.resolve({ notInPiece: [] }),
    markReady: (_as: unknown, ready: unknown) => (site.sent.push(ready), settle(site.ready)),
    approve: (_as: unknown, approval: unknown) => (site.approved.push(approval), Promise.resolve(site.item)),
  }),
  editorReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
}));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({ ...(await actual<object>()), officerPicturesApi: () => ({ set: () => (site.order.push('set asked'), settle(site.set)), rule: () => settle(site.rule) }) }));
vi.mock('../../src/lib/api/officer-events', async (actual) => ({ ...(await actual<object>()), officerEventsApi: () => ({ series: () => Promise.resolve([{ id: '33333333-3333-4333-8333-333333333333', title: 'Wednesday lunch', category: 2 }]) }) }));

import { PicturePeople, PicturePlace, PictureSetVersionSchema, PictureShownTo } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiUnavailable } from '../../src/lib/api/client';
import { EditorRefused, SignInAgain } from '../../src/lib/api/editor';
import { NotConfirmed } from '../../src/lib/api/saving';
import NewsPreview from '../../src/pages/officer-area/news/[id]/preview.astro';
import PreviewPage from '../../src/pages/officer-area/pictures/[id]/preview.astro';
import Review from '../../src/pages/officer-area/approvals/[id].astro';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const OFFICE = '11111111-1111-4111-8111-111111111111';
const [A, B] = ['a', 'b'].map((x) => `${x}0000000-0000-4000-8000-000000000000`) as [string, string];
const HERE = `/officer-area/pictures/${SET}/preview`;
const BASE = '1798000000.000000007';
const officer = (...groups: string[]) => ({ sid: 's', sub: 'u', name: 'Wren Example', groups, officer: true, member: false, enrolee: true, iat: 0, exp: 9e9, sliding: false });
const version = (problems: string[] = []) =>
  create(PictureSetVersionSchema, {
    versionId: 'v', stamp: { updatedAt: { seconds: 1798000000n, nanos: 7 } },
    pictures: [
      { pictureId: A, width: 1600, height: 1200, facts: { caption: 'Lunch', altText: 'Four people eat', people: PicturePeople.NOBODY, shownTo: PictureShownTo.EVERYONE, takenMonth: { year: 2026, month: 10, day: 1 } }, places: [{ place: PicturePlace.HOME }, { place: PicturePlace.EVENT, seriesId: '33333333-3333-4333-8333-333333333333' }], problems },
      { pictureId: B, width: 600, height: 800, facts: { caption: 'Reading day', altText: 'Two people read', shownTo: PictureShownTo.MEMBERS } },
    ],
  });
const working = (status: string) => ({ title: 'Lunch, October', status, number: 1, sendBackNote: '', visibility: 'public', targets: { website: true, newsletter: false, email: false }, editionId: '', markup: '', markupWithheld: false, summary: '', contentHash: new Uint8Array(32).fill(7), callerMayApprove: status === 'ready', callerMayPublish: false, printAsIs: false });

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  Object.assign(site, { item: { id: SET, kind: 'picture_set', officeId: OFFICE, state: 'draft', working: working('draft') }, set: { working: version() }, rule: { setsOpen: true }, ready: {}, sent: [], order: [], approved: [] });
});
async function ask(page: Parameters<AstroContainer['renderToResponse']>[0], path: string, form?: Record<string, string>, session: object = officer('nwfl-officers', 'nwfl-office-secretary')) {
  const request = new Request(`http://localhost${path}`, form ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() } : {});
  const res = await container.renderToResponse(page, { request, params: { id: SET }, locals: { session } as never, routeType: 'page' });
  const html = await res.text();
  return { status: res.status, location: res.headers.get('location'), html, text: html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
}

describe('the preview', () => {
  it('shows each picture at each place, on a phone and on a computer, as the public page has it', async () => {
    const { status, html, text } = await ask(PreviewPage, HERE);
    expect(status).toBe(200);
    expect(text).toContain('This is how visitors will see it.');
    expect(text).toContain('On Home');
    expect(text).toContain('On the page of Wednesday lunch');
    expect(html.match(/class="shot shot--crop crop-center"/g), 'cropped on Home, twice').toHaveLength(2);
    expect(html).toContain(`/officer-area/pictures/${SET}/${A}/1600 1600w`);
    expect(html).not.toContain('src="/pictures/');
    expect(text).toMatch(/From an earlier \w+( hour)?, October 2026/);
    expect(text, 'the second has no place').toContain('No place is chosen for it, so it shows on no page.');
    expect(text).toContain('Only members see this one.');
  });
  it('sends it: to the website alone, and back to the set', async () => {
    const got = await ask(PreviewPage, HERE, { base: BASE });
    expect(got).toMatchObject({ status: 303, location: `/officer-area/pictures/${SET}?done=sent` });
    expect(site.sent).toEqual([{ itemId: SET, targets: { website: true, newsletter: false, email: false } }]);
  });
  it.each([
    ['the set was changed since', () => undefined, { base: '1.000000000' }, 409, 'someone else changed this set'],
    ['something is missing', () => (site.set = { working: version(['Write a caption.']) }), { base: BASE }, 409, 'Write a caption.'],
    ['sets are closed', () => (site.rule = { setsOpen: false }), { base: BASE }, 409, 'This set cannot be sent for approval yet.'],
    ['it was sent already', () => (site.item = { ...site.item, state: 'ready', working: working('ready') }), { base: BASE }, 409, 'It has been sent for approval.'],
  ])('sends nothing when %s', async (_label, arrange, form, status, words) => {
    arrange();
    const got = await ask(PreviewPage, HERE, form);
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(site.sent).toEqual([]);
  });
  it('offers the button only when it can be sent', async () => {
    const offers = async () => (await ask(PreviewPage, HERE)).html.includes('>Send for approval</button>');
    expect(await offers()).toBe(true);
    site.set = { working: version(['Write a caption.']) };
    expect(await offers()).toBe(false);
    site.set = { working: version() };
    site.rule = { setsOpen: false };
    expect(await offers()).toBe(false);
  });
  it('says when it was not sent, and when that is not known', async () => {
    site.ready = new EditorRefused('x', 'Picture 1: Write a caption.');
    expect((await ask(PreviewPage, HERE, { base: BASE })).text).toContain('Picture 1: Write a caption.');
    site.ready = new NotConfirmed('MarkReady');
    const lost = await ask(PreviewPage, HERE, { base: BASE });
    expect(lost.status).toBe(503);
    expect(lost.text).toContain('We could not confirm that this was sent.');
    expect(lost.html).toContain(`href="/officer-area/pictures/${SET}"`);
  });
  it('is for the officers of the set\'s office, signed in', async () => {
    const as = (session: object | undefined) => ask(PreviewPage, HERE, undefined, session as object).catch((error: unknown) => (/route \/404/.test(String(error)) ? { status: 404 } : Promise.reject(error as Error)));
    expect((await ask(PreviewPage, HERE, undefined, null as unknown as object)).status).toBe(303);
    for (const session of [officer('nwfl-members'), officer('nwfl-officers', 'nwfl-office-president')]) expect((await as(session)).status).toBe(404);
  });
  it('says where it stands: approved, or on the site with nothing waiting; and what was taken down', async () => {
    site.item = { ...site.item, state: 'ready', working: working('cleared') };
    expect((await ask(PreviewPage, HERE)).text).toContain('It is approved, and waits for the Webmaster to publish it.');
    site.item = { ...site.item, state: 'published', working: undefined, live: working('published') };
    site.set = { live: create(PictureSetVersionSchema, { versionId: 'v', pictures: [{ pictureId: A, removed: true }], problems: ['Add at least one picture.'] }) };
    const { text, html } = await ask(PreviewPage, HERE);
    expect(text).toContain('This is what is on the site now.');
    expect(text).toContain('This picture is no longer there. Nobody sees it any more.');
    expect(text).toContain('Add at least one picture.');
    expect(html).not.toContain(`${A}/512`);
  });
  it('says when the set cannot be read, or the sign-in ran out, and refuses what is no form', async () => {
    site.set = new ApiUnavailable('x');
    expect((await ask(PreviewPage, HERE)).status).toBe(503);
    site.set = new SignInAgain('x');
    expect((await ask(PreviewPage, HERE)).text).toContain('Your sign-in has run out');
    expect((await ask(PreviewPage, HERE, { base: 'x'.repeat(3000) })).status).toBe(413);
  });
  it('says that nothing was sent when the sign-in ran out as the button was pressed, or the records were away', async () => {
    site.set = new SignInAgain('x');
    const got = await ask(PreviewPage, HERE, { base: BASE });
    expect(got.status).toBe(401);
    expect(got.text).toContain('Your sign-in has run out. Nothing was sent. Sign in again');
    site.set = new ApiUnavailable('x');
    const away = await ask(PreviewPage, HERE, { base: BASE });
    expect([away.status, away.text.includes('Nothing was sent: the site could not reach its records just now.')]).toEqual([503, true]);
    site.set = { working: version() };
    const over = await ask(PreviewPage, HERE, { base: BASE }, null as unknown as object);
    expect(over.location).toBe(`/sign-in?return=${encodeURIComponent(`${HERE}?done=not`)}`);
    expect((await ask(PreviewPage, `${HERE}?done=not`)).text).toContain('Your sign-in had run out, so nothing was sent. If you still want it, press the button again.');
    expect(site.sent).toEqual([]);
  });
  it('is where the editor\'s own preview of a set leads', async () => {
    expect(await ask(NewsPreview, `/officer-area/news/${SET}/preview`)).toMatchObject({ status: 303, location: HERE });
  });
});

describe('the approver\'s page for a set', () => {
  const REVIEW = `/officer-area/approvals/${SET}`;
  const president = officer('nwfl-officers', 'nwfl-office-president');
  beforeEach(() => {
    site.item = { ...site.item, state: 'ready', working: working('ready') };
  });
  it('shows every picture large, with everything said of it', async () => {
    const { html, text } = await ask(Review, REVIEW, undefined, president);
    expect(html).toContain(`src="/officer-area/pictures/${SET}/${A}/1024-jpeg"`);
    expect(html).toContain(`src="/officer-area/pictures/${SET}/${B}/1024-jpeg"`);
    for (const words of ['Nobody can be recognized.', 'Everyone, visitors too.', 'Members only.', 'Not said yet.', 'It shows on Home and on the page of Wednesday lunch.', 'It shows on no page.', 'Four people eat']) expect(text, words).toContain(words);
    expect(text).toContain('Look at this: Not said yet.');
    expect(text).not.toContain('Look at this: Nobody can be recognized.');
    expect(html).toMatch(/value="approve"/);
  });
  it('says which picture was taken down, and what one still lacks', async () => {
    const set = version(['Write a caption.']);
    set.pictures[1]!.removed = true;
    set.pictures[0]!.facts!.altText = '';
    site.set = { working: set };
    const { html, text } = await ask(Review, REVIEW, undefined, president);
    expect(text).toContain('This picture is no longer there. Nobody sees it any more.');
    expect(html).not.toContain(`/${B}/1024-jpeg`);
    expect(text).toContain('Not described yet.');
    expect(text).toContain('Write a caption.');
  });
  it('reads the pictures only after the piece, so what is approved is never newer than what was shown', async () => {
    await ask(Review, REVIEW, undefined, president);
    expect(site.order.indexOf('set asked')).toBeGreaterThan(site.order.lastIndexOf('item read'));
  });
  it('offers nothing to approve when the pictures could not be read', async () => {
    site.set = new ApiUnavailable('x');
    const { status, html, text } = await ask(Review, REVIEW, undefined, president);
    expect(status).toBe(503);
    expect(text).toContain('temporarily unavailable');
    expect(html).not.toMatch(/value="approve"/);
  });
});
