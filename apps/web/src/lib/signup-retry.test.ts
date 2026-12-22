// SIGNUP-RETRY and NAME-LOCK on /account and the approvers' queue: the words a person reads, the form that sends the
// details again, and the site's side of the API's answers, an API from before them included (SR-9).
import { type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountRoute, MemberStatus, MembershipService, NameLock, SignupRequestSchema, SignupTryState, Verification } from '../gen/nwfl/mensa/v1/membership_pb.js';
import { create } from '@bufbuild/protobuf';
import { grpcMembership } from './api/membership';
import {
  CHECK_INCOMPLETE,
  NAME_LOCK_TEXT,
  NOT_CONFIRMED,
  NO_TRIES_LEFT,
  RETRY_REFUSED,
  WAITING,
  nameKept,
  pendingFacts,
  retryOfForm,
  standingText,
  triesLeftText,
} from './signup';

const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const PERSON = { bearer: 'person.tok-en' };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function apiOf(routes: (router: ConnectRouter) => void) {
  const sessions = new Set<http2.ServerHttp2Session>();
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const server = http2.createServer((req, res) => void adapter(req, res));
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sessions) s.destroy();
      }),
  );
  return grpcMembership({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, timeoutMs: 2000 }, () => {});
}

describe('SR-1 to SR-3: the words', () => {
  it('says the details were not confirmed and how many tries are left, never which detail or why', () => {
    expect(NOT_CONFIRMED).toBe('We could not confirm the details you sent.');
    expect(triesLeftText(2)).toBe('You have 2 tries left.');
    expect(triesLeftText(1)).toBe('You have 1 try left.');
    expect(NO_TRIES_LEFT).toBe('We could not confirm the details you sent, and you have no tries left.');
    expect(CHECK_INCOMPLETE).toBe('We could not finish checking your details. There is nothing you need to do: an officer will look at your sign-up.');
    for (const text of [NOT_CONFIRMED, NO_TRIES_LEFT, CHECK_INCOMPLETE, ...Object.values(RETRY_REFUSED)]) expect(text).not.toMatch(/claimed|another (account|person)|number is|name is|not found/i);
  });

  it('gives a waiting account the line its check calls for, and the plain one when nothing is said', () => {
    const account = { status: 'pending', route: 'signup' } as const;
    expect(standingText('waiting', account, undefined)).toBe(WAITING);
    expect(standingText('waiting', account, { state: 'not_confirmed', requestId: ID, triesLeft: 2 })).toBe(NOT_CONFIRMED);
    expect(standingText('waiting', account, { state: 'no_tries_left' })).toBe(NO_TRIES_LEFT);
    expect(standingText('waiting', account, { state: 'could_not_complete' })).toBe(CHECK_INCOMPLETE);
    // Only while it waits: a decided account reads as before.
    expect(standingText('rejected', { status: 'removed', route: 'signup' }, { state: 'no_tries_left' })).toBe('Your sign-up was not approved.');
  });

  it('says a refused retry used no try, in plain words', () => {
    expect(RETRY_REFUSED).toEqual({
      invalid: 'Your details were not sent, and no try was used. Check your names and membership number, and send them again.',
      on_file: 'This form was not sent, and no try was used. Your sign-up has changed since you opened the page: you may have sent it already.',
      profile: 'Your sign-in account has no name or email address yet, so your details could not be sent. No try was used. Please contact an officer for help.',
    });
  });

  it('reads the sign-up a form replaces: its id, or none when it is not one', () => {
    const form = (retryOf?: string) => (name: string) => (name === 'retryOf' ? retryOf : undefined);
    expect(retryOfForm(form(ID))).toBe(ID);
    for (const bad of [undefined, '', 'x', `${ID} `, ID.toUpperCase(), `${ID}\n`]) expect(retryOfForm(form(bad))).toBeUndefined();
  });
});

describe('SR-6: the queue', () => {
  it('shows which try a sign-up is, when the API says', () => {
    expect(pendingFacts({ route: 'signup', tryNumber: 2, triesAllowed: 3 })).toContainEqual(['Try', '2 of 3']);
    expect(pendingFacts({ route: 'signup' }).map(([label]) => label)).not.toContain('Try');
  });

  it('reads it from the API, and leaves it out when an older API, or a fresh check, says none', async () => {
    const request = { requestId: ID, displayName: 'Jordan Example', email: 'jordan@example.org', route: AccountRoute.SIGNUP, verification: Verification.NOT_FOUND };
    const api = await apiOf((router) =>
      router.service(MembershipService, { listSignupRequests: () => ({ requests: [create(SignupRequestSchema, { ...request, tryNumber: 2, triesAllowed: 3 }), create(SignupRequestSchema, request)] }) }),
    );
    const [second, plain] = await api.listSignupRequests(PERSON);
    expect(second).toMatchObject({ tryNumber: 2, triesAllowed: 3 });
    expect(plain).not.toHaveProperty('tryNumber');
  });
});

describe('the API\'s answers', () => {
  const pending = { status: MemberStatus.PENDING, route: AccountRoute.SIGNUP };

  it('reads what the check came to, and leaves out a state it does not know, and one an older API never sends', async () => {
    let signupTry: object | undefined;
    const api = await apiOf((router) => router.service(MembershipService, { getMyAccount: () => ({ account: pending, ...(signupTry ? { signupTry } : {}) }) }));
    const said = async (wire?: object) => {
      signupTry = wire;
      return (await api.getMyStanding(PERSON)).signupTry;
    };
    expect(await said({ state: SignupTryState.NOT_CONFIRMED, requestId: ID, triesLeft: 2 })).toEqual({ state: 'not_confirmed', requestId: ID, triesLeft: 2 });
    expect(await said({ state: SignupTryState.NO_TRIES_LEFT })).toEqual({ state: 'no_tries_left' });
    expect(await said({ state: SignupTryState.COULD_NOT_COMPLETE })).toEqual({ state: 'could_not_complete' });
    expect(await said({ state: 9 })).toBeUndefined();
    expect(await said()).toBeUndefined();
  });

  it('names the sign-up it replaces, and none on a first one', async () => {
    const seen: string[] = [];
    const api = await apiOf((router) =>
      router.service(MembershipService, {
        submitSignup: (req) => {
          seen.push(req.retryOf);
          return { requestId: ID };
        },
      }),
    );
    const details = { firstName: 'Jordan', lastName: 'Fakename', membershipNumber: '000012345' };
    await api.submitSignup(PERSON, details);
    await api.submitSignup(PERSON, { ...details, retryOf: ID });
    expect(seen).toEqual(['', ID]);
  });

  it('reads why the names are kept, and that they are not; NAME-FREE: CONFIRMED, from an API of an earlier release, is only held', async () => {
    let nameLock = NameLock.UNSPECIFIED;
    const api = await apiOf((router) =>
      router.service(MembershipService, { getMyAccount: () => ({ account: { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP }, profile: { firstName: 'Jordan', lastName: 'Example', membershipNumber: '7', nameLock } }) }),
    );
    const lock = async (wire: NameLock) => {
      nameLock = wire;
      return (await api.getMyStanding(PERSON)).account?.profile?.nameLock;
    };
    expect(await lock(NameLock.CONFIRMED)).toBe('held');
    expect(await lock(NameLock.BEING_CHECKED)).toBe('being_checked');
    expect(await lock(NameLock.UNSPECIFIED)).toBeUndefined();
  });
});

describe('SR-7: the kept names', () => {
  it('says why they cannot be changed, whom to ask, and that a refused change changed nothing', () => {
    // NAME-FREE: nothing says a confirmed name cannot change; held (an API of an earlier release) only says whom to ask.
    expect(NAME_LOCK_TEXT).toEqual({
      held: "If your name is wrong, please ask the club's Membership Officer.",
      being_checked: "Your name is being checked, so you cannot change it just now. If it is wrong, please ask the club's Membership Officer.",
    });
    expect(nameKept('held')).toBe("Your name was not changed. Please ask the club's Membership Officer.");
    expect(nameKept('being_checked')).toBe('Your name was not changed. It is being checked just now.');
  });
});
