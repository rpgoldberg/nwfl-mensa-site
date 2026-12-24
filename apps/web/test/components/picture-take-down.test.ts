// Taking one picture down, for good, and the officers' link to it under a picture on the site; and the Admin's rule on what
// pictures may show. Rendered by Astro's container against a stand-in API. Every person, office and picture is made up.
import { create } from '@bufbuild/protobuf';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ down: undefined as unknown, asked: [] as unknown[][], rule: {} as unknown, set: undefined as unknown, setRule: undefined as unknown, rules: [] as unknown[], reader: { bearer: 'x' } as unknown }));
const settle = (value: unknown) => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<object>()),
  editorApi: () => ({ offices: () => Promise.resolve([{ id: '11111111-1111-4111-8111-111111111111', slug: 'secretary', title: 'Secretary' }]), getWorkingItem: () => Promise.resolve({ id: 'x', kind: 'picture_set', officeId: '11111111-1111-4111-8111-111111111111', state: 'published', live: { title: 'Lunch, October' } }) }),
  editorReader: () => ({ reader: site.reader, lapsed: false }),
}));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({
  ...(await actual<object>()),
  officerPicturesApi: () => ({ takeDown: (...args: unknown[]) => (site.asked.push(args.slice(1)), settle(site.down)), set: () => settle(site.set), rule: () => settle(site.rule), setRule: (_as: unknown, rule: unknown) => (site.rules.push(rule), settle(site.setRule)) }),
}));

import EventPicture from '../../src/components/EventPicture.astro';
import { PictureNamesRule, PicturePeopleRule, PictureRemovalReason, PictureSetVersionSchema } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { ApiNotFound, ApiUnavailable } from '../../src/lib/api/client';
import { EditorRefused, NotAllowed, SignInAgain } from '../../src/lib/api/editor';
import { NotConfirmed } from '../../src/lib/api/saving';
import Rule from '../../src/pages/officer-area/pictures/rule.astro';
import SetPage from '../../src/pages/officer-area/pictures/[id].astro';
import TakeDown from '../../src/pages/officer-area/pictures/take-down/[picture].astro';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const A = 'a0000000-0000-4000-8000-000000000000';
const HERE = `/officer-area/pictures/take-down/${A}`;
const officer = (...groups: string[]) => ({ sid: 's', sub: 'u', name: 'Wren Example', groups, officer: true, member: false, enrolee: true, iat: 0, exp: 9e9, sliding: false });
const SECRETARY = officer('nwfl-officers', 'nwfl-office-secretary');
const PRESIDENT = officer('nwfl-officers', 'nwfl-office-president');
let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  Object.assign(site, { down: {}, asked: [], reader: { bearer: 'x' }, rule: { people: PicturePeopleRule.AGREED_ONLY, names: PictureNamesRule.NONE, setsOpen: true }, rules: [], setRule: {}, set: { live: create(PictureSetVersionSchema, { versionId: 'v', pictures: [{ pictureId: A, width: 800, height: 600, facts: { altText: 'Four people eat' } }] }) } });
});
async function ask(page: Parameters<AstroContainer['renderToResponse']>[0], path: string, params: Record<string, string>, { form, session = SECRETARY as object | null }: { form?: Record<string, string>; session?: object | null } = {}) {
  const request = new Request(`http://localhost${path}`, form ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() } : {});
  try {
    const res = await container.renderToResponse(page, { request, params, locals: { session: session ?? undefined } as never, routeType: 'page' });
    const html = await res.text();
    return { status: res.status, location: res.headers.get('location') ?? '', html, text: html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
  } catch (error) {
    if (/route \/404/.test(String(error))) return { status: 404, location: '', html: '', text: '' };
    throw error;
  }
}
const open = (options = {}, query = '') => ask(TakeDown, HERE + query, { picture: A }, options);
const reasons = (html: string) => [...html.matchAll(/name="reason" value="([a-z_]+)"/g)].map((m) => m[1]);

describe('taking a picture down', () => {
  it('asks once, says that it is for good, and shows the picture', async () => {
    const { status, html, text } = await open();
    expect(status).toBe(200);
    expect(text).toContain('This cannot be undone. To put it back, upload it again.');
    expect(html).toContain(`src="/pictures/${A}/512"`);
    expect(html.match(/type="radio"[^>]*checked/)).toBeNull();
    expect(site.asked).toEqual([]);
  });
  it('gives an officer of another office the three reasons about a person, and the set\'s own, the Admin and the Webmaster all of them', async () => {
    const three = ['asked', 'no_yes', 'private_detail'];
    const every = [...three, 'rights', 'wrong_picture', 'other'];
    expect(reasons((await open({ session: PRESIDENT })).html)).toEqual(three);
    expect(reasons((await open({ session: PRESIDENT }, `?set=${SET}`)).html), 'a set in the address is no right to it').toEqual(three);
    expect(reasons((await open()).html), 'whose set it is, is not known from the public page').toEqual(three);
    expect(reasons((await open({}, `?set=${SET}`)).html)).toEqual(every);
    for (const group of ['nwfl-admin', 'nwfl-webmaster']) expect(reasons((await open({ session: officer(group) })).html), group).toEqual(every);
    site.set = { live: create(PictureSetVersionSchema, { versionId: 'v' }) };
    expect(reasons((await open({}, `?set=${SET}`)).html), 'nor one that does not hold it').toEqual(three);
  });
  it('takes it down for the reason given, and says so', async () => {
    const got = await open({ form: { reason: 'no_yes' }, session: PRESIDENT });
    expect(site.asked).toEqual([[A, 'no_yes']]);
    expect(got).toMatchObject({ status: 303, location: `${HERE}?done=1` });
    const done = await open({ session: PRESIDENT }, '?done=1');
    expect(done.text).toContain('It is taken down. Nobody sees it any more.');
    expect(done.html).not.toContain(`${A}/512`);
    expect(done.html).not.toContain('Take it down for good');
    expect((await open({ form: { reason: 'other' } }, `?set=${SET}`)).location, 'back to the set it came from').toBe(`${HERE}?set=${SET}&done=1`);
  });
  it.each([['no reason', {}], ['one this officer may not give', { reason: 'other' }], ['a word that is none', { reason: 'constructor' }]])('sends nothing for %s', async (_label, form) => {
    const got = await open({ form, session: PRESIDENT });
    expect(got.status).toBe(400);
    expect(got.text).toContain('Say why it is taken down.');
    expect(site.asked).toEqual([]);
  });
  it.each([
    [new SignInAgain('x'), 401, 'Your sign-in has run out. It was not taken down.'],
    [new ApiNotFound('x'), 404, 'There is no such picture that you can take down.'],
    [new NotAllowed('x'), 403, 'You cannot take this picture down.'],
    [new EditorRefused('x', 'Say why the picture is taken down.'), 400, 'It was not taken down: Say why the picture is taken down.'],
    [new ApiUnavailable('x'), 503, 'It was not taken down: the site could not reach its records just now.'],
    [new NotConfirmed('TakeDownPicture'), 503, 'We could not confirm that this was taken down.'],
  ])('says it when it was not done, and keeps the reason: %s', async (error, status, words) => {
    site.down = error;
    const got = await open({ form: { reason: 'asked' }, session: PRESIDENT });
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(got.html).toMatch(/value="asked"[^>]*checked/);
  });
  it('says so on the way back when the whole session was gone', async () => {
    expect((await open({ form: { reason: 'asked' }, session: null })).location).toBe(`/sign-in?return=${encodeURIComponent(`${HERE}?done=not`)}`);
    const back = await open({}, '?done=not');
    expect(back.text).toContain('Your sign-in had run out, so it was not taken down.');
    expect(back.text).toContain('Take this picture down?');
    expect(site.asked).toEqual([]);
  });
  it('is for officers alone, signed in', async () => {
    expect((await open({ session: null })).status).toBe(303);
    expect((await open({ session: officer('nwfl-members') })).status).toBe(404);
    expect((await ask(TakeDown, '/x', { picture: 'nonsense' })).status).toBe(404);
    expect((await open({ form: { reason: 'x'.repeat(3000) } })).status).toBe(413);
    site.reader = undefined;
    expect((await open({ form: { reason: 'asked' } })).status).toBe(401);
  });
  it('stands apart from "take out of this set" on the set\'s page, and says what each does', async () => {
    const page = await ask(SetPage, `/officer-area/pictures/${SET}`, { id: SET });
    expect(page.html).toContain(`href="${HERE}?set=${SET}"`);
    expect(page.text).toContain('From the site, for good.');
    expect(page.text).toContain('Only from this draft.');
  });
});

describe('a picture that was taken down, in its set', () => {
  const shown = async (more: object) => {
    site.set = { live: create(PictureSetVersionSchema, { versionId: 'v', pictures: [{ pictureId: A, removed: true, ...more }] }) };
    return (await ask(SetPage, `/officer-area/pictures/${SET}`, { id: SET })).text;
  };
  const takenDownAt = { seconds: BigInt(Date.UTC(2026, 11, 24, 3) / 1000), nanos: 0 };
  it('says when, by which office and why', async () => {
    expect(await shown({ takenDownAt, takenDownByOfficeId: '11111111-1111-4111-8111-111111111111', takenDownReason: PictureRemovalReason.ASKED })).toContain('This picture was taken down on December 23, 2026 by the Secretary. The reason: somebody in it asked for it. Nobody sees it any more.');
  });
  it('says so for the Admin or the Webmaster, who hold no office, and for an office that is no longer listed', async () => {
    expect(await shown({ takenDownAt, takenDownReason: PictureRemovalReason.RIGHTS })).toContain('by the Admin or the Webmaster. The reason: we have no right to show it.');
    expect(await shown({ takenDownAt, takenDownByOfficeId: '99999999-9999-4999-8999-999999999999', takenDownReason: PictureRemovalReason.OTHER })).toContain('by an office that is no longer listed. The reason: another reason.');
  });
  it('says when and by which office, and no word of a reason, to whom the API gives none', async () => {
    const text = await shown({ takenDownAt, takenDownByOfficeId: '11111111-1111-4111-8111-111111111111', takenDownReason: PictureRemovalReason.UNSPECIFIED });
    expect(text).toContain('This picture was taken down on December 23, 2026 by the Secretary. Nobody sees it any more.');
    expect(text).not.toMatch(/reason/i);
  });
  it('claims no person did it when nobody did', async () => {
    const text = await shown({});
    expect(text).toContain('This picture is no longer there. Nobody sees it any more.');
    expect(text).not.toContain('taken down on');
  });
});

describe('the officers\' link under a picture on the site', () => {
  const picture = { id: A, caption: 'Lunch', alt: 'Four people eat', month: 'October 2026', crop: 'center', membersOnly: false, copies: [{ size: '512', width: 512, height: 384 }] };
  const draw = (session: object | undefined, props = {}) => container.renderToString(EventPicture, { props: { picture, sizes: '20rem', ...props }, locals: { session } as never });
  it('is there for any officer, and everybody else gets the very same bytes as before', async () => {
    const visitor = await draw(undefined);
    expect(visitor).not.toMatch(/officer|take/i);
    expect(await draw({ ...officer('nwfl-members'), officer: false, member: true })).toBe(visitor);
    const theirs = await draw(PRESIDENT);
    expect(theirs).toContain(`href="${HERE}"`);
    expect(theirs.replace(/<a class="shot__officers".*?<\/a>/, '')).toBe(visitor);
  });
  it('is not under an officer\'s preview', async () => {
    expect(await draw(PRESIDENT, { copies: '/officer-area/pictures/s/p' })).not.toContain('take-down');
  });
});

describe('what pictures may show', () => {
  const PATH = '/officer-area/pictures/rule';
  const rule = (options = {}, query = '') => ask(Rule, PATH + query, {}, options);
  const ADMIN = officer('nwfl-admin');
  it('is told to every officer in a sentence, and changed by the Admin alone', async () => {
    const { html, text } = await rule();
    expect(text).toContain('A picture is used only when everybody who can be recognized in it said yes.');
    expect(text).toContain('No names stand under public pictures.');
    expect(html).not.toContain('<form method="post"');
    expect((await rule({ form: { people: 'not_needed', names: 'none' } })).status).toBe(404);
    expect(site.rules).toEqual([]);
    expect((await rule({ session: null })).status).toBe(303);
    expect((await rule({ session: officer('nwfl-members') })).status).toBe(404);
  });
  it('shows the Admin one sentence for each answer, the saved one ticked, and what a change does', async () => {
    const { html, text } = await rule({ session: ADMIN });
    expect([...html.matchAll(/id="([a-z_-]+)"[^>]*checked/g)].map((m) => m[1])).toEqual(['people-agreed_only', 'names-none']);
    expect(text).toContain('A stricter answer also takes pictures off the site at once that do not keep to it.');
  });
  it('saves both answers, and says so with what was saved', async () => {
    const got = await rule({ session: ADMIN, form: { people: 'members_until_agreed', names: 'first_names_agreed' } });
    expect(got).toMatchObject({ status: 303, location: `${PATH}?done=1` });
    expect(site.rules).toEqual([{ people: PicturePeopleRule.MEMBERS_UNTIL_AGREED, names: PictureNamesRule.FIRST_NAMES_AGREED }]);
    expect((await rule({ session: ADMIN }, '?done=1')).text).toContain('Saved.');
  });
  it('asks for both, and saves nothing without them', async () => {
    const got = await rule({ session: ADMIN, form: { people: 'toString' } });
    expect(got.status).toBe(400);
    expect(got.text).toContain('Answer both questions.');
    expect(site.rules).toEqual([]);
    expect((await rule({ session: ADMIN, form: { people: 'x'.repeat(3000) } })).status).toBe(413);
  });
  it.each([
    [new SignInAgain('x'), 401, 'Your sign-in has run out. Nothing was changed.'],
    [new NotAllowed('x'), 403, 'Nothing was changed: only the Admin can.'],
    [new ApiUnavailable('x'), 503, 'Nothing was changed: the site could not reach its records just now.'],
    [new NotConfirmed('SetPictureRule'), 503, 'We could not confirm that this was saved.'],
  ])('says when it was not saved, and keeps the answers: %s', async (error, status, words) => {
    site.setRule = error;
    const got = await rule({ session: ADMIN, form: { people: 'not_needed', names: 'none' } });
    expect(got.status).toBe(status);
    expect(got.text).toContain(words);
    expect(got.html).toMatch(/id="people-not_needed"[^>]*checked/);
  });
  it('says on the way back that nothing was changed, when Save was pressed after the session ended', async () => {
    expect((await rule({ session: null, form: { people: 'not_needed', names: 'none' } })).location).toBe(`/sign-in?return=${encodeURIComponent(`${PATH}?done=not`)}`);
    expect((await rule({ session: null })).location).toBe(`/sign-in?return=${encodeURIComponent(PATH)}`);
    const got = await rule({ session: ADMIN }, '?done=not');
    expect(got.text).toContain('Your sign-in had run out, so nothing was changed.');
    expect(got.text).not.toContain('Saved.');
    expect(site.rules).toEqual([]);
  });
  it('says when it cannot be read', async () => {
    site.rule = new ApiUnavailable('x');
    expect((await rule({ session: ADMIN })).status).toBe(503);
    site.rule = new SignInAgain('x');
    expect((await rule({ session: ADMIN })).text).toContain('Your sign-in has run out');
  });
});
