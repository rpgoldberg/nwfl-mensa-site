// W-SIGNUP: the site's client for MembershipService. It sends the signed-in person's own access token
// as a bearer, on these RPCs only, over the gRPC wire protocol. A refused token asks them to sign in
// again; a sign-up or a decision the API refuses is said in plain words by its kind; anything else is
// "unavailable", logged by call and code only: never the token, the API's message, the last name or
// the membership number.
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { newSession } from '../../../server/session.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import { AccountRoute, CorrectionReason, HandApproval, LocalGroupStanding, MemberFilter, MemberStatus, MembershipService, OfficerCheck, OfficerTools, RejectedSignupSchema, SignupDecision, SignupRequestSchema, Verification } from '../../gen/nwfl/mensa/v1/membership_pb.js';
import type { Tokens } from '../auth/oidc';
import { ApiUnavailable } from './client';
import { CorrectionRefused, DecisionRefused, MemberListRefused, MembershipSignInAgain, ProfileRefused, SignupRefused, grpcMembership, membershipApi, membershipFromEnv, sessionReader, unavailableMembership } from './membership';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function grpcServer(routes: (router: ConnectRouter) => void): Promise<{ url: string; headers: http2.IncomingHttpHeaders[] }> {
  const headers: http2.IncomingHttpHeaders[] = [];
  const adapter = connectNodeAdapter({ routes, grpc: true, grpcWeb: false, connect: false });
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => {
    headers.push({ ...req.headers });
    void adapter(req, res);
  });
  server.on('session', (s) => sessions.add(s));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sessions) s.destroy();
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, headers };
}

const PERSON = { bearer: 'person.tok-en' };
// Obviously fake: never a real membership number.
const FAKE_NUMBER = '000012345';
const FAKE_LAST = 'Fakename';
const ID = '6a1f0c8e-1b2c-4d3e-8f40-5a6b7c8d9e0f';
const CREATED = new Date('2026-11-02T14:00:00Z');
const config = (url: string) => ({ baseUrl: url, timeoutMs: 2000 });

describe('grpcMembership: the person\'s own account', () => {
  it('reads the account with the person\'s bearer, by name, with the day it was last checked', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMyAccount: () => ({ account: { status: MemberStatus.MEMBER, route: AccountRoute.INVITE, verifiedOn: { year: 2026, month: 10, day: 2 } } }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMyAccount(PERSON)).toEqual({ status: 'member', route: 'invite', verifiedOn: '2026-10-02' });
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
    expect(server.headers[0]?.['content-type']).toBe('application/grpc+proto');
    expect(server.headers[0]?.['cookie']).toBeUndefined();
  });

  it('reads no account as none, and an account never checked with no day', async () => {
    let answer: object = {};
    const server = await grpcServer((router) => router.service(MembershipService, { getMyAccount: () => answer }));
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMyAccount(PERSON)).toBeUndefined();
    answer = { account: { status: MemberStatus.PENDING, route: AccountRoute.SIGNUP } };
    expect(await api.getMyAccount(PERSON)).toEqual({ status: 'pending', route: 'signup' });
  });

  it('refuses an account it cannot read: an unset status or route', async () => {
    let answer: object = { account: { status: MemberStatus.UNSPECIFIED, route: AccountRoute.SIGNUP } };
    const server = await grpcServer((router) => router.service(MembershipService, { getMyAccount: () => answer }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    answer = { account: { status: MemberStatus.MEMBER, route: AccountRoute.UNSPECIFIED } };
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('sends the sign-up\'s last name and number to the API and nowhere else', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        submitSignup: (req) => {
          seen.push({ lastName: req.lastName, membershipNumber: req.membershipNumber });
          return { requestId: ID };
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    await api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER });
    expect(seen).toEqual([{ lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER }]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
    expect(lines).toEqual([]);
  });

  it.each([
    [Code.InvalidArgument, 'invalid', 'invalid_argument'],
    [Code.AlreadyExists, 'on_file', 'already_exists'],
    [Code.FailedPrecondition, 'profile', 'failed_precondition'],
  ] as const)('says a refused sign-up (%s) by its kind, %s, and logs the call and code only', async (code, reason, logged) => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        submitSignup: () => {
          throw new ConnectError(`refused ${FAKE_NUMBER} ${FAKE_LAST}`, code);
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    const error = await api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignupRefused);
    expect((error as SignupRefused).reason).toBe(reason);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ level: 'warn', msg: 'api refused the sign-up', rpc: 'SubmitSignup', code: logged }]);
    expect(`${lines.join('\n')} ${String(error)}`).not.toMatch(new RegExp(`${FAKE_NUMBER}|${FAKE_LAST}|tok-en`));
  });
});

describe('grpcMembership: the approvers\' queue', () => {
  it('lists the pending sign-ups by name, with how they came, the check and its day, never more', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Jesse Example',
              email: 'jesse@example.org',
              route: AccountRoute.INVITE,
              verification: Verification.VERIFIED_LOCAL,
              verifiedOn: { year: 2026, month: 11, day: 2 },
              createdAt: timestampFromDate(CREATED),
            }),
            create(SignupRequestSchema, { requestId: ID, displayName: 'Kendall Sample', email: 'kendall@example.org', route: AccountRoute.SIGNUP, verification: Verification.UNCHECKED }),
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRequests(PERSON)).toEqual([
      { requestId: ID, displayName: 'Jesse Example', email: 'jesse@example.org', route: 'invite', verification: 'verified_local', verifiedOn: '2026-11-02', createdAt: CREATED },
      { requestId: ID, displayName: 'Kendall Sample', email: 'kendall@example.org', route: 'signup', verification: 'unchecked' },
    ]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  it('VET: reads the two new outcomes, and a duplicate\'s earlier claim by display name and time', async () => {
    const EARLIER = new Date('2026-09-15T14:00:00Z');
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, { requestId: ID, displayName: 'Robin Mismatch', email: 'robin@example.org', route: AccountRoute.SIGNUP, verification: Verification.EMAIL_MISMATCH }),
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Lee Secondclaim',
              email: 'lee@example.org',
              route: AccountRoute.SIGNUP,
              verification: Verification.DUPLICATE_CLAIM,
              earlierClaim: { displayName: 'Lee Firstclaim', signedUpAt: timestampFromDate(EARLIER) },
            }),
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Kai Undated',
              email: 'kai@example.org',
              route: AccountRoute.SIGNUP,
              verification: Verification.DUPLICATE_CLAIM,
              earlierClaim: { displayName: 'Kai Earlier' },
            }),
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRequests(PERSON)).toEqual([
      { requestId: ID, displayName: 'Robin Mismatch', email: 'robin@example.org', route: 'signup', verification: 'email_mismatch' },
      { requestId: ID, displayName: 'Lee Secondclaim', email: 'lee@example.org', route: 'signup', verification: 'duplicate_claim', earlierClaim: { displayName: 'Lee Firstclaim', signedUpAt: EARLIER } },
      { requestId: ID, displayName: 'Kai Undated', email: 'kai@example.org', route: 'signup', verification: 'duplicate_claim', earlierClaim: { displayName: 'Kai Earlier' } },
    ]);
  });

  it('refuses a queue it cannot read: an unset check or route', async () => {
    let request = { requestId: ID, route: AccountRoute.SIGNUP, verification: Verification.UNSPECIFIED };
    const server = await grpcServer((router) => router.service(MembershipService, { listSignupRequests: () => ({ requests: [request] }) }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    request = { requestId: ID, route: AccountRoute.UNSPECIFIED, verification: Verification.NOT_FOUND };
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('approves and rejects by the request id', async () => {
    const seen: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        approveSignup: (req) => {
          seen.push(`approve ${req.requestId}`);
          return { account: { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP } };
        },
        rejectSignup: (req) => {
          seen.push(`reject ${req.requestId}`);
          return {};
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    await api.approveSignup(PERSON, ID);
    await api.rejectSignup(PERSON, ID);
    expect(seen).toEqual([`approve ${ID}`, `reject ${ID}`]);
  });

  it('VET fix 1: sends the approver\'s confirmation of a warning with the approval, and none unless asked', async () => {
    const seen: boolean[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        approveSignup: (req) => {
          seen.push(req.confirmedWarning);
          return { account: { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP } };
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    await api.approveSignup(PERSON, ID);
    await api.approveSignup(PERSON, ID, { confirmedWarning: true });
    await api.approveSignup(PERSON, ID, { confirmedWarning: false });
    expect(seen).toEqual([false, true, false]);
  });

  // Ruling 3: an approved member's fresh check that found an email mismatch waits in the queue, marked as such.
  it('reads the other claims on a number, with what the check said, and whether a member has it; says that the others are rejected', async () => {
    const sent: boolean[] = [];
    const claim = { displayName: 'Ann First', email: 'first@example.org', membershipNumber: '7', verification: Verification.NOT_FOUND, verifiedOn: { year: 2026, month: 12, day: 22 } };
    const request = { requestId: ID, verification: Verification.DUPLICATE_CLAIM, route: AccountRoute.SIGNUP };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({ requests: [{ ...request, numberTaken: true, earlierClaim: { ...claim, approved: true }, otherClaims: [claim] }, { ...request, earlierClaim: { displayName: 'Old Api' } }] }),
        approveSignup: (req) => {
          sent.push(req.rejectOtherClaims);
          return {};
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    const read = { displayName: 'Ann First', email: 'first@example.org', membershipNumber: '7', verification: 'not_found', verifiedOn: '2026-12-22' };
    const [first, second] = await api.listSignupRequests(PERSON);
    expect(first).toMatchObject({ numberTaken: true, earlierClaim: { ...read, approved: true }, otherClaims: [read] });
    // An API from before it says none of this.
    expect(second?.earlierClaim).toEqual({ displayName: 'Old Api' });
    expect([second?.numberTaken, second?.otherClaims]).toEqual([undefined, undefined]);
    await api.approveSignup(PERSON, ID);
    await api.approveSignup(PERSON, ID, { rejectOthers: true });
    expect(sent).toEqual([false, true]);
  });

  it('reads that a person may sign up again, the earlier account on their card, and the closed record; nothing from an API that does not say', async () => {
    const at = (day: string) => timestampFromDate(new Date(`${day}T18:00:00Z`));
    let says = true;
    const given: string[] = [];
    const request = { requestId: ID, verification: Verification.UNCHECKED, route: AccountRoute.SIGNUP };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMyAccount: () => ({ account: { status: MemberStatus.REMOVED, route: AccountRoute.SIGNUP }, maySignUpAgain: says }),
        listSignupRequests: () => ({ requests: [{ ...request, earlierAccount: { approved: true, decidedAt: at('2026-11-02'), endedAt: at('2026-12-01') } }, { ...request, earlierAccount: { approved: false, notApprovedAt: at('2026-12-02') } }, request] }),
        giveOfficerToolsBack: (req) => {
          if (req.requestId === 'refused') throw new ConnectError('no', Code.FailedPrecondition);
          given.push(req.requestId);
          return {};
        },
        listSignupRecords: () => ({ records: [{ requestId: ID, decision: SignupDecision.APPROVED, cameBack: true, accountStatusNow: MemberStatus.MEMBER, otherRecords: [ID], officerToolsHeld: true }, { requestId: ID, decision: SignupDecision.APPROVED }] }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect((await api.getMyStanding(PERSON)).maySignUpAgain).toBe(true);
    says = false;
    expect(await api.getMyStanding(PERSON)).not.toHaveProperty('maySignUpAgain');
    expect((await api.listSignupRequests(PERSON)).map((r) => r.earlierAccount)).toEqual([
      { approved: true, decidedAt: new Date('2026-11-02T18:00:00Z'), endedAt: new Date('2026-12-01T18:00:00Z') },
      { approved: false, notApprovedAt: new Date('2026-12-02T18:00:00Z') },
      undefined,
    ]);
    expect((await api.listSignupRecords(PERSON)).map((r) => [r.cameBack, r.statusNow, r.otherRecords, r.officerToolsHeld])).toEqual([[true, 'member', [ID], true], [undefined, undefined, undefined, undefined]]);
    await api.giveOfficerToolsBack(PERSON, ID);
    expect(given).toEqual([ID]);
    await expect(api.giveOfficerToolsBack(PERSON, 'refused')).rejects.toMatchObject({ reason: 'closed' });
  });

  it('reads what a card showed, sends it back with a decision, and reads a changed sign-up as changed', async () => {
    const seen = 'c'.repeat(64);
    const got: string[] = [];
    let changed = false;
    const take = (req: { seen: string }) => {
      if (changed) throw new ConnectError('this sign-up has changed since it was shown: look at it again', Code.Aborted);
      got.push(req.seen);
      return {};
    };
    const request = { requestId: ID, verification: Verification.UNCHECKED, route: AccountRoute.SIGNUP };
    const server = await grpcServer((router) =>
      router.service(MembershipService, { listSignupRequests: () => ({ requests: [{ ...request, seen }, request] }), approveSignup: take, rejectSignup: take, grantAffiliate: (req) => ({ ...take(req), account: { status: MemberStatus.AFFILIATE, route: AccountRoute.SIGNUP } }) }),
    );
    const api = grpcMembership(config(server.url), () => {});
    // None from an API before it.
    expect((await api.listSignupRequests(PERSON)).map((r) => r.seen)).toEqual([seen, undefined]);
    await api.approveSignup(PERSON, ID, { seen });
    await api.rejectSignup(PERSON, ID, { seen });
    await api.rejectSignup(PERSON, ID);
    await api.grantAffiliate(PERSON, 'sub-made-up', { seen });
    await api.grantAffiliate(PERSON, 'sub-made-up');
    expect(got).toEqual([seen, seen, '', seen, '']);
    changed = true;
    for (const decide of [api.approveSignup(PERSON, ID, { seen }), api.rejectSignup(PERSON, ID, { seen }), api.grantAffiliate(PERSON, 'sub-made-up', { seen })]) {
      await expect(decide).rejects.toMatchObject({ name: 'DecisionRefused', reason: 'changed' });
    }
  });

  it('reads a fresh check held for an approver as one, and a first sign-up as not', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, { requestId: ID, displayName: 'Robin Again', email: 'robin@example.org', route: AccountRoute.SIGNUP, verification: Verification.EMAIL_MISMATCH, freshCheck: true }),
            create(SignupRequestSchema, { requestId: ID, displayName: 'Robin First', email: 'robin@example.net', route: AccountRoute.SIGNUP, verification: Verification.EMAIL_MISMATCH }),
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRequests(PERSON)).toEqual([
      { requestId: ID, displayName: 'Robin Again', email: 'robin@example.org', route: 'signup', verification: 'email_mismatch', freshCheck: true },
      { requestId: ID, displayName: 'Robin First', email: 'robin@example.net', route: 'signup', verification: 'email_mismatch' },
    ]);
  });

  it('VET fix 1: reads an earlier claim since closed as closed, with no name', async () => {
    const EARLIER = new Date('2026-09-15T14:00:00Z');
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Sol Afterreopened',
              email: 'sol@example.org',
              route: AccountRoute.SIGNUP,
              verification: Verification.DUPLICATE_CLAIM,
              earlierClaim: { displayName: '', signedUpAt: timestampFromDate(EARLIER), closed: true },
            }),
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRequests(PERSON)).toEqual([
      { requestId: ID, displayName: 'Sol Afterreopened', email: 'sol@example.org', route: 'signup', verification: 'duplicate_claim', earlierClaim: { displayName: '', signedUpAt: EARLIER, closed: true } },
    ]);
  });

  it.each([
    [Code.PermissionDenied, 'own'],
    [Code.FailedPrecondition, 'closed'],
    [Code.NotFound, 'closed'],
    [Code.InvalidArgument, 'closed'],
  ] as const)('says a refused decision (%s) by its kind, %s', async (code, reason) => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        approveSignup: () => {
          throw new ConnectError('no', code);
        },
        rejectSignup: () => {
          throw new ConnectError('no', code);
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    for (const decide of [api.approveSignup, api.rejectSignup]) {
      const error = await decide(PERSON, ID).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DecisionRefused);
      expect((error as DecisionRefused).reason).toBe(reason);
    }
    expect(lines.map((l) => (JSON.parse(l) as { rpc: string; msg: string }).rpc)).toEqual(['ApproveSignup', 'RejectSignup']);
  });
});

describe('grpcMembership: reopening a rejection (REOPEN)', () => {
  const REJECTED = new Date('2026-11-04T16:00:00Z');

  it('lists the rejections by name, with the check, its day and the day of the rejection, never more', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listRejectedSignups: () => ({
          requests: [
            create(RejectedSignupSchema, {
              requestId: ID,
              displayName: 'Dana Sample',
              email: 'dana@example.org',
              verification: Verification.NOT_FOUND,
              verifiedOn: { year: 2026, month: 11, day: 3 },
              rejectedAt: timestampFromDate(REJECTED),
            }),
            create(RejectedSignupSchema, { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', verification: Verification.UNCHECKED }),
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listRejectedSignups(PERSON)).toEqual([
      { requestId: ID, displayName: 'Dana Sample', email: 'dana@example.org', verification: 'not_found', verifiedOn: '2026-11-03', rejectedAt: REJECTED },
      { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', verification: 'unchecked' },
    ]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  it('refuses a list it cannot read: an unset check', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { listRejectedSignups: () => ({ requests: [{ requestId: ID, verification: Verification.UNSPECIFIED }] }) }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.listRejectedSignups(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('reopens by the request id', async () => {
    const seen: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        reopenSignup: (req) => {
          seen.push(req.requestId);
          return {};
        },
      }),
    );
    await grpcMembership(config(server.url), () => {}).reopenSignup(PERSON, ID);
    expect(seen).toEqual([ID]);
  });

  it.each([
    [Code.PermissionDenied, 'own'],
    [Code.FailedPrecondition, 'closed'],
    [Code.NotFound, 'closed'],
    [Code.InvalidArgument, 'closed'],
  ] as const)('says a refused reopening (%s) by its kind, %s, logged by call and code', async (code, reason) => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        reopenSignup: () => {
          throw new ConnectError('no', code);
        },
      }),
    );
    const lines: string[] = [];
    const error = await grpcMembership(config(server.url), (line) => lines.push(line)).reopenSignup(PERSON, ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DecisionRefused);
    expect((error as DecisionRefused).reason).toBe(reason);
    expect(lines.map((l) => (JSON.parse(l) as { rpc: string }).rpc)).toEqual(['ReopenSignup']);
  });

  it('asks to sign in again on a refused token, and is unavailable when the API is set up wrongly', async () => {
    const refuse = () => {
      throw new ConnectError('expired', Code.Unauthenticated);
    };
    const server = await grpcServer((router) => router.service(MembershipService, { listRejectedSignups: refuse, reopenSignup: refuse }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.listRejectedSignups(PERSON)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.reopenSignup(PERSON, ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(unavailableMembership().listRejectedSignups(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unavailableMembership().reopenSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcMembership: failures', () => {
  it('asks to sign in again when the API refuses the token, on every call, and logs the call and code only', async () => {
    const refuse = () => {
      throw new ConnectError('token expired for person.tok-en', Code.Unauthenticated);
    };
    const server = await grpcServer((router) =>
      router.service(MembershipService, { getMyAccount: refuse, submitSignup: refuse, listSignupRequests: refuse, approveSignup: refuse, rejectSignup: refuse }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER })).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.approveSignup(PERSON, ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.rejectSignup(PERSON, ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual(
      ['GetMyAccount', 'SubmitSignup', 'ListSignupRequests', 'ApproveSignup', 'RejectSignup'].map((rpc) => ({ level: 'warn', msg: 'api refused the token', rpc, code: 'unauthenticated' })),
    );
    expect(lines.join('\n')).not.toMatch(new RegExp(`tok-en|expired|${FAKE_NUMBER}|${FAKE_LAST}`));
  });

  it('makes any other refusal or failure unavailable, logged by call and code', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMyAccount: () => {
          throw new ConnectError('down', Code.Unavailable);
        },
        listSignupRequests: () => {
          throw new ConnectError('not permitted', Code.PermissionDenied);
        },
        submitSignup: () => {
          throw new ConnectError('oops', Code.Internal);
        },
        approveSignup: () => {
          throw new ConnectError('oops', Code.Internal);
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.approveSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'error', msg: 'api call failed', rpc: 'GetMyAccount', code: 'unavailable' },
      { level: 'error', msg: 'api call failed', rpc: 'ListSignupRequests', code: 'permission_denied' },
      { level: 'error', msg: 'api call failed', rpc: 'SubmitSignup', code: 'internal' },
      { level: 'error', msg: 'api call failed', rpc: 'ApproveSignup', code: 'internal' },
    ]);
  });

  it('never sends a bearer that is not one b64token: it asks to sign in again instead', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { getMyAccount: () => ({}) }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.getMyAccount({ bearer: 'two words' })).rejects.toBeInstanceOf(MembershipSignInAgain);
    expect(server.headers).toEqual([]);
  });

  it('is unavailable everywhere when the API is set up wrongly', async () => {
    const api = unavailableMembership();
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.approveSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.rejectSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getMyStanding(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    // No banner when the API is down: no answer, never a failure.
    expect(await api.getSignupDecision(PERSON, ID)).toBeUndefined();
  });
});

// OFFICER-VERIFY: the officer tools, the local group, the first-name check, and one sign-up's decision.
describe('grpcMembership: OFFICER-VERIFY', () => {
  // Fix round 3: what opens the tools of an approved account whose officer tools wait.
  it('reads what opens waiting officer tools, and leaves out a value it does not know', async () => {
    const account = { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP };
    let officerCheck: number = OfficerCheck.CONFIRM_DETAILS;
    let checksLeft = 0;
    const server = await grpcServer((router) =>
      router.service(MembershipService, { getMyAccount: () => ({ account, officerTools: OfficerTools.AWAITING_CHECK, officerCheck: officerCheck as OfficerCheck, checksLeft }) }),
    );
    const api = grpcMembership(config(server.url), () => {});
    for (const [wire, name] of [
      [OfficerCheck.CONFIRM_DETAILS, 'confirm_details'],
      [OfficerCheck.RUNNING, 'running'],
      [OfficerCheck.NOT_CONFIRMED, 'not_confirmed'],
      [OfficerCheck.NEEDS_GRANT, 'needs_grant'],
      [OfficerCheck.AWAITING_APPROVER, 'awaiting_approver'],
      [OfficerCheck.NO_CHECKS_LEFT, 'no_checks_left'],
    ] as const) {
      officerCheck = wire;
      expect(await api.getMyStanding(PERSON)).toEqual({ account: { status: 'member', route: 'signup' }, officerTools: 'awaiting_check', officerCheck: name });
    }
    // How many more may be asked for, when the API says.
    [officerCheck, checksLeft] = [OfficerCheck.NOT_CONFIRMED, 2];
    expect(await api.getMyStanding(PERSON)).toMatchObject({ officerCheck: 'not_confirmed', checksLeft: 2 });
    checksLeft = 0;
    // None said, or one a newer API added: the page still loads, with the plain notice.
    for (const wire of [OfficerCheck.UNSPECIFIED, 9]) {
      officerCheck = wire;
      expect(await api.getMyStanding(PERSON)).toEqual({ account: { status: 'member', route: 'signup' }, officerTools: 'awaiting_check' });
    }
  });

  it('reads the officer tools with the account, and with no account at all', async () => {
    let answer: object = { officerTools: OfficerTools.AWAITING_CHECK };
    const server = await grpcServer((router) => router.service(MembershipService, { getMyAccount: () => answer }));
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMyStanding(PERSON)).toEqual({ officerTools: 'awaiting_check' });
    answer = { account: { status: MemberStatus.MEMBER, route: AccountRoute.INVITE, localGroupStanding: LocalGroupStanding.CHAPTER }, officerTools: OfficerTools.OPEN };
    expect(await api.getMyStanding(PERSON)).toEqual({ account: { status: 'member', route: 'invite', localGroup: 'chapter' }, officerTools: 'open' });
    answer = {};
    expect(await api.getMyStanding(PERSON)).toEqual({ officerTools: 'none' });
    expect(server.headers.every((h) => h['authorization'] === 'Bearer person.tok-en')).toBe(true);
  });

  it('reads a guest member and an unlisted group, and the profile\'s local group', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMyAccount: () => ({
          account: { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP, localGroupStanding: LocalGroupStanding.GUEST_UNLISTED },
          profile: { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, localGroup: 'Atlantis Mensa' },
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMyAccount(PERSON)).toEqual({
      status: 'member',
      route: 'signup',
      localGroup: 'guest_unlisted',
      profile: { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, localGroup: 'Atlantis Mensa' },
    });
  });

  it('refuses officer tools it cannot read', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { getMyAccount: () => ({ officerTools: 9 as OfficerTools }) }));
    await expect(grpcMembership(config(server.url), () => {}).getMyStanding(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('lists the first-name check and the reported local group with each pending sign-up', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Jesse Example',
              email: 'jesse@example.org',
              route: AccountRoute.INVITE,
              verification: Verification.VERIFIED_LOCAL,
              firstNameMatched: false,
              localGroup: 'Boston Mensa',
              localGroupStanding: LocalGroupStanding.GUEST,
            }),
            create(SignupRequestSchema, { requestId: ID, displayName: 'Kendall Sample', email: 'kendall@example.org', route: AccountRoute.SIGNUP, verification: Verification.UNCHECKED }),
          ],
        }),
      }),
    );
    expect(await grpcMembership(config(server.url), () => {}).listSignupRequests(PERSON)).toEqual([
      { requestId: ID, displayName: 'Jesse Example', email: 'jesse@example.org', route: 'invite', verification: 'verified_local', firstNameMatched: false, localGroup: 'Boston Mensa', localGroupStanding: 'guest' },
      { requestId: ID, displayName: 'Kendall Sample', email: 'kendall@example.org', route: 'signup', verification: 'unchecked' },
    ]);
  });

  // Fix round 1: the API says (switched on only) whether each sign-up may be approved by hand; unspecified
  // (switched off) is left out, and the page then keeps the rule as before.
  it('reads what an approver may do with each sign-up by hand, and refuses an answer it cannot read', async () => {
    let answer = [HandApproval.OPEN, HandApproval.AS_GUEST, HandApproval.NEEDS_CHECK, HandApproval.UNSPECIFIED];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: answer.map((handApproval) =>
            create(SignupRequestSchema, { requestId: ID, displayName: 'Jesse Example', email: 'jesse@example.org', route: AccountRoute.INVITE, verification: Verification.VERIFIED_LOCAL, handApproval }),
          ),
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect((await api.listSignupRequests(PERSON)).map((r) => r.handApproval)).toEqual(['open', 'as_guest', 'needs_check', undefined]);
    expect((await api.listSignupRequests(PERSON)).at(-1)).not.toHaveProperty('handApproval');
    answer = [9 as HandApproval];
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('reads one sign-up\'s decision by its id, and nothing at all on any failure', async () => {
    let decision: SignupDecision | Error = SignupDecision.APPROVED;
    const seen: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getSignupRequest: (req) => {
          seen.push(req.requestId);
          if (decision instanceof Error) throw decision;
          return { decision };
        },
      }),
    );
    const logs: string[] = [];
    const api = grpcMembership(config(server.url), (line) => logs.push(line));
    expect(await api.getSignupDecision(PERSON, ID)).toBe('approved');
    expect(seen).toEqual([ID]);
    for (const [answer, name] of [
      [SignupDecision.PENDING, 'pending'],
      [SignupDecision.REJECTED, 'rejected'],
      [SignupDecision.REOPENED, 'reopened'],
    ] as const) {
      decision = answer;
      expect(await api.getSignupDecision(PERSON, ID)).toBe(name);
    }
    for (const failure of [SignupDecision.UNSPECIFIED, new ConnectError('gone', Code.NotFound), new ConnectError('no', Code.PermissionDenied), new ConnectError('down', Code.Unavailable)]) {
      decision = failure;
      expect(await api.getSignupDecision(PERSON, ID)).toBeUndefined();
    }
    // A bearer that cannot be sent, and an id that is not one, never reach the API.
    expect(await api.getSignupDecision({ bearer: 'two words' }, ID)).toBeUndefined();
    expect(await api.getSignupDecision(PERSON, 'approved')).toBeUndefined();
    expect(seen).toHaveLength(8);
    expect(logs.join('\n')).not.toContain(ID);
    // Gone or not theirs is a refusal (warn); the API down is a failure (error).
    expect(logs.map((l) => JSON.parse(l) as { level: string; msg: string; code: string })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: 'warn', msg: 'api gave no sign-up for the banner', code: 'not_found' }),
        expect.objectContaining({ level: 'warn', msg: 'api gave no sign-up for the banner', code: 'permission_denied' }),
        expect.objectContaining({ level: 'error', msg: 'api call failed', code: 'unavailable' }),
      ]),
    );
  });
});

describe('membershipFromEnv', () => {
  it('is off without API_URL and in the public-only build, unavailable when set wrongly, on otherwise', async () => {
    const lines: string[] = [];
    expect(membershipFromEnv({}, { publicOnly: false, log: () => {} })).toBeUndefined();
    expect(membershipFromEnv({ API_URL: 'http://127.0.0.1:1' }, { publicOnly: true, log: () => {} })).toBeUndefined();
    const wrong = membershipFromEnv({ API_URL: 'ftp://x' }, { publicOnly: false, log: (l) => lines.push(l) });
    await expect(wrong?.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines).toHaveLength(1);
    expect(membershipFromEnv({ API_URL: 'http://127.0.0.1:1' }, { publicOnly: false, log: () => {} })).toBeDefined();
  });

  it('gives one client per process, from the process environment (none here: no API_URL)', () => {
    const before = process.env['API_URL'];
    delete process.env['API_URL'];
    try {
      expect(membershipApi()).toBeUndefined();
      expect(membershipApi()).toBeUndefined();
    } finally {
      if (before !== undefined) process.env['API_URL'] = before;
    }
  });
});

describe('sessionReader', () => {
  const NOW = 1_800_000_000;
  const signedIn = (groups: string[], tokens: Tokens | undefined) => {
    const store = new TokenStore<Tokens>();
    const session = newSession({ sub: '0f8e2c4a-1b3d-4e5f-8a9b-0c1d2e3f4a5b', groups }, NOW - 60);
    if (tokens) store.put(session.sid, tokens, session.exp);
    return { session, deps: { tokens: store, now: () => NOW } };
  };

  it('gives any signed-in person\'s own token with more than 30 s to live, whatever their groups', () => {
    for (const groups of [['nwfl-users'], ['nwfl-members', 'nwfl-officers'], ['nwfl-membership-approvers'], []]) {
      const { session, deps } = signedIn(groups, { access_token: 'tok.en', expires_at: NOW + 31 });
      expect(sessionReader(session, deps), groups.join()).toEqual({ reader: { bearer: 'tok.en' }, lapsed: false });
    }
  });

  it('gives nothing to no session, and says lapsed with no token, a token about to run out, or an ended session', () => {
    expect(sessionReader(undefined, signedIn([], undefined).deps)).toEqual({ reader: undefined, lapsed: false });
    const none = signedIn(['nwfl-users'], undefined);
    expect(sessionReader(none.session, none.deps)).toEqual({ reader: undefined, lapsed: true });
    const blank = signedIn(['nwfl-users'], { access_token: '', expires_at: NOW + 3600 });
    expect(sessionReader(blank.session, blank.deps)).toEqual({ reader: undefined, lapsed: true });
    const undated = signedIn(['nwfl-users'], { access_token: 'tok.en' });
    expect(sessionReader(undated.session, undated.deps)).toEqual({ reader: undefined, lapsed: true });
    const soon = signedIn(['nwfl-users'], { access_token: 'tok.en', expires_at: NOW + 30 });
    expect(sessionReader(soon.session, soon.deps)).toEqual({ reader: undefined, lapsed: true });
    const ended = signedIn(['nwfl-users'], { access_token: 'tok.en', expires_at: NOW + 3600 });
    expect(sessionReader({ ...ended.session, exp: NOW }, ended.deps)).toEqual({ reader: undefined, lapsed: true });
  });
});

// PROFILE-ID: what a sign-up typed reaches the approvers' queue and rejections, and an approved
// member's own account as their profile. The member changes the two names, never the number. No log
// line ever holds the number or a name.
describe('grpcMembership: what was typed, and the member\'s profile (PROFILE-ID)', () => {
  it('reads an approved member\'s profile with the account, and none when the API sends none', async () => {
    let profile: object | undefined = { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMyAccount: () => ({ account: { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP }, ...(profile ? { profile } : {}) }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMyAccount(PERSON)).toEqual({ status: 'member', route: 'signup', profile: { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER } });
    profile = undefined;
    expect(await api.getMyAccount(PERSON)).toEqual({ status: 'member', route: 'signup' });
  });

  it('reads what each pending sign-up and its earlier claim typed, and what each rejection typed', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [
            create(SignupRequestSchema, {
              requestId: ID,
              displayName: 'Drew Secondclaim',
              email: 'drew@example.org',
              route: AccountRoute.SIGNUP,
              verification: Verification.DUPLICATE_CLAIM,
              firstName: 'Drew',
              lastName: FAKE_LAST,
              membershipNumber: FAKE_NUMBER,
              earlierClaim: { displayName: 'Jordan Firstclaim', firstName: 'Jordan', lastName: 'Firstclaim', membershipNumber: FAKE_NUMBER },
            }),
          ],
        }),
        listRejectedSignups: () => ({
          requests: [create(RejectedSignupSchema, { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', verification: Verification.UNCHECKED, lastName: 'Example', membershipNumber: '42' })],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRequests(PERSON)).toEqual([
      {
        requestId: ID,
        displayName: 'Drew Secondclaim',
        email: 'drew@example.org',
        route: 'signup',
        verification: 'duplicate_claim',
        firstName: 'Drew',
        lastName: FAKE_LAST,
        membershipNumber: FAKE_NUMBER,
        earlierClaim: { displayName: 'Jordan Firstclaim', firstName: 'Jordan', lastName: 'Firstclaim', membershipNumber: FAKE_NUMBER },
      },
    ]);
    expect(await api.listRejectedSignups(PERSON)).toEqual([{ requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', verification: 'unchecked', lastName: 'Example', membershipNumber: '42' }]);
  });

  it('sends the first name with the sign-up', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        submitSignup: (req) => {
          seen.push({ firstName: req.firstName, lastName: req.lastName, membershipNumber: req.membershipNumber });
          return { requestId: ID };
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    await api.submitSignup(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER });
    expect(seen).toEqual([{ firstName: 'Jordan', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER }]);
  });

  it('sends a change of profile as the two names alone, with the person\'s bearer', async () => {
    const seen: unknown[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        updateMyProfile: (req) => {
          seen.push({ firstName: req.firstName, lastName: req.lastName, unknown: req.$unknown ?? [] });
          return {};
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    await api.updateMyProfile(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST });
    expect(seen).toEqual([{ firstName: 'Jordan', lastName: FAKE_LAST, unknown: [] }]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
    expect(lines).toEqual([]);
  });

  it.each([
    [Code.InvalidArgument, 'invalid', 'invalid_argument'],
    [Code.FailedPrecondition, 'not_member', 'failed_precondition'],
  ] as const)('says a refused change (%s) by its kind, %s, and logs the call and code only', async (code, reason, logged) => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        updateMyProfile: () => {
          throw new ConnectError(`refused ${FAKE_NUMBER} ${FAKE_LAST}`, code);
        },
      }),
    );
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    const error = await api.updateMyProfile(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProfileRefused);
    expect((error as ProfileRefused).reason).toBe(reason);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([{ level: 'warn', msg: 'api refused the profile change', rpc: 'UpdateMyProfile', code: logged }]);
    expect(`${lines.join('\n')} ${String(error)}`).not.toMatch(new RegExp(`${FAKE_NUMBER}|${FAKE_LAST}|Jordan|tok-en`));
  });

  it('asks to sign in again on a refused token, is unavailable on anything else, and never logs the number from an API message', async () => {
    let code = Code.Unauthenticated;
    const fail = () => {
      throw new ConnectError(`no account for ${FAKE_NUMBER}`, code);
    };
    const server = await grpcServer((router) => router.service(MembershipService, { updateMyProfile: fail, getMyAccount: fail, listSignupRequests: fail }));
    const lines: string[] = [];
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    await expect(api.updateMyProfile(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST })).rejects.toBeInstanceOf(MembershipSignInAgain);
    code = Code.Internal;
    await expect(api.updateMyProfile(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST })).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.getMyAccount(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.listSignupRequests(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    expect(lines).toHaveLength(4);
    expect(lines.join('\n')).not.toMatch(new RegExp(`${FAKE_NUMBER}|${FAKE_LAST}|Jordan`));
    await expect(unavailableMembership().updateMyProfile(PERSON, { firstName: 'Jordan', lastName: FAKE_LAST })).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

describe('grpcMembership: PROFILE-ERASE, the Admin\'s records', () => {
  const DECIDED = new Date('2026-11-05T16:00:00Z');

  it('lists the decided sign-ups by name, with what was typed, the decision and the account', async () => {
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRecords: () => ({
          records: [
            { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, decision: SignupDecision.APPROVED, decidedAt: timestampFromDate(DECIDED), accountStatus: MemberStatus.MEMBER },
            { requestId: ID, displayName: 'Lee Example', email: 'lee@example.org', decision: SignupDecision.REJECTED, accountStatus: MemberStatus.REMOVED },
            { requestId: ID, displayName: 'Sam Example', email: 'sam@example.org', decision: SignupDecision.REOPENED },
          ],
        }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listSignupRecords(PERSON)).toEqual([
      { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, decision: 'approved', decidedAt: DECIDED, status: 'member' },
      { requestId: ID, displayName: 'Lee Example', email: 'lee@example.org', decision: 'rejected', status: 'removed' },
      { requestId: ID, displayName: 'Sam Example', email: 'sam@example.org', decision: 'reopened' },
    ]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  // Merge with OFFICER-VERIFY: the shared SignupDecision now has PENDING too (GetSignupRequest); a record is decided.
  it.each([
    ['unset', SignupDecision.UNSPECIFIED],
    ['pending', SignupDecision.PENDING],
  ])('refuses a record whose decision it cannot read: %s', async (_what, decision) => {
    const server = await grpcServer((router) => router.service(MembershipService, { listSignupRecords: () => ({ records: [{ requestId: ID, decision }] }) }));
    await expect(grpcMembership(config(server.url), () => {}).listSignupRecords(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('erases a record with the Admin\'s bearer, and says how many and whether access ended', async () => {
    const seen: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        eraseSignup: (req) => {
          seen.push(req.requestId);
          return { erased: 2, accessEnded: true };
        },
      }),
    );
    expect(await grpcMembership(config(server.url), () => {}).eraseSignup(PERSON, ID)).toEqual({ erased: 2, accessEnded: true });
    expect(seen).toEqual([ID]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  it.each([
    [Code.PermissionDenied, 'own'],
    [Code.FailedPrecondition, 'closed'],
    [Code.NotFound, 'closed'],
    [Code.InvalidArgument, 'closed'],
  ] as const)('says an erasure the API refuses (%s) by kind, logged by call and code only', async (code, reason) => {
    const lines: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        eraseSignup: () => {
          throw new ConnectError(`secret ${FAKE_NUMBER}`, code);
        },
      }),
    );
    const error = await grpcMembership(config(server.url), (line) => lines.push(line)).eraseSignup(PERSON, ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DecisionRefused);
    expect((error as DecisionRefused).reason).toBe(reason);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'warn', rpc: 'EraseSignup' });
    expect(lines.join('')).not.toContain(FAKE_NUMBER);
    expect(lines.join('')).not.toContain('person.tok-en');
  });

  it('corrects a number with the Admin\'s bearer, sending the number and the reason as its code', async () => {
    const seen: object[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        correctMembershipNumber: (req) => {
          seen.push({ requestId: req.requestId, membershipNumber: req.membershipNumber, reason: req.reason });
          return {};
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    for (const reason of ['typed_wrong', 'card_differs', 'new_number'] as const) await api.correctMembershipNumber(PERSON, ID, { membershipNumber: FAKE_NUMBER, reason });
    expect(seen).toEqual([
      { requestId: ID, membershipNumber: FAKE_NUMBER, reason: CorrectionReason.TYPED_WRONG },
      { requestId: ID, membershipNumber: FAKE_NUMBER, reason: CorrectionReason.CARD_DIFFERS },
      { requestId: ID, membershipNumber: FAKE_NUMBER, reason: CorrectionReason.NEW_NUMBER },
    ]);
  });

  it.each([
    [Code.InvalidArgument, 'invalid'],
    [Code.PermissionDenied, 'own'],
    [Code.FailedPrecondition, 'closed'],
    [Code.NotFound, 'closed'],
    [Code.AlreadyExists, 'taken'],
  ] as const)('says a correction the API refuses (%s) by kind, and never logs the number or the reason', async (code, reason) => {
    const lines: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        correctMembershipNumber: () => {
          throw new ConnectError(`secret ${FAKE_NUMBER}`, code);
        },
      }),
    );
    const error = await grpcMembership(config(server.url), (line) => lines.push(line))
      .correctMembershipNumber(PERSON, ID, { membershipNumber: FAKE_NUMBER, reason: 'card_differs' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CorrectionRefused);
    expect((error as CorrectionRefused).reason).toBe(reason);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'warn', msg: 'api refused the correction', rpc: 'CorrectMembershipNumber' });
    expect(lines.join('')).not.toContain(FAKE_NUMBER);
    expect(lines.join('')).not.toContain('card_differs');
  });

  it('asks to sign in again when the token is refused, and is unavailable when the API is set up wrongly or fails', async () => {
    const refuse = () => {
      throw new ConnectError('invalid token', Code.Unauthenticated);
    };
    const server = await grpcServer((router) => router.service(MembershipService, { listSignupRecords: refuse, eraseSignup: refuse, correctMembershipNumber: refuse }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.listSignupRecords(PERSON)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.eraseSignup(PERSON, ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.correctMembershipNumber(PERSON, ID, { membershipNumber: '1', reason: 'typed_wrong' })).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(unavailableMembership().listSignupRecords(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unavailableMembership().eraseSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unavailableMembership().correctMembershipNumber(PERSON, ID, { membershipNumber: '1', reason: 'typed_wrong' })).rejects.toBeInstanceOf(ApiUnavailable);
    const down = await grpcServer((router) =>
      router.service(MembershipService, {
        eraseSignup: () => {
          throw new ConnectError('boom', Code.Internal);
        },
        correctMembershipNumber: () => {
          throw new ConnectError('boom', Code.Internal);
        },
      }),
    );
    await expect(grpcMembership(config(down.url), () => {}).eraseSignup(PERSON, ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(grpcMembership(config(down.url), () => {}).correctMembershipNumber(PERSON, ID, { membershipNumber: '1', reason: 'typed_wrong' })).rejects.toBeInstanceOf(ApiUnavailable);
  });
});

// MEMBERS-PAGE: the officers' members page reads the member list and one member, and acts on them, with the
// signed-in person's own token; the API decides who may.
describe('grpcMembership: MEMBERS-PAGE', () => {
  const MEMBER_ID = 'a'.repeat(64);
  const member = {
    subject: 'sub-made-up',
    id: MEMBER_ID,
    displayName: 'Kai Example',
    email: 'kai@example.org',
    status: MemberStatus.AFFILIATE,
    route: AccountRoute.SIGNUP,
    verifiedOn: { year: 2026, month: 3, day: 3 },
    recheckDue: false,
    localGroupStanding: LocalGroupStanding.GUEST,
    granted: true,
  };
  const read = {
    id: MEMBER_ID,
    subject: 'sub-made-up',
    displayName: 'Kai Example',
    email: 'kai@example.org',
    status: 'affiliate',
    route: 'signup',
    verifiedOn: '2026-03-03',
    recheckDue: false,
    localGroup: 'guest',
    granted: true,
  };

  it('lists members with the name to find and the filter, by name, with the bearer', async () => {
    const seen: object[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listMembers: (req) => {
          seen.push({ query: req.query, filter: req.filter, recheckDueOnly: req.recheckDueOnly });
          return { members: [member, { subject: 'sub-b', id: 'b'.repeat(64), status: MemberStatus.LAPSED, route: AccountRoute.INVITE, recheckDue: true }] };
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.listMembers(PERSON, { query: 'Kai', filter: 'guests' })).toEqual([
      read,
      { id: 'b'.repeat(64), subject: 'sub-b', displayName: '', email: '', status: 'lapsed', route: 'invite', recheckDue: true, granted: false },
    ]);
    await api.listMembers(PERSON);
    await api.listMembers(PERSON, { filter: 'recheck_due' });
    await api.listMembers(PERSON, { filter: 'all' });
    expect(seen).toEqual([
      { query: 'Kai', filter: MemberFilter.GUESTS, recheckDueOnly: false },
      { query: '', filter: MemberFilter.ALL, recheckDueOnly: false },
      // An older API reads recheck_due_only; a newer one the filter: both say the same.
      { query: '', filter: MemberFilter.RECHECK_DUE, recheckDueOnly: true },
      { query: '', filter: MemberFilter.ALL, recheckDueOnly: false },
    ]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  it.each([
    [Code.InvalidArgument, 'invalid'],
    [Code.FailedPrecondition, 'guests_off'],
  ] as const)('says a list the API refuses (%s) by kind, never logging the name to find', async (code, reason) => {
    const lines: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listMembers: () => {
          throw new ConnectError('refused Zebedee', code);
        },
      }),
    );
    const error = await grpcMembership(config(server.url), (line) => lines.push(line)).listMembers(PERSON, { query: 'Zebedee' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MemberListRefused);
    expect((error as MemberListRefused).reason).toBe(reason);
    expect(JSON.parse(lines[0] as string)).toEqual({ level: 'warn', msg: 'api refused the member list', rpc: 'ListMembers', code: code === Code.InvalidArgument ? 'invalid_argument' : 'failed_precondition' });
    expect(lines.join('')).not.toContain('Zebedee');
  });

  it('NAME-HISTORY: reads the earlier names of a member, of a record and of an earlier claim, with its email', async () => {
    const at = new Date('2026-12-20T18:00:00Z');
    const earlierNames = [{ firstName: 'Kai', lastName: 'Before', confirmedByCheck: true, changedAt: timestampFromDate(at) }, { lastName: 'Undated' }];
    const claim = { displayName: 'Kai Example', email: 'kai@example.org', nameChangedAfterCheck: true };
    const waiting = { requestId: ID, displayName: 'Lee Example', email: 'lee@example.org', route: AccountRoute.SIGNUP, verification: Verification.DUPLICATE_CLAIM };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMember: () => ({ member, profile: { firstName: 'Kai', lastName: 'Example', membershipNumber: FAKE_NUMBER }, earlierNames }),
        listSignupRecords: () => ({ records: [{ requestId: ID, displayName: 'Kai Example', email: 'kai@example.org', decision: SignupDecision.APPROVED, earlierNames }] }),
        listSignupRequests: () => ({ requests: [{ ...waiting, earlierClaim: { ...claim, confirmedFirstName: 'Kai', confirmedLastName: 'Before' } }, { ...waiting, earlierClaim: claim }] }),
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    const names = [{ firstName: 'Kai', lastName: 'Before', confirmed: true, changedAt: at }, { lastName: 'Undated', confirmed: false }];
    expect((await api.getMember(PERSON, MEMBER_ID))?.earlierNames).toEqual(names);
    expect((await api.listSignupRecords(PERSON))[0]?.earlierNames).toEqual(names);
    const read = { displayName: 'Kai Example', email: 'kai@example.org' };
    expect((await api.listSignupRequests(PERSON)).map((r) => r.earlierClaim)).toEqual([{ ...read, nameChanged: { confirmedName: 'Kai Before' } }, { ...read, nameChanged: {} }]);
  });

  it('Reads that a sign-up still waits for its check, and the answers that came after an approval; marks one seen', async () => {
    const approvedAt = new Date('2026-12-20T18:00:00Z');
    const seen: string[] = [];
    const pending = { requestId: ID, displayName: 'Lee Example', email: 'lee@example.org', route: AccountRoute.SIGNUP, verification: Verification.UNCHECKED };
    const who = { requestId: ID, displayName: 'Kai Example', email: 'kai@example.org' };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        listSignupRequests: () => ({
          requests: [{ ...pending, awaitingCheck: true }, pending],
          lateChecks: [
            { ...who, lastName: 'Example', approvedAt: timestampFromDate(approvedAt), verification: Verification.VERIFIED_LOCAL, reportedOn: { year: 2026, month: 12, day: 21 }, firstNameMatched: false, localGroup: 'Madeup Mensa', localGroupStanding: LocalGroupStanding.GUEST },
            { ...who, verification: Verification.DUPLICATE_CLAIM, nameChanged: true, earlierClaim: { displayName: 'Ann First', email: 'first@example.org' } },
          ],
        }),
        markLateCheckSeen: (req) => {
          seen.push(req.requestId);
          if (seen.length > 1) throw new ConnectError('none waiting', Code.NotFound);
          return {};
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    const { requests, lateChecks } = await api.signupQueue(PERSON);
    expect(requests.map((r) => r.awaitingCheck)).toEqual([true, undefined]);
    expect(lateChecks).toEqual([
      { ...who, lastName: 'Example', approvedAt, verification: 'verified_local', reportedOn: '2026-12-21', firstNameMatched: false, localGroup: 'Madeup Mensa', localGroupStanding: 'guest' },
      { ...who, verification: 'duplicate_claim', nameChanged: true, earlierClaim: { displayName: 'Ann First', email: 'first@example.org' } },
    ]);
    await api.markLateCheckSeen(PERSON, ID);
    await expect(api.markLateCheckSeen(PERSON, ID)).rejects.toBeInstanceOf(DecisionRefused);
    expect(seen).toEqual([ID, ID]);
  });

  it("NAME-HISTORY: reads the day's limit on a change, and on a fresh check with another name, as too many", async () => {
    const limit = () => {
      throw new ConnectError('a name is changed at most 5 times a day', Code.ResourceExhausted);
    };
    const server = await grpcServer((router) => router.service(MembershipService, { updateMyProfile: limit, submitSignup: limit }));
    const api = grpcMembership(config(server.url), () => {});
    const names = { firstName: 'Kai', lastName: 'Example' };
    for (const call of [api.updateMyProfile(PERSON, names), api.submitSignup(PERSON, { ...names, membershipNumber: '' })]) {
      const error = await call.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ProfileRefused);
      expect((error as ProfileRefused).reason).toBe('too_many');
    }
  });

  it('reads one member by id, and the profile when the API sends it', async () => {
    const seen: string[] = [];
    let profile: object | undefined = { firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, localGroup: 'Madeup Mensa' };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMember: (req) => {
          seen.push(req.id);
          return profile === undefined ? { member } : { member, profile };
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    expect(await api.getMember(PERSON, MEMBER_ID)).toEqual({ member: read, profile: { firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER, localGroup: 'Madeup Mensa' } });
    profile = { firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER };
    expect((await api.getMember(PERSON, MEMBER_ID))?.profile).toEqual({ firstName: 'Kai', lastName: FAKE_LAST, membershipNumber: FAKE_NUMBER });
    profile = undefined;
    expect(await api.getMember(PERSON, MEMBER_ID)).toEqual({ member: read });
    expect(seen).toEqual([MEMBER_ID, MEMBER_ID, MEMBER_ID]);
    expect(server.headers[0]?.['authorization']).toBe('Bearer person.tok-en');
  });

  it('never sends an id that is not one: none for an address made up or carrying a number', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { getMember: () => ({ member }) }));
    const api = grpcMembership(config(server.url), () => {});
    for (const id of ['', FAKE_NUMBER, 'A'.repeat(64), `${MEMBER_ID}a`, '../x']) expect(await api.getMember(PERSON, id)).toBeUndefined();
    expect(server.headers).toEqual([]);
  });

  it.each([Code.NotFound, Code.InvalidArgument])('reads a member the API does not give (%s) as none, logged as a refusal', async (code) => {
    const lines: string[] = [];
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        getMember: () => {
          throw new ConnectError('gone', code);
        },
      }),
    );
    expect(await grpcMembership(config(server.url), (line) => lines.push(line)).getMember(PERSON, MEMBER_ID)).toBeUndefined();
    expect(JSON.parse(lines[0] as string)).toMatchObject({ level: 'warn', msg: 'api gave no member', rpc: 'GetMember' });
  });

  it('a member answer with no member, or a value the site cannot read, is unavailable', async () => {
    let answer: object = {};
    const server = await grpcServer((router) => router.service(MembershipService, { getMember: () => answer }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.getMember(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    answer = { member: { ...member, status: MemberStatus.UNSPECIFIED } };
    await expect(api.getMember(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('removes, confirms, grants by subject and revokes by id, with the bearer, and returns the account', async () => {
    const seen: string[] = [];
    const account = { status: MemberStatus.MEMBER, route: AccountRoute.SIGNUP, verifiedOn: { year: 2026, month: 10, day: 22 }, localGroupStanding: LocalGroupStanding.GUEST };
    const server = await grpcServer((router) =>
      router.service(MembershipService, {
        removeMember: (req) => {
          seen.push(`remove ${req.subject}`);
          return {};
        },
        confirmMember: (req) => {
          seen.push(`confirm ${req.subject}`);
          return { account };
        },
        grantAffiliate: (req) => {
          seen.push(`grant ${req.subject}`);
          return { account: { ...account, status: MemberStatus.AFFILIATE } };
        },
        revokeAffiliate: (req) => {
          seen.push(`revoke ${req.id}`);
          return { account };
        },
      }),
    );
    const api = grpcMembership(config(server.url), () => {});
    await api.removeMember(PERSON, 'sub-made-up');
    expect(await api.confirmMember(PERSON, 'sub-made-up')).toEqual({ status: 'member', route: 'signup', verifiedOn: '2026-10-22', localGroup: 'guest' });
    expect(await api.grantAffiliate(PERSON, 'sub-made-up')).toMatchObject({ status: 'affiliate' });
    expect(await api.revokeAffiliate(PERSON, MEMBER_ID)).toEqual({ status: 'member', route: 'signup', verifiedOn: '2026-10-22', localGroup: 'guest' });
    expect(seen).toEqual(['remove sub-made-up', 'confirm sub-made-up', 'grant sub-made-up', `revoke ${MEMBER_ID}`]);
    expect(server.headers.map((h) => h['authorization'])).toEqual(Array(4).fill('Bearer person.tok-en'));
  });

  it('a write answered with no account is unavailable', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { confirmMember: () => ({}), grantAffiliate: () => ({}), revokeAffiliate: () => ({}) }));
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.confirmMember(PERSON, 'sub-made-up')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.grantAffiliate(PERSON, 'sub-made-up')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(api.revokeAffiliate(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });

  it('never sends a revoke for an id that is not one: refused as closed, unsent', async () => {
    const server = await grpcServer((router) => router.service(MembershipService, { revokeAffiliate: () => ({}) }));
    const error = await grpcMembership(config(server.url), () => {}).revokeAffiliate(PERSON, FAKE_NUMBER).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DecisionRefused);
    expect((error as DecisionRefused).reason).toBe('closed');
    expect(server.headers).toEqual([]);
  });

  it.each([
    [Code.PermissionDenied, 'own'],
    [Code.FailedPrecondition, 'closed'],
    [Code.NotFound, 'closed'],
    [Code.InvalidArgument, 'closed'],
  ] as const)('says a write the API refuses (%s) by kind, for each write, logged by call and code only', async (code, reason) => {
    const lines: string[] = [];
    const refuse = () => {
      throw new ConnectError(`secret ${FAKE_NUMBER}`, code);
    };
    const server = await grpcServer((router) => router.service(MembershipService, { removeMember: refuse, confirmMember: refuse, grantAffiliate: refuse, revokeAffiliate: refuse }));
    const api = grpcMembership(config(server.url), (line) => lines.push(line));
    for (const write of [() => api.removeMember(PERSON, 'sub-x'), () => api.confirmMember(PERSON, 'sub-x'), () => api.grantAffiliate(PERSON, 'sub-x'), () => api.revokeAffiliate(PERSON, MEMBER_ID)]) {
      const error = await write().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DecisionRefused);
      expect((error as DecisionRefused).reason).toBe(reason);
    }
    expect(lines.map((l) => (JSON.parse(l) as { rpc: string }).rpc)).toEqual(['RemoveMember', 'ConfirmMember', 'GrantAffiliate', 'RevokeAffiliate']);
    expect(lines.join('')).not.toContain(FAKE_NUMBER);
    expect(lines.join('')).not.toContain('person.tok-en');
  });

  it('asks to sign in again on a refused token, and is unavailable when the API fails or is set up wrongly', async () => {
    const refuse = () => {
      throw new ConnectError('invalid token', Code.Unauthenticated);
    };
    const server = await grpcServer((router) =>
      router.service(MembershipService, { listMembers: refuse, getMember: refuse, removeMember: refuse, confirmMember: refuse, grantAffiliate: refuse, revokeAffiliate: refuse }),
    );
    const api = grpcMembership(config(server.url), () => {});
    await expect(api.listMembers(PERSON)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.getMember(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.removeMember(PERSON, 'sub-x')).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.confirmMember(PERSON, 'sub-x')).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.grantAffiliate(PERSON, 'sub-x')).rejects.toBeInstanceOf(MembershipSignInAgain);
    await expect(api.revokeAffiliate(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(MembershipSignInAgain);
    const boom = () => {
      throw new ConnectError('boom', Code.Internal);
    };
    const down = await grpcServer((router) => router.service(MembershipService, { listMembers: boom, getMember: boom, removeMember: boom }));
    const failing = grpcMembership(config(down.url), () => {});
    await expect(failing.listMembers(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(failing.getMember(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(failing.removeMember(PERSON, 'sub-x')).rejects.toBeInstanceOf(ApiUnavailable);
    const unset = unavailableMembership();
    await expect(unset.listMembers(PERSON)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unset.getMember(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unset.removeMember(PERSON, 'sub-x')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unset.confirmMember(PERSON, 'sub-x')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unset.grantAffiliate(PERSON, 'sub-x')).rejects.toBeInstanceOf(ApiUnavailable);
    await expect(unset.revokeAffiliate(PERSON, MEMBER_ID)).rejects.toBeInstanceOf(ApiUnavailable);
  });
});
