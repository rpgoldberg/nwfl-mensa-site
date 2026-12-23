// SIGNUP-RETRY: what the real /account page says at the awkward moments of sending details again, its API scripted:
// a form the page or the API would not take after the sign-up changed, an old form, and an API that fails midway.
// Made-up people only. The browser's side is e2e/signup-retry.spec.ts.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ standing: (): Promise<unknown> => Promise.resolve({}), submit: (): Promise<void> => Promise.resolve() }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({}) }));
vi.mock('../../src/lib/api/membership', async (actual) => ({
  ...(await actual<object>()),
  sessionReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
  membershipApi: () => ({ getMyStanding: () => fake.standing(), submitSignup: () => fake.submit() }),
}));
import { ApiUnavailable } from '../../src/lib/api/client';
import { SignupRefused } from '../../src/lib/api/membership';
import { RETRY_REFUSED, RETRY_UNKNOWN, SIGNUP_NOT_SENT, SIGNUP_REFUSED } from '../../src/lib/signup';
import Account from '../../src/pages/account.astro';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const NEXT = '7b1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const NUMBER = '000012345';
const session = { sid: 's', name: 'Sunny Madeup', givenName: 'Sunny', groups: ['nwfl-users'], enrolee: true, officer: false, exp: 4102444800 };
const retry = { form: 'retry', retryOf: ID, firstName: 'Sunna', lastName: 'Madeup', membershipNumber: NUMBER };
const first = { ...retry, form: 'signup', retryOf: '' };
const bad = { membershipNumber: 'zz' };

const waiting = (signupTry?: object) => ({ account: { status: 'pending', route: 'signup' }, officerTools: 'none', ...(signupTry ? { signupTry } : {}) });
const left = (requestId: string, triesLeft: number) => waiting({ state: 'not_confirmed', requestId, triesLeft });
const MEMBER = { account: { status: 'member', route: 'signup', verifiedOn: '2026-12-01' }, officerTools: 'none' };

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});
beforeEach(() => {
  fake.submit = () => Promise.resolve();
});

async function send(form: Record<string, string>, standing: object | Error) {
  fake.standing = () => (standing instanceof Error ? Promise.reject(standing) : Promise.resolve(standing));
  const res = await container.renderToResponse(Account, {
    request: new Request('https://example.org/account', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) }),
    locals: { session } as never,
  });
  const html = await res.text();
  const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html;
  // As written in the page, tags and all: the expected wording names the one link there is.
  const alerts = [...main.matchAll(/<p class="notice" role="alert">([\s\S]*?)<\/p>/g)].map((m) => m[1]!.replace(/&#39;/g, "'").trim());
  expect(main).not.toContain(NUMBER);
  return { status: res.status, main, alerts };
}
const refusing = (reason: 'on_file' | 'invalid' | 'profile') => () => Promise.reject(new SignupRefused(reason));

// One text for every kind of "not confirmed", so it names all that may differ and says of none that it did.
describe('details the check did not confirm', () => {
  it('names everything to check, the email address on the sign-in among it, and never which one it was', async () => {
    fake.standing = () => Promise.resolve(left(ID, 2));
    const res = await container.renderToResponse(Account, { request: new Request('https://example.org/account'), locals: { session } as never });
    const text = (await res.text()).replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ');
    expect(text).toContain('We could not confirm the details you sent. You have 2 tries left. Check your names and your number against your Mensa membership card or renewal email, then send them again below.');
    expect(text).toContain('The email address you sign in with must also be the one Mensa has for you.');
    expect(text).toContain("If they are all correct, do not send them again. Please contact the club's Membership Officer .");
  });
});

// A person whose account was removed, or whose record was erased, signs in again.
describe('a person whose access an officer or the Admin ended', () => {
  const removed = { account: { status: 'removed', route: 'signup', verifiedOn: '2026-12-01' }, officerTools: 'none' };

  const read = async (standing: object, who: object = session) => {
    fake.standing = () => Promise.resolve(standing);
    const res = await container.renderToResponse(Account, { request: new Request('https://example.org/account'), locals: { session: who } as never });
    const html = await res.text();
    return { html, text: html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
  };

  it('reads what is true, and gets the form to sign up again', async () => {
    const { html, text } = await read({ ...removed, maySignUpAgain: true });
    expect(text).toContain('Your member access has ended. You can sign up again here. An officer decides, as for a new member.');
    expect(html).toContain('name="membershipNumber"');
    expect(text).not.toMatch(/Welcome|cannot be used|contact an officer|was not approved/);
  });

  it('one who was not approved, and whose details were erased, reads that and gets the form', async () => {
    const { html, text } = await read({ account: { status: 'removed', route: 'signup' }, officerTools: 'none', maySignUpAgain: true });
    expect(text).toContain('Your earlier sign-up was not approved, and its details were erased. You can sign up again here. An officer decides, as for a new member.');
    expect(html).toContain('name="membershipNumber"');
    expect(text).not.toMatch(/Welcome|has ended/);
  });

  it('gets no form where the API does not say so, or the sign-in is not one of the group\'s', async () => {
    for (const page of [await read(removed), await read({ ...removed, maySignUpAgain: true }, { ...session, groups: [], enrolee: false })]) {
      expect(page.text).toContain('Your member access has ended.');
      expect(page.text).toContain('If you think this is a mistake, please contact an officer');
      expect(page.text).not.toContain('sign up again');
      expect(page.html).not.toContain('name="membershipNumber"');
    }
  });

  it('a form with a problem comes back with it, and one the API took lands on the waiting page', async () => {
    const back = { ...removed, maySignUpAgain: true };
    const page = await send({ ...first, membershipNumber: 'zz' }, back);
    expect(page.status).toBe(400);
    expect(page.main).toContain('Enter your membership number using digits only');
    expect((await send(first, back)).status).toBe(303);
  });

  it('is never told that an officer will look at an old form, only that it was not sent; one who waits still is', async () => {
    fake.submit = refusing('on_file');
    const page = await send(first, removed);
    expect([page.status, page.alerts]).toEqual([409, [SIGNUP_NOT_SENT]]);
    expect((await send(first, MEMBER)).alerts).toEqual([SIGNUP_NOT_SENT]);
    expect((await send(first, waiting())).alerts).toEqual([SIGNUP_REFUSED.on_file]);
  });
});

// Their officer tools stay off until the Admin gives them back.
describe('a person who came back, and whose officer tools are held', () => {
  const read = async (status: string) => {
    fake.standing = () => Promise.resolve({ account: { status, route: 'signup', ...(status === 'pending' ? {} : { verifiedOn: '2026-12-01' }) }, officerTools: 'awaiting_check', officerCheck: 'held' });
    const res = await container.renderToResponse(Account, { request: new Request('https://example.org/account'), locals: { session: { ...session, groups: ['nwfl-users', 'nwfl-officers'] } } as never });
    const html = await res.text();
    return { html, text: html.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ') };
  };

  it('reads that they are a member again and the tools are off, with no new check to ask for', async () => {
    const { html, text } = await read('member');
    expect(text).toContain('You are a member again. Your officer tools are off until the Admin turns them on.');
    expect(html).not.toContain('Check my membership again');
  });

  it('while they wait, reads the same of the tools and nothing of a membership', async () => {
    const { text } = await read('pending');
    expect(text).toContain('Your officer tools are off until the Admin turns them on, also after your sign-up is approved.');
    expect(text).not.toMatch(/member again|open once your membership is confirmed/);
  });
});

describe('a form the page did not accept', () => {
  it.each<[string, object]>([
    ['while the check runs', waiting()],
    ['after the last try', waiting({ state: 'no_tries_left' })],
    ['after a check that could not be completed', waiting({ state: 'could_not_complete' })],
    ['after an approval', MEMBER],
    ['after a rejection', { account: { status: 'removed', route: 'signup' }, officerTools: 'none' }],
    ['after a later try was not confirmed', left(NEXT, 1)],
  ])('%s: says it was not sent and no try was used', async (_when, standing) => {
    for (const form of [retry, first]) {
      const page = await send({ ...form, ...bad }, standing);
      expect(page.status).toBe(400);
      expect(page.alerts).toEqual([RETRY_REFUSED.on_file]);
    }
  });

  it('while its own sign-up may still be sent: the problem by its field, as before, and no other message', async () => {
    const again = await send({ ...retry, ...bad }, left(ID, 2));
    expect(again.alerts).toEqual([]);
    expect(again.main).toContain('data-error-summary');
    const fresh = await send({ ...first, ...bad }, { officerTools: 'none' });
    expect(fresh.alerts).toEqual([]);
    expect(fresh.main).toContain('data-error-summary');
  });
});

describe('an old sign-up form, refused', () => {
  it('while the details are not confirmed, or no try is left: one message, that agrees with the page', async () => {
    fake.submit = refusing('on_file');
    for (const standing of [left(ID, 2), waiting({ state: 'no_tries_left' })]) {
      const page = await send(first, standing);
      expect(page.status).toBe(409);
      expect(page.alerts).toEqual([RETRY_REFUSED.on_file]);
      expect(page.main).not.toContain('An officer will look at it');
    }
  });

  it('while the sign-up only waits: as before', async () => {
    fake.submit = refusing('on_file');
    expect((await send(first, waiting())).alerts).toEqual([SIGNUP_REFUSED.on_file]);
  });
});

describe('an API that fails while details are sent again', () => {
  it('says we cannot tell, to open the page again first, and nothing of a try used or not; the names stay', async () => {
    expect(RETRY_UNKNOWN).toBe('Something went wrong, and we cannot tell whether your details were sent.');
    fake.submit = () => Promise.reject(new ApiUnavailable('SubmitSignup'));
    const page = await send(retry, left(ID, 2));
    expect(page.status).toBe(503);
    expect(page.alerts).toEqual([`${RETRY_UNKNOWN} Before you send them again, <a href="/account">open this page again</a> to see where your sign-up stands.`]);
    expect(page.main).toContain('<a href="/account">open this page again</a>');
    expect(page.main).not.toMatch(/no try was used|temporarily unavailable/i);
    expect(page.main).toContain('value="Sunna"');
    expect(page.main).toContain('value="Madeup"');
  });

  it('says the same when the account cannot be read either', async () => {
    fake.submit = () => Promise.reject(new ApiUnavailable('SubmitSignup'));
    const page = await send(retry, new ApiUnavailable('GetMyAccount'));
    expect(page.status).toBe(503);
    expect(page.alerts).toHaveLength(1);
    expect(page.alerts[0]).toContain(RETRY_UNKNOWN);
    expect(page.main).not.toMatch(/no try was used|temporarily unavailable/i);
  });
});

// NAME-FREE: a confirmed name is the member's to change, so the page offers the form; an API of the last release may
// still send CONFIRMED, and the page then shows the names as text, with whom to ask, and no error.
describe('the names on an approved member\'s profile', () => {
  const PROFILE = { firstName: 'Marley', lastName: 'Madeup', membershipNumber: NUMBER };
  async function view(nameLock?: string) {
    fake.standing = () => Promise.resolve({ ...MEMBER, account: { ...MEMBER.account, profile: { ...PROFILE, ...(nameLock ? { nameLock } : {}) } } });
    const res = await container.renderToResponse(Account, { request: new Request('https://example.org/account'), locals: { session } as never });
    const html = await res.text();
    return { status: res.status, main: /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html };
  }

  it('with no lock: the form to change them, and nothing about a confirmed name', async () => {
    const { status, main } = await view();
    expect(status).toBe(200);
    expect(main).toContain('id="profile-firstName"');
    expect(main).toMatch(/<button class="button" type="submit">Save<\/button>/);
    expect(main).not.toContain('data-name-lock');
    expect(main).not.toMatch(/confirmed your name/i);
  });

  it('held, from an API of an earlier release: the names as text, whom to ask, no form and no error', async () => {
    const { status, main } = await view('held');
    expect(status).toBe(200);
    expect(main).toMatch(/<dd data-first-name>Marley<\/dd>/);
    expect(main).toMatch(/<dd data-last-name>Madeup<\/dd>/);
    expect(main).not.toContain('id="profile-firstName"');
    expect(main).toContain('data-name-lock');
    expect(main.replace(/&#39;/g, "'")).toContain("If your name is wrong, please ask the club's");
    expect(main).not.toMatch(/role="alert"|data-error-summary/);
    expect(main).not.toMatch(/confirmed your name/i);
  });

  it('being checked: as before', async () => {
    const { main } = await view('being_checked');
    expect(main).toContain('Your name is being checked, so you cannot change it just now.');
    expect(main).not.toContain('id="profile-firstName"');
  });
});
