// NAME-HISTORY, as the pages say it, the API scripted: the Admin's member records show an approved member's earlier names;
// the approvers' queue says when an earlier claim's name was changed after the check, and which name the check
// confirmed when the API gives it; the earlier claim is never named without its email; and /account says when a name was
// changed as often as a day allows. Every person is made up. The client's side is src/lib/api/membership.test.ts.
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ current: {} as Record<string, (...args: unknown[]) => Promise<unknown>> }));
vi.mock('../../src/lib/auth/flow', async (actual) => ({ ...(await actual<object>()), runtimeDeps: () => ({}) }));
vi.mock('../../src/lib/api/membership', async (actual) => ({
  ...(await actual<object>()),
  sessionReader: () => ({ reader: { bearer: 'x' }, lapsed: false }),
  membershipApi: () => api.current,
}));
import { type EarlierClaim, type PendingSignup, ProfileRefused, type SignupRecord } from '../../src/lib/api/membership';
import Account from '../../src/pages/account.astro';
import Records from '../../src/pages/officer-area/member-records.astro';
import SignUps from '../../src/pages/officer-area/sign-ups.astro';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const session = (...groups: string[]) => ({ sid: 's', name: 'Sunny Madeup', groups, enrolee: true, officer: groups.length > 1, exp: 4102444800 });
const ADMIN = session('nwfl-users', 'nwfl-admin');

let container: AstroContainer;
beforeAll(async () => {
  container = await AstroContainer.create();
});

type Page = Parameters<AstroContainer['renderToResponse']>[0];
/** The words of <main>, tags dropped, with the raw markup. */
async function open(page: Page, path: string, who: object, form?: Record<string, string>) {
  const url = `https://example.org${path}`;
  const request = form === undefined ? new Request(url) : new Request(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  const res = await container.renderToResponse(page, { request, locals: { session: who } as never });
  const html = await res.text();
  const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(html)?.[1] ?? html;
  const text = main.replace(/<[^>]+>/g, ' ').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  return { status: res.status, main, text };
}

const RECORD: SignupRecord = {
  requestId: ID, displayName: 'Ann Signin', email: 'ann@example.org', firstName: 'Zed', lastName: 'Zero', membershipNumber: '000033001', decision: 'approved', decidedAt: new Date('2026-11-02T18:00:00Z'), status: 'member',
};
const EARLIER = [
  { firstName: 'Zed', lastName: 'Realname', confirmed: false, changedAt: new Date('2026-12-20T18:00:00Z') },
  { firstName: 'Ann', lastName: 'Realname', confirmed: true, changedAt: new Date('2026-12-19T18:00:00Z') },
];

describe("the Admin's member records", () => {
  it('list an approved member\'s earlier names, newest first, with the day and whether the check confirmed each', async () => {
    api.current = { listSignupRecords: () => Promise.resolve([{ ...RECORD, earlierNames: EARLIER }, { ...RECORD, requestId: ID.replace('6a', '7a'), displayName: 'Bea Still' }]) };
    const { text, main } = await open(Records, '/officer-area/member-records', ADMIN);
    expect(text).toContain('Earlier names Zed Realname Changed on December 20, 2026. Ann Realname Changed on December 19, 2026. Confirmed by the membership check.');
    // Only on the card of the member who has some.
    expect(main.match(/Earlier names/g)).toHaveLength(1);
  });

  it('name them again on the step before an erasure', async () => {
    api.current = { listSignupRecords: () => Promise.resolve([{ ...RECORD, earlierNames: EARLIER }]) };
    const { text } = await open(Records, '/officer-area/member-records', ADMIN, { action: 'erase', request: ID });
    expect(text).toContain('Their earlier names: Zed Realname; Ann Realname.');
  });
});

describe("the approvers' queue, two claims on one number", () => {
  const claim = (earlierClaim: EarlierClaim) => {
    const signup: PendingSignup = { requestId: ID, displayName: 'Ann Secondclaim', email: 'second@example.org', route: 'signup', verification: 'duplicate_claim', verifiedOn: '2026-12-21', earlierClaim };
    api.current = { signupQueue: () => Promise.resolve({ requests: [signup], lateChecks: [] }), listRejectedSignups: () => Promise.resolve([]) };
    return open(SignUps, '/officer-area/sign-ups', ADMIN);
  };
  const FIRST = { displayName: 'Ann Signin', email: 'first@example.org', firstName: 'Zed', lastName: 'Zero', membershipNumber: '000033001' };

  it('says the earlier name was changed after the check, and which name it confirmed', async () => {
    const { text } = await claim({ ...FIRST, nameChanged: { confirmedName: 'Ann Realname' } });
    expect(text).toContain('The name was changed after the membership check. The check confirmed the name Ann Realname.');
  });

  it('says who can see the confirmed name when the API does not give it', async () => {
    const { text } = await claim({ ...FIRST, nameChanged: {} });
    expect(text).toContain('The name was changed after the membership check. The Admin and the Membership Officer can see which name it confirmed.');
  });

  it('says nothing of a name that was not changed', async () => {
    expect((await claim(FIRST)).text).not.toContain('was changed');
  });

  it("never names the earlier claim without its email, in the warning and at its details", async () => {
    const { text } = await claim(FIRST);
    expect(text).toContain('Another account already claimed this number (Ann Signin, first@example.org).');
    expect(text).toContain('The earlier claim Ann Signin first@example.org First name Zed');
    expect(text.replaceAll('Ann Signin, first@example.org', '').replaceAll('Ann Signin first@example.org', '')).not.toContain('Ann Signin');
  });
});
describe('/account, how many new checks are left', () => {
  const waiting = (officerCheck: string, checksLeft?: number) => {
    api.current = { getMyStanding: () => Promise.resolve({ account: { status: 'member', route: 'signup', profile: { firstName: 'Zed', lastName: 'Zero', membershipNumber: '1' } }, officerTools: 'awaiting_check', officerCheck, ...(checksLeft ? { checksLeft } : {}) }) };
    return open(Account, '/account', session('nwfl-users', 'nwfl-officers'));
  };
  it('says so by the form, and shows no form once none is left', async () => {
    expect((await waiting('not_confirmed', 1)).text).toContain('You can ask for 1 more check. After that, an officer has to help.');
    const none = await waiting('no_checks_left');
    expect(none.text).toContain('You have used your three new checks');
    expect(none.main).not.toContain('value="recheck"');
    // An API from before the limit says no number.
    expect((await waiting('not_confirmed')).main).not.toContain('data-checks-left');
  });
});

describe('/account, a name changed as often as a day allows', () => {
  const standing = { account: { status: 'member', route: 'signup', verifiedOn: '2026-12-01', profile: { firstName: 'Zed', lastName: 'Zero', membershipNumber: '000033001' } } };
  const refuse = () => Promise.reject(new ProfileRefused('too_many'));

  it('says so in plain words, and when it can be changed again', async () => {
    api.current = { getMyStanding: () => Promise.resolve({ ...standing, officerTools: 'none' }), updateMyProfile: refuse };
    const { text, status } = await open(Account, '/account', session('nwfl-users'), { form: 'profile', firstName: 'Zoe', lastName: 'Zero' });
    expect(status).toBe(409);
    expect(text).toContain('Your name was not changed. You have already changed it 5 times today. You can change it again tomorrow.');
  });

  it('says so for a new check with another name too', async () => {
    api.current = { getMyStanding: () => Promise.resolve({ ...standing, officerTools: 'awaiting_check', officerCheck: 'confirm_details' }), submitSignup: refuse };
    const { text, status } = await open(Account, '/account', session('nwfl-users', 'nwfl-officers'), { form: 'recheck', firstName: 'Zoe', lastName: 'Zero' });
    expect(status).toBe(409);
    expect(text).toContain('The new check was not asked for. You have already changed your name 5 times today. You can ask again with the name shown below, or change it tomorrow.');
  });
});
