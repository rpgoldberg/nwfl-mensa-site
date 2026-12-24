// /officer-area/pictures/<set>/add, rendered by Astro's container: who is answered with the body unread, and what an officer
// is told of each outcome, on the page and to the script. The upload itself is add-picture.test.ts's. Made-up people.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { Readable } from 'node:stream';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const site = vi.hoisted(() => ({ kind: 'picture_set', office: 'o1', get: undefined as unknown, reader: { bearer: 'x' } as unknown, set: undefined as unknown, add: undefined as unknown, answer: undefined as unknown, noApi: false }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({ tokens: { get: () => undefined }, now: () => 1_798_000_000 }) }));
vi.mock('../../src/lib/api/editor', async (actual) => ({
  ...(await actual<object>()),
  editorApi: () => (site.noApi ? undefined : { offices: () => Promise.resolve([{ id: 'o1', slug: 'secretary', title: 'Secretary' }, { id: 'o2', slug: 'president', title: 'President' }]), getWorkingItem: () => (site.get instanceof Error ? Promise.reject(site.get) : Promise.resolve({ kind: site.kind, officeId: site.office, working: { title: 'Lunch, October' } })) }),
  editorReader: () => ({ reader: site.reader, lapsed: false }),
}));
const settle = (value: unknown) => (value instanceof Error ? Promise.reject(value) : Promise.resolve(value));
vi.mock('../../src/lib/api/officer-pictures', async (actual) => ({ ...(await actual<object>()), officerPicturesApi: () => ({ set: () => settle(site.set), add: () => settle(site.add) }) }));
vi.mock('../../server/answer.mjs', async (actual) => ({ ...(await actual<object>()), currentAnswer: () => site.answer }));

import { ApiNotFound, ApiUnavailable } from '../../src/lib/api/client';
import { EditorRefused, SignInAgain } from '../../src/lib/api/editor';
import { AlreadyInSet, PicturesBusy } from '../../src/lib/api/officer-pictures';
import { NotConfirmed } from '../../src/lib/api/saving';
import { uploadPlace } from '../../src/lib/editor/picture-upload';
import Add from '../../src/pages/officer-area/pictures/[id]/add.astro';

const SET = '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20';
const PATH = `/officer-area/pictures/${SET}/add`;
const officer = (...groups: string[]) => ({ sid: 's', sub: 'u', name: 'Wren Example', groups, officer: true, member: false, enrolee: true, iat: 0, exp: 9e9, sliding: false });
const SECRETARY = officer('nwfl-officers', 'nwfl-office-secretary');
const BODY = Buffer.from('--b\r\nContent-Disposition: form-data; name="picture"; filename="a.jpg"\r\n\r\nPICTURE\r\n--b--\r\n');

let container: AstroContainer;
let read = 0;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  read = 0;
  Object.assign(site, { kind: 'picture_set', office: 'o1', get: undefined, reader: { bearer: 'x' }, set: { working: { pictures: [] } }, add: { pictureId: 'p' }, noApi: false });
  const req = Object.assign(new Readable({ read() { read++; this.push(BODY); this.push(null); } }), { headers: { 'content-type': 'multipart/form-data; boundary=b', 'content-length': String(BODY.length) } });
  site.answer = { req };
});
async function ask(method: 'GET' | 'POST', session: unknown = SECRETARY, { accept = 'text/html', query = '' } = {}) {
  const res = await container.renderToResponse(Add, { request: new Request(`http://localhost${PATH}${query}`, { method, headers: { accept } }), params: { id: SET }, locals: { session: session ?? undefined } as never, routeType: 'page' });
  const html = await res.text();
  return { status: res.status, location: res.headers.get('location'), connection: res.headers.get('connection'), cache: res.headers.get('cache-control'), html, text: html.replace(/<[^>]*>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
}

describe('the question whether the place for a picture is free', () => {
  const asked = async (session: unknown = SECRETARY) => ask('GET', session, { accept: 'application/json' });
  it('is answered to those who may add one, kept nowhere: free, or not while a picture is on its way', async () => {
    const free = await asked();
    expect([free.status, free.cache, JSON.parse(free.html)]).toEqual([200, 'private, no-store', { state: 'free' }]);
    const giveBack = uploadPlace.take()!;
    expect(JSON.parse((await asked()).html)).toEqual({ state: 'busy' });
    giveBack();
    expect(JSON.parse((await asked()).html)).toEqual({ state: 'free' });
  });
  it('says that the sign-in has run out, whether its token or the whole session is gone, so that no picture goes out', async () => {
    const RUN_OUT = { state: 'sign_in', text: 'Your sign-in has run out, so it was not added. Sign in again, then send it again.' };
    site.reader = undefined;
    for (const got of [await asked(), await asked(null)]) expect([got.status, got.cache, JSON.parse(got.html)]).toEqual([401, 'private, no-store', RUN_OUT]);
    site.reader = { bearer: 'x' };
    site.get = new SignInAgain('x');
    expect(JSON.parse((await asked()).html)).toEqual(RUN_OUT);
    // The picture too, with its body unread, should the session end between the two.
    const sent = await ask('POST', null, { accept: 'application/json' });
    expect([sent.status, sent.connection, read, JSON.parse(sent.html)]).toEqual([401, 'close', 0, RUN_OUT]);
  });
  it('says when the site cannot reach its records, for the same reason', async () => {
    site.get = new ApiUnavailable('x');
    const got = await asked();
    expect([got.status, JSON.parse(got.html)]).toEqual([503, { state: 'again', text: 'It was not added: the site could not reach its records just now. Try again in a few minutes.' }]);
  });
  it('tells nobody else anything', async () => {
    for (const session of [officer('nwfl-members'), officer('nwfl-officers', 'nwfl-office-president')]) await expect(asked(session)).rejects.toThrow(/404/);
  });
});

describe('who may not add a picture', () => {
  it.each([
    ['signed out', null, {}],
    ['a member', officer('nwfl-members'), {}],
    ['an officer of another office', officer('nwfl-officers', 'nwfl-office-president'), {}],
    ['the Webmaster, who holds no office', officer('nwfl-webmaster'), {}],
    ['a piece that is no picture set', SECRETARY, { kind: 'article' }],
    ['no such set', SECRETARY, { get: new ApiNotFound('x') }],
  ])('%s: the body stays unread, and the connection ends', async (_label, session, given) => {
    Object.assign(site, given);
    const got = await ask('POST', session);
    expect(read).toBe(0);
    expect(got.connection).toBe('close');
    expect(session === null ? [got.status, got.location] : got.status).toEqual(session === null ? [303, `/sign-in?return=${encodeURIComponent(PATH)}`] : 404);
  });
  it.each([
    ['the sign-in ran out', { reader: undefined }, 401, 'sign-in has run out'],
    ['the API says so', { get: new SignInAgain('x') }, 401, 'sign-in has run out'],
    ['the API is away', { get: new ApiUnavailable('x') }, 503, 'It was not added'],
    ['there is no API', { noApi: true }, 503, 'It was not added'],
  ])('an officer, but %s: told so, with the body unread', async (_label, given, status, words) => {
    Object.assign(site, given);
    const got = await ask('POST');
    expect(read).toBe(0);
    expect(got).toMatchObject({ status, connection: 'close' });
    expect(got.text).toContain(words);
  });
});

describe('what the officer is told', () => {
  it('the form: one file, its own copy to keep, and the Admin may too', async () => {
    for (const session of [SECRETARY, officer('nwfl-admin')]) {
      const got = await ask('GET', session);
      expect(got).toMatchObject({ status: 200, cache: 'private, no-store', connection: null });
      expect(got.html).toMatch(/<form method="post" action="[^"]*\/add" enctype="multipart\/form-data"/);
      expect(got.html).toContain('accept="image/jpeg,image/png"');
      // For the script, hidden until it is needed: how to sign in and keep what was chosen.
      expect(got.html).toMatch(/<div class="notice words" role="alert" data-add-sign-in hidden>/);
      expect(got.html).toMatch(new RegExp(`href="/sign-in\\?return=${encodeURIComponent(PATH)}(&|&amp;|&#38;)again=1" target="_blank"`));
      expect(got.text).toContain('Keep your own copy. We do not keep the original.');
      expect(got.text).toContain('To the set “Lunch, October”.');
    }
  });
  it('a picture that is added: back to the page, which says so', async () => {
    expect(await ask('POST')).toMatchObject({ status: 303, location: `${PATH}?added=1` });
    expect(read).toBeGreaterThan(0);
    const got = await ask('GET', SECRETARY, { query: '?added=1' });
    expect(got.text).toContain('Added. You can add another one below.');
  });
  /** Which way on stands on the page, without a script: to the questions, or back to a set with none open. */
  const ways = (html: string) => [...html.matchAll(/<div([^>]*) data-add-(next|done)([^>]*)>([\s\S]*?)<\/div>/g)].map((m) => ({ which: m[2], hidden: /\bhidden\b/.test(m[1]! + m[3]!), to: /href="([^"]+)"/.exec(m[4]!)?.[1], says: m[4]!.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() }));
  const SET_PAGE = PATH.replace(/\/add$/, '');
  const holding = (...problems: string[][]) => (site.set = { working: { pictures: problems.map((of, n) => ({ pictureId: `p${n}`, removed: false, problems: of })) } });
  it('leads on to the questions after a picture is added; before that the way waits for the script', async () => {
    holding([], ['Write a caption.']);
    const NEXT = { which: 'next', to: `${SET_PAGE}?go=questions`, says: 'Next: answer the questions' };
    const DONE = { which: 'done', to: SET_PAGE, says: 'All questions are answered. Back to the set' };
    expect(ways((await ask('GET', SECRETARY, { query: '?added=1' })).html)).toEqual([{ ...NEXT, hidden: false }, { ...DONE, hidden: true }]);
    expect(ways((await ask('GET')).html)).toEqual([{ ...NEXT, hidden: true }, { ...DONE, hidden: true }]);
    // All of them answered, as with a picture that was in the set before; one that was taken down asks nothing.
    site.add = new AlreadyInSet('x');
    site.set = { working: { pictures: [{ pictureId: 'p', removed: false, problems: [] }, { pictureId: 'q', removed: true, problems: ['Write a caption.'] }] } };
    expect(ways((await ask('POST')).html)).toEqual([{ ...NEXT, hidden: true }, { ...DONE, hidden: false }]);
  });
  it('leads nowhere on while the picture still has to be sent again', async () => {
    holding(['Write a caption.']);
    site.add = new PicturesBusy('x');
    expect(ways((await ask('POST')).html).map((way) => way.hidden)).toEqual([true, true]);
  });
  it('leads nowhere on from a set with no picture in it: nothing is answered there', async () => {
    holding();
    expect(ways((await ask('GET', SECRETARY, { query: '?added=1' })).html).map((way) => way.hidden)).toEqual([true, true]);
  });
  it('leads to the questions when the set cannot be read: the set itself shows the rest', async () => {
    site.set = new ApiUnavailable('x');
    expect(ways((await ask('GET', SECRETARY, { query: '?added=1' })).html).map((way) => way.hidden)).toEqual([false, true]);
  });
  it('tells the script, with a picture that is in the set, whether a question is open', async () => {
    const told = async () => {
      site.answer = { req: Object.assign(Readable.from([BODY]), { headers: { 'content-type': 'multipart/form-data; boundary=b', 'content-length': String(BODY.length) } }) };
      return (JSON.parse((await ask('POST', SECRETARY, { accept: 'application/json' })).html) as { state: string; open?: boolean }).open;
    };
    holding([], ['Write a caption.']);
    expect(await told()).toBe(true);
    site.add = new AlreadyInSet('x');
    expect(await told()).toBe(true);
    holding([]);
    expect(await told()).toBe(false);
    site.add = new PicturesBusy('x');
    expect(await told()).toBeUndefined();
  });
  it.each([
    [new EditorRefused('x', 'Moving pictures cannot be used.'), 400, 'problem', 'It was not added: Moving pictures cannot be used.'],
    [new ApiUnavailable('x'), 503, 'again', 'It was not added: the site could not reach its records just now. Try again in a few minutes.'],
    [new AlreadyInSet('x'), 200, 'already', 'This picture is in the set already. It is there once.'],
    [new PicturesBusy('x'), 503, 'busy', 'Another picture is being sent just now. Try again in a minute.'],
    [new SignInAgain('x'), 401, 'sign_in', 'Your sign-in has run out, so it was not added. Sign in again, then send it again.'],
    [new NotConfirmed('AddPicture'), 503, 'unknown', 'We could not confirm that this picture was added. Look at the set first. Sending it again never adds it twice.'],
  ])('%s: the same words on the page and for the script', async (error, status, state, words) => {
    site.add = error;
    const page = await ask('POST');
    expect(page.status).toBe(status);
    expect(page.text).toContain(words);
    expect(page.html).toContain('data-add-pictures');
    site.answer = { req: Object.assign(Readable.from([BODY]), { headers: { 'content-type': 'multipart/form-data; boundary=b', 'content-length': String(BODY.length) } }) };
    const script = await ask('POST', SECRETARY, { accept: 'application/json' });
    expect(script).toMatchObject({ status, cache: 'private, no-store' });
    expect(JSON.parse(script.html)).toEqual({ state, text: words });
  });
  it('one whose answer is lost: where to look, in a new tab', async () => {
    site.add = new NotConfirmed('AddPicture');
    expect((await ask('POST')).html).toMatch(new RegExp(`<a href="/officer-area/pictures/${SET}" target="_blank" rel="noopener">Look at the set`));
  });
});
