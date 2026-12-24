// The officers' pages of one picture set, rendered by Astro's container against a stand-in API that keeps one set: what they
// show, what they send, and what they say when a save is not made. Every person, office and picture is made up.
import { type MessageInitShape, create } from '@bufbuild/protobuf';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ item: {} as Record<string, unknown>, set: {} as unknown, rule: {} as unknown, save: undefined as unknown, saved: [] as unknown[][], reader: { bearer: 'x' } as unknown, get: undefined as unknown, made: undefined as unknown, created: [] as unknown[], lists: [] as unknown[], pages: 1, asked: [] as unknown[], offices: undefined as unknown, off: false, leftOut: 0 }));
const settle = (value: unknown) => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<object>()),
  editorApi: () => (site.off ? undefined : {
    offices: () => settle(site.offices ?? [{ id: '11111111-1111-4111-8111-111111111111', slug: 'secretary', title: 'Secretary' }, { id: '22222222-2222-4222-8222-222222222222', slug: 'president', title: 'President' }]),
    listWorkingItems: () => Promise.resolve({ items: [], leftOut: site.leftOut }),
    listSignoffWaiting: () => Promise.resolve(undefined),
    getWorkingItem: () => settle(site.get ?? site.item),
    officerList: (_as: unknown, list: string, page: number) => (site.asked.push([list, page]), Promise.resolve({ items: page === 1 ? site.lists : [], total: site.lists.length, pages: site.pages, leftOut: 0 })),
    createItem: (_as: unknown, item: unknown) => (site.created.push(item), settle(site.made)),
  }),
  editorReader: () => ({ reader: site.reader, lapsed: false }),
}));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({ ...(await actual<object>()), officerPicturesApi: () => ({ set: () => settle(site.set), rule: () => settle(site.rule), save: (...args: unknown[]) => (site.saved.push(args.slice(1)), settle(site.save)) }) }));
vi.mock('../../src/lib/api/officer-events', async (actual) => ({ ...(await actual<object>()), officerEventsApi: () => ({ series: () => Promise.resolve([{ id: '33333333-3333-4333-8333-333333333333', title: 'Wednesday lunch' }]) }) }));

import { PictureNamesRule, PicturePeople, PicturePeopleRule, PicturePlace, PictureSetVersionSchema, PictureShownTo, SetPictureSchema } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiNotFound, ApiUnavailable } from '../../src/lib/api/client';
import { AlreadyMade, DraftChanged, EditorRefused, FormUsed, NotAllowed, SignInAgain } from '../../src/lib/api/editor';
import { NotConfirmed } from '../../src/lib/api/saving';
import News from '../../src/pages/officer-area/news/[id].astro';
import Area from '../../src/pages/officer-area/index.astro';
import List from '../../src/pages/officer-area/pictures/index.astro';
import New from '../../src/pages/officer-area/pictures/new.astro';
import SetPage from '../../src/pages/officer-area/pictures/[id].astro';
import Ask from '../../src/pages/officer-area/pictures/[id]/[picture].astro';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const OFFICE = '11111111-1111-4111-8111-111111111111';
const [A, B, C] = ['a', 'b', 'c'].map((x) => `${x}0000000-0000-4000-8000-000000000000`) as [string, string, string];
const HERE = `/officer-area/pictures/${SET}`;
const officer = (...groups: string[]) => ({ sid: 's', sub: 'u', name: 'Wren Example', groups, officer: true, member: false, enrolee: true, iat: 0, exp: 9e9, sliding: false });
const SECRETARY = officer('nwfl-officers', 'nwfl-office-secretary');
const BASE = '1798000000.000000007';
const version = () =>
  create(PictureSetVersionSchema, {
    versionId: 'v', stamp: { updatedAt: { seconds: 1798000000n, nanos: 7 } },
    pictures: [
      { pictureId: A, width: 800, height: 600, facts: { caption: 'Lunch', altText: 'Four people eat', people: PicturePeople.NOBODY, shownTo: PictureShownTo.EVERYONE }, places: [{ place: PicturePlace.HOME }], problems: [] },
      { pictureId: B, width: 600, height: 800, facts: { shownTo: PictureShownTo.MEMBERS }, problems: ['Write a caption.', 'Say whether a child in it can be recognized.'] },
      { pictureId: C, removed: true },
    ],
  });

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  Object.assign(site, {
    item: { id: SET, kind: 'picture_set', officeId: OFFICE, state: 'draft', working: { title: 'Lunch, October', status: 'draft', sendBackNote: '' } }, set: { working: version() }, rule: { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: false },
    save: version(), saved: [], reader: { bearer: 'x' }, get: undefined, made: { id: SET }, created: [], lists: [], pages: 1, asked: [], offices: undefined, off: false, leftOut: 0,
  });
});
type Page = Parameters<AstroContainer['renderToResponse']>[0];
async function ask(page: Page, path: string, { params = {}, form, session = SECRETARY as object | null }: { params?: Record<string, string>; form?: Record<string, string>; session?: object | null } = {}) {
  const request = new Request(`http://localhost${path}`, form ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() } : {});
  try {
    const res = await container.renderToResponse(page, { request, params, locals: { session: session ?? undefined } as never, routeType: 'page' });
    const html = await res.text();
    return { status: res.status, location: res.headers.get('location') ?? '', cache: res.headers.get('cache-control'), cookies: res.headers.getSetCookie(), html, text: html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
  } catch (error) {
    // The container has no 404 page to go on to.
    if (/route \/404/.test(String(error))) return { status: 404, location: '', cache: '', cookies: [] as string[], html: '', text: '' };
    throw error;
  }
}
const set = (options = {}, query = '') => ask(SetPage, HERE + query, { params: { id: SET }, ...options });
const picture = (id: string, options = {}, query = '') => ask(Ask, `${HERE}/${id}${query}`, { params: { id: SET, picture: id }, ...options });

describe('who may open a set', () => {
  const PAGES = [['the set', set], ['a picture\'s questions', (o = {}) => picture(A, o)]] as const;
  it.each(PAGES)('%s: signed out goes to sign in; a member, another office and another kind of piece find nothing', async (_label, open) => {
    expect(await open({ session: null })).toMatchObject({ status: 303, location: expect.stringContaining('/sign-in?return=') as string });
    for (const session of [officer('nwfl-members'), officer('nwfl-officers', 'nwfl-office-president'), officer('nwfl-webmaster')]) expect((await open({ session })).status).toBe(404);
    site.item = { ...site.item, kind: 'article' };
    expect((await open()).status).toBe(404);
    site.get = new ApiNotFound('x');
    expect((await open()).status).toBe(404);
  });
  it.each(PAGES)('%s: a sign-in that ran out, and an API that is away, are said', async (_label, open) => {
    site.get = new SignInAgain('x');
    expect((await open()).text).toContain('Your sign-in has run out');
    site.get = new ApiUnavailable('x');
    expect((await open()).status).toBe(503);
  });
});

it('opens on its own page when its address in the editor is asked for', async () => {
  expect(await ask(News, `/officer-area/news/${SET}`, { params: { id: SET } })).toMatchObject({ status: 303, location: HERE });
});

describe('the set', () => {
  it('shows each picture large, what it lacks as links to the questions, and that sets are closed', async () => {
    const { status, cache, html, text } = await set();
    expect([status, cache]).toEqual([200, 'private, no-store']);
    expect(text).toContain('Event pictures come soon. This set cannot be sent for approval yet.');
    expect(html).toContain(`src="${HERE}/${A}/512"`);
    expect(html).toContain('alt="Four people eat"');
    expect(html).toContain('alt="Picture 2, not described yet"');
    expect(html).toContain(`<a href="${HERE}/${B}#q-caption">Write a caption.</a>`);
    expect(html).toContain(`<a href="${HERE}/${B}#q-child">`);
    expect(text).toContain('Nothing is missing.');
    expect(text).toContain('This picture is no longer there. Nobody sees it any more.');
    expect(html).not.toContain(`${C}/512`);
    site.rule = { setsOpen: true };
    expect((await set()).text).not.toContain('cannot be sent for approval yet');
  });
  it('moves a picture, and sends the whole draft with the version it showed', async () => {
    const got = await set({ form: { do: 'later', picture: A, base: BASE } });
    expect(got).toMatchObject({ status: 303, location: `${HERE}?done=moved#picture-${A}` });
    expect(site.saved[0]!.slice(0, 2)).toEqual([SET, BASE]);
    expect((site.saved[0]![2] as { pictureId: string }[]).map((p) => p.pictureId)).toEqual([B, A]);
  });
  it('asks once more before a picture leaves the draft, and says what that does not change', async () => {
    const asked = await set({}, `?out=${B}`);
    expect(asked.text).toContain('Take picture 2 out of this set?');
    expect(asked.text).toContain('What visitors see now does not change.');
    expect(site.saved).toEqual([]);
    expect((await set({ form: { do: 'out', picture: B, base: BASE } })).location).toBe(`${HERE}?done=out`);
    expect((site.saved[0]![2] as { pictureId: string }[]).map((p) => p.pictureId)).toEqual([A]);
  });
  it.each([
    ['an older version', { do: 'later', picture: A, base: '1.000000000' }],
    ['a picture that is not there', { do: 'out', picture: 'nonsense', base: BASE }],
    ['something else to do', { do: 'sell', picture: A, base: BASE }],
  ])('sends nothing for %s', async (_label, form) => {
    const got = await set({ form });
    expect(got.status).toBe(409);
    expect(got.text).toContain('Nothing was saved: someone else changed this set since you opened it.');
    expect(site.saved).toEqual([]);
  });
});

const FAILURES: [Error, number, string][] = [
  [new DraftChanged('x'), 409, 'someone else changed this set'],
  [new EditorRefused('x', 'Two pictures are at the same place. Choose one of them.'), 400, 'Nothing was saved: Two pictures are at the same place.'],
  [new NotAllowed('x'), 403, 'only the office of this set'],
  [new ApiNotFound('x'), 404, 'no longer there'],
  [new SignInAgain('x'), 401, 'Your sign-in has run out'],
  [new ApiUnavailable('x'), 503, 'Nothing was saved: the site could not reach its records'],
  [new NotConfirmed('SavePictureSet'), 503, 'We could not confirm that this was saved.'],
];

describe('a change to the set that was not made', () => {
  it.each(FAILURES)('is said, and the set still shown: %s', async (error, status, words) => {
    site.save = error;
    const got = await set({ form: { do: 'later', picture: A, base: BASE } });
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(got.html).toContain(`src="${HERE}/${A}/512"`);
  });
  it('is said when the sign-in ran out: nothing was changed; and after a sign-in that ended whole, on the way back', async () => {
    const form = { do: 'later', picture: A, base: BASE };
    site.get = new SignInAgain('x');
    const got = await set({ form });
    expect(got.status).toBe(401);
    expect(got.text).toContain('Your sign-in has run out. Nothing was changed. Sign in again');
    site.get = new ApiUnavailable('x');
    const away = await set({ form });
    expect([away.status, away.text.includes('Nothing was changed: the site could not reach its records just now.')]).toEqual([503, true]);
    site.get = undefined;
    const back = new URL((await set({ form, session: null })).location, 'http://localhost').searchParams.get('return')!;
    expect(back).toBe(`${HERE}?done=not`);
    expect((await set({}, '?done=not')).text).toContain('Your sign-in had run out, so nothing was changed. If you still want it, press the button again.');
    expect((await set({ session: null })).location).toBe(`/sign-in?return=${encodeURIComponent(HERE)}`);
    expect(site.saved).toEqual([]);
  });
  it('is refused for a form that is none', async () => {
    const request = { form: { do: 'x'.repeat(3000) } };
    expect((await set(request)).status).toBe(413);
    expect((await picture(A, { form: { alt: 'x'.repeat(17 * 1024) } })).status).toBe(413);
  });
});

describe('where a set stands', () => {
  const standing = async (more: object, state = 'draft') => {
    site.item = { ...site.item, state, working: { title: 'Lunch, October', status: 'draft', sendBackNote: '', ...more } };
    return (await set()).text;
  };
  it('is said: sent back with its note, waiting, approved', async () => {
    expect(await standing({ sendBackNote: 'Please crop the second one.' })).toContain('Please crop the second one.');
    expect(await standing({ status: 'ready' }, 'ready')).toContain('It is waiting for approval.');
    expect(await standing({ status: 'cleared' }, 'ready')).toContain('It is approved.');
  });
  it('is said after a change, and an empty set asks for its first pictures', async () => {
    expect((await set({}, '?done=moved')).text).toContain('Moved.');
    expect((await set({}, '?done=out')).text).toContain('Taken out of this set.');
    expect((await set({}, '?done=saved')).text).toContain('Your answers are saved.');
    site.set = { working: create(PictureSetVersionSchema, { versionId: 'v', problems: ['Add at least one picture.'] }) };
    const { text, html } = await set();
    expect(text).toContain('Add the first pictures');
    expect(text).toContain('Add at least one picture.');
    expect(html).not.toContain('/preview"');
  });
});

describe('the way on to the questions', () => {
  const holding = (...pictures: MessageInitShape<typeof SetPictureSchema>[]) => (site.set = { working: create(PictureSetVersionSchema, { versionId: 'v', stamp: { updatedAt: { seconds: 1798000000n, nanos: 7 } }, pictures }) });
  const next = async (...more: Parameters<typeof holding>) => {
    if (more.length > 0) holding(...more);
    return set({}, '?go=questions');
  };
  it('goes to the first picture with an open question, past one that is complete and one that was taken down', async () => {
    expect(await next()).toMatchObject({ status: 303, location: `${HERE}/${B}` });
    expect((await next({ pictureId: C, removed: true, problems: ['Write a caption.'] }, { pictureId: A, problems: ['Write a caption.'] })).location).toBe(`${HERE}/${A}`);
  });
  it('is the set itself when nothing is open', async () => {
    const got = await next({ pictureId: A, width: 8, height: 6, problems: [] });
    expect([got.status, got.text.includes('Nothing is missing.')]).toEqual([200, true]);
  });
  it('says "Change the answers" where nothing is missing, and "Answer the questions" where something is', async () => {
    const { text } = await set();
    expect([...text.matchAll(/(Change the answers|Answer the questions) about (picture \d)/g)].map((m) => [m[1], m[2]])).toEqual([['Change the answers', 'picture 1'], ['Answer the questions', 'picture 2']]);
  });
  it('says in its own words who took it or gave it to us', async () => {
    holding({ pictureId: A, problems: ['Say who took it.'] });
    const { html } = await set();
    expect(html).toMatch(/#q-rights"[^>]*>Say who took it or gave it to us\.</);
  });
});

describe('the questions', () => {
  it('asks who took it, or who gave it to us, and what to write when nobody knows', async () => {
    const { text } = await picture(B);
    for (const words of ['Yes, I took it myself', 'Yes, somebody else took it or gave it to us, and we may use it', 'Who took it, or who gave it to us?', 'Officers see this; it stands on no page. If you do not know who took it, write who gave it to us.']) expect(text).toContain(words);
  });
  const said = { base: BASE, alt: 'Two people read', caption: 'Reading day', month: '10', year: '2026', rights: 'own', people: 'nobody', names: 'none', child: 'no', home: 'no', details: 'no', shown: 'members', place_event: 'on', placeSeries: '33333333-3333-4333-8333-333333333333' };
  it('has nothing ticked that nobody answered, says how many are open in each part, and what the group decided', async () => {
    const { html, text } = await picture(B);
    const ticked = [...html.matchAll(/<input type="(?:radio|checkbox)"[^>]*\bchecked[^>]*>/g)].map((m) => /id="([^"]+)"/.exec(m[0])![1]);
    expect(ticked).toEqual(['shown-members']);
    expect(text).toContain('About picture 2 of 2');
    expect([...text.matchAll(/(Still (?:open when you last saved|to answer): \d|All answered)\./g)].map((m) => m[1])).toEqual(['Still to answer: 4', 'Still to answer: 5', 'All answered']);
    // Something of the first one was saved.
    expect((await picture(A)).text).toContain('Still open when you last saved: 2.');
    expect(text).toContain('A picture is used only when everybody who can be recognized said yes.');
    expect(text).toContain('No names stand under public pictures.');
    site.rule = { people: PicturePeopleRule.NOT_NEEDED, names: PictureNamesRule.FIRST_NAMES_AGREED };
    expect((await picture(B)).text).toContain('without asking first');
  });
  it('sends the answers, the other pictures as they are, and goes back to the set or on to the next', async () => {
    expect((await picture(B, { form: said })).location).toBe(`${HERE}?done=saved#picture-${B}`);
    const [, base, entries] = site.saved[0] as [string, string, { pictureId: string; facts: Record<string, unknown>; places: { place: number }[] }[]];
    expect(base).toBe(BASE);
    expect(entries.map((e) => e.pictureId)).toEqual([A, B]);
    expect(entries[0]).toMatchObject({ facts: { caption: 'Lunch' }, places: [{ place: PicturePlace.HOME }] });
    expect(entries[1]).toMatchObject({ facts: { caption: 'Reading day', altText: 'Two people read', people: PicturePeople.NOBODY }, places: [{ place: PicturePlace.EVENT }] });
    expect((await picture(A, { form: { ...said, go: 'next' } })).location).toBe(`${HERE}/${B}?done=saved`);
    expect((await picture(B, { form: { ...said, go: 'next' } })).location, 'the last one').toBe(`${HERE}?done=saved#picture-${B}`);
  });
  it.each(FAILURES)('keeps the answers when it is not saved: %s', async (error, status, words) => {
    site.save = error;
    const got = await picture(B, { form: said });
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(got.html).toContain('value="Reading day"');
    expect(got.html).toMatch(/id="child-no"[^>]*checked/);
    // No count or "All answered." says that it was saved; and where that is not known, nothing says that it was not.
    expect(got.text).toContain('Your answers stand below.');
    expect(got.text.includes('Not saved yet.')).toBe(!(error instanceof NotConfirmed));
    expect(got.text).not.toMatch(/Still open when|Still to answer|All answered|You can save at any time/);
  });
  it('keeps them too when somebody changed the set, when the sign-in is gone, and when the form itself is wrong', async () => {
    const stale = await picture(B, { form: { ...said, base: '1.000000000' } });
    expect(stale).toMatchObject({ status: 409 });
    expect(stale.text).toContain('Your answers are still here.');
    expect(stale.html, 'the base stays the old one').toContain('value="1.000000000"');
    const wrong = await picture(B, { form: { ...said, year: '', consentOn: 'soon' } });
    expect(wrong.status).toBe(400);
    expect(wrong.text).toContain('Choose both the month and the year.');
    expect(wrong.html).toContain('<a href="#consentOn">');
    expect(wrong.text).toContain('Not saved yet. Your answers stand below.');
    expect(wrong.text).not.toMatch(/Still open when|Still to answer|All answered/);
    site.get = new SignInAgain('x');
    const out = await picture(B, { form: said });
    expect(out.status).toBe(401);
    expect(out.html).toContain('value="Reading day"');
    expect(site.saved).toEqual([]);
  });
  it('ties each mistake to its field, for who does not see the list at the top; and nothing when there is none', async () => {
    const { html } = await picture(B, { form: { ...said, alt: 'x'.repeat(201), caption: 'x'.repeat(201), credit: 'x'.repeat(121), year: '', consentOn: 'soon', placeSeries: '' } });
    const tag = (id: string) => new RegExp(`<(?:input|textarea|select)[^>]*\\bid="${id}"[^>]*>`).exec(html)![0];
    for (const [id, error] of [['alt', 'alt'], ['caption', 'caption'], ['credit', 'credit'], ['month', 'month'], ['year', 'month'], ['consentOn', 'consentOn'], ['placeSeries', 'placeSeries']] as const) {
      expect(tag(id), id).toContain('aria-invalid="true"');
      expect(tag(id), id).toMatch(new RegExp(`aria-describedby="[^"]*\\b${error}-error`));
      expect(html, id).toContain(`id="${error}-error"`);
    }
    expect(tag('alt'), 'the hint stays').toContain('alt-hint');
    const right = (await picture(B)).html;
    expect(right).not.toContain('aria-invalid');
    expect(right).not.toContain('-error');
  });
  it('keeps them when the session itself is gone, and reads nothing of the set', async () => {
    const out = await picture(B, { form: { ...said, consentOffice: OFFICE }, session: null });
    expect(out.status).toBe(401);
    expect(out.text).toContain('Your sign-in has run out, so nothing was saved. Your answers are still here.');
    expect(out.html).toContain('value="Reading day"');
    expect(out.html).toMatch(/id="child-no"[^>]*checked/);
    expect(out.html).toContain(`<option value="${OFFICE}" selected`);
    expect(out.html).toContain(`value="${BASE}"`);
    for (const theirs of ['Lunch, October', 'Four people eat', 'Secretary', `/${B}/512`]) expect(out.html, theirs).not.toContain(theirs);
    expect(site.saved).toEqual([]);
    expect((await picture(B, { form: { alt: 'x'.repeat(17 * 1024) }, session: null })).status).toBe(413);
    expect(out.text).toContain('Not saved yet. Your answers stand below.');
    expect(out.text).not.toMatch(/Still open when|Still to answer|All answered/);
  });
  it('gives answers back to the very request that sent them, and to nothing after it: not stored, in no cache, in no cookie', async () => {
    const typed = { ...said, caption: 'Typed after the session ended' };
    const out = await picture(B, { form: typed, session: null });
    expect(out.html).toContain(typed.caption);
    expect([out.cache, out.cookies, out.location]).toEqual(['private, no-store', [], '']);
    expect(site.saved).toEqual([]);
    expect((await picture(B, { session: null })).location, 'asked for again').toContain('/sign-in?return=');
    for (const later of [await picture(B), await picture(B, { form: { base: BASE, alt: 'Another person' }, session: null })]) {
      expect(later.html).toContain('id="caption"');
      expect(later.html).not.toContain(typed.caption);
    }
  });
  it('keeps an event and an office that are no longer listed as choices', async () => {
    const gone = '44444444-4444-4444-8444-444444444444';
    site.get = undefined;
    const { html } = await picture(B, { form: { ...said, series: gone, consentOffice: gone, year: '' } });
    expect(html.match(new RegExp(`<option value="${gone}" selected`, 'g'))).toHaveLength(2);
  });
  it('is not there for a picture that is none, or was taken down', async () => {
    expect((await picture(C)).status).toBe(404);
    expect((await picture('nonsense')).status).toBe(404);
  });
});

it('the officer area says beside the counts how many pieces it cannot count, and nothing when there are none', async () => {
  const area = async () => (await ask(Area, '/officer-area')).text;
  expect(await area()).not.toContain('cannot show yet');
  site.leftOut = 2;
  expect(await area()).toContain('2 pieces of a kind this page cannot show yet.');
});

describe('while picture sets are closed', () => {
  const CLOSED = { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: false };
  const area = async (session: object) => (await ask(Area, '/officer-area', { session })).html.includes('href="/officer-area/pictures"');
  const start = (form?: Record<string, string>) => ask(New, '/officer-area/pictures/new?form=9b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20', form ? { form } : {});
  it.each([['closed', CLOSED], ['not known to be open', new ApiUnavailable('x')]])('(%s) nobody is sent to them, and none can be started: one line says why', async (_label, rule) => {
    site.rule = rule;
    expect(await area(SECRETARY)).toBe(false);
    for (const page of [await ask(List, '/officer-area/pictures'), await start()]) {
      expect(page.text).toContain('Event pictures come soon. No set can be started yet.');
      expect(page.html).not.toContain('Start a new set</a>');
      expect(page.html).not.toContain('name="title"');
    }
    const sent = await start({ title: 'Lunch in October' });
    expect(sent.status).toBe(409);
    expect(sent.text).toContain('Event pictures come soon.');
    expect(site.created).toEqual([]);
  });
  it('that is the one answer to whatever an older page sends: no office, no title, a whole form, or far too much', async () => {
    site.rule = CLOSED;
    const send = (form: Record<string, string>) => ask(New, '/officer-area/pictures/new?form=9b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20', { form, session: officer('nwfl-admin') });
    for (const form of [{ title: 'Lunch in October' }, { title: '' }, { title: 'Lunch in October', office: OFFICE }, { title: 'x'.repeat(9000) }]) {
      const got = await send(form);
      expect(got.status).toBe(409);
      expect(got.text).toContain('It was not made.');
      expect(got.text).toContain('Event pictures come soon. No set can be started yet.');
      expect(got.text).not.toContain('Problem:');
    }
    expect(site.created).toEqual([]);
    site.rule = { ...CLOSED, setsOpen: true };
    expect((await send({ title: 'Lunch in October' })).status, 'open, the office is asked for').toBe(400);
    expect((await send({ title: 'Lunch in October', office: OFFICE })).status, 'and the whole form makes one').toBe(303);
  });
  it('and once they are open, all of it is there, for whom the pages admit', async () => {
    site.rule = { ...CLOSED, setsOpen: true };
    expect(await area(SECRETARY)).toBe(true);
    expect((await ask(List, '/officer-area/pictures')).text).toContain('Start a new set');
    expect((await start({ title: 'Lunch in October' })).status).toBe(303);
  });
  it('in the API alone (an older page, a second tab): its reason is said', async () => {
    site.rule = { ...CLOSED, setsOpen: true };
    site.made = new EditorRefused('CreateItem', 'Picture sets are not open yet.');
    expect((await start({ title: 'Lunch in October' })).text).toContain('It was not made: Picture sets are not open yet.');
  });
});

describe('the list and a new set', () => {
  beforeEach(() => void (site.rule = { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: true }));
  it('lists the sets of the person\'s offices, and nothing else', async () => {
    const piece = (more: object) => ({ id: SET, kind: 'picture_set', officeId: OFFICE, state: 'draft', working: { title: 'Lunch, October', status: 'draft', sendBackNote: '' }, ...more });
    site.lists = [piece({}), piece({ kind: 'article', working: { title: 'An article', status: 'draft', sendBackNote: '' } }), piece({ officeId: '22222222-2222-4222-8222-222222222222', working: { title: 'Theirs', status: 'draft', sendBackNote: '' } })];
    const { html, text } = await ask(List, '/officer-area/pictures');
    expect(html).toContain(`href="${HERE}"`);
    expect(text).toContain('Lunch, October');
    expect(text).not.toContain('An article');
    expect(text).not.toContain('Theirs');
    expect((await ask(List, '/officer-area/pictures', { session: officer('nwfl-members') })).status).toBe(404);
    expect((await ask(List, '/officer-area/pictures', { session: officer('nwfl-webmaster') })).text).toContain('You hold no office that adds pictures');
  });
  it('reads every page there is, up to four, and says where older sets are', async () => {
    site.pages = 6;
    expect((await ask(List, '/officer-area/pictures')).text).toContain('Older sets are under Our news');
    expect(site.asked).toEqual([['news', 1], ['news', 2], ['news', 3], ['news', 4]]);
  });
  it('says when it cannot be read, and sends the signed-out to sign in', async () => {
    expect((await ask(List, '/officer-area/pictures', { session: null })).status).toBe(303);
    site.rule = new ApiUnavailable('x');
    site.lists = [{ id: SET, kind: 'picture_set', officeId: OFFICE, state: 'draft', working: { title: 'Lunch, October', status: 'draft', sendBackNote: '' } }];
    expect((await ask(List, '/officer-area/pictures')).text, 'the rule alone is no reason to hide a set there is').toContain('Lunch, October');
    site.offices = new ApiUnavailable('x');
    expect((await ask(List, '/officer-area/pictures')).status).toBe(503);
    site.offices = new SignInAgain('x');
    expect((await ask(List, '/officer-area/pictures')).text).toContain('Your sign-in has run out');
    site.reader = undefined;
    expect((await ask(List, '/officer-area/pictures')).text).toContain('Your sign-in has run out');
    site.off = true;
    expect((await ask(List, '/officer-area/pictures')).status).toBe(503);
  });
  const FORM = '9b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
  const make = (form: Record<string, string>) => ask(New, `/officer-area/pictures/new?form=${FORM}`, { form });
  it('makes a set by its title, with the form\'s own id, and goes on to its pictures', async () => {
    expect((await ask(New, '/officer-area/pictures/new')).location).toMatch(/\/new\?form=/);
    expect((await make({ title: ' Lunch in October ' })).location).toBe(`${HERE}/add`);
    expect(site.created).toEqual([{ kind: 'picture_set', officeId: OFFICE, slug: 'pictures-lunch-in-october', title: 'Lunch in October', newId: FORM }]);
    expect((await make({ title: '' })).text).toContain('Give the set a title');
  });
  it('makes one set of a form sent twice, and says so when it cannot know', async () => {
    site.made = new AlreadyMade('CreateItem', { ...site.item, working: { title: 'Lunch in October' } } as never);
    expect((await make({ title: 'Lunch in October' })).location).toBe(HERE);
    expect((await make({ title: 'Something else' })).status).toBe(409);
    site.made = new NotConfirmed('CreateItem');
    const lost = await make({ title: 'Lunch in October' });
    expect(lost.status).toBe(503);
    expect(lost.text).toContain('We could not confirm that this was saved.');
    expect(lost.html).toContain('value="Lunch in October"');
  });
  it.each([
    [new SignInAgain('x'), 401, 'Your sign-in has run out. Nothing was made yet.'],
    [new FormUsed('x'), 409, 'this form was used before'],
    [new NotAllowed('x'), 403, 'you cannot add pictures for that office'],
    [new EditorRefused('x', 'The title is too long.'), 400, 'It was not made: The title is too long.'],
    [new ApiUnavailable('x'), 503, 'could not reach its records'],
  ])('keeps the title when it is not made: %s', async (error, status, words) => {
    site.made = error;
    const got = await make({ title: 'Lunch in October' });
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(got.html).toContain('value="Lunch in October"');
  });
  it('asks for the office only where there is a choice, and takes no other', async () => {
    const two = officer('nwfl-officers', 'nwfl-office-secretary', 'nwfl-office-president');
    const wrong = await ask(New, `/officer-area/pictures/new?form=${FORM}`, { form: { title: 'Lunch', office: 'nonsense' }, session: two });
    expect([wrong.status, wrong.text.includes('Choose the office.'), site.created.length]).toEqual([400, true, 0]);
    expect((await ask(New, `/officer-area/pictures/new?form=${FORM}`)).text).not.toContain('For which office?');
    expect((await make({ title: 'x'.repeat(300) })).status).toBe(400);
  });
  it('says on the way back that no set was made, when the button was pressed after the session ended', async () => {
    const sent = await ask(New, `/officer-area/pictures/new?form=${FORM}`, { form: { title: 'Lunch in October' }, session: null });
    const back = new URL(sent.location, 'http://localhost').searchParams.get('return')!;
    expect(back).toBe(`/officer-area/pictures/new?form=${FORM}&done=not`);
    const got = await ask(New, back);
    expect(got.status).toBe(200);
    expect(got.text).toContain('Your sign-in had run out, so no set was made. If you still want it, press the button again.');
    expect(got.html).toContain(`action="/officer-area/pictures/new?form=${FORM}"`);
    expect(site.created).toEqual([]);
    expect((await ask(New, `/officer-area/pictures/new?form=${FORM}`)).text).not.toContain('had run out');
  });
  it('is for officers who hold an office, signed in', async () => {
    const open = (session: object | null) => ask(New, `/officer-area/pictures/new?form=${FORM}`, { session });
    expect((await open(null)).status).toBe(303);
    expect((await open(officer('nwfl-members'))).status).toBe(404);
    expect((await open(officer('nwfl-webmaster'))).status).toBe(403);
    site.offices = new ApiUnavailable('x');
    expect((await open(SECRETARY)).status).toBe(503);
    expect((await make({ title: 'x'.repeat(9000) })).status).toBe(503);
    site.offices = undefined;
    expect((await make({ title: 'x'.repeat(9000) })).status).toBe(413);
  });
});
