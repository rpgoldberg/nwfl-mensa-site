// The caller and the audience come ONLY from the verified token (P17), plus,
// for members, the account's standing in member_account (AC6 b: the database,
// not the token, which can be a month stale). No token is PUBLIC; a token that
// does not verify is refused, never downgraded; no header or field raises it.
// Each service has one kind of caller: the agent reaches only NewsletterService,
// the verifier only MembershipVerifierService, and site callers neither.
import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { Health, HealthCheckResponse_ServingStatus } from '../gen/grpc/health/v1/health_pb.js';
import { EventService } from '../gen/nwfl/mensa/v1/event_pb.js';
import { MembershipVerifierService } from '../gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { NewsletterService } from '../gen/nwfl/mensa/v1/newsletter_pb.js';
import { LinkCheckService } from '../gen/nwfl/mensa/v1/link_check_pb.js';
import {
  ANONYMOUS,
  type Caller,
  DEFAULT_EDGE_CLIENT_IDS,
  type MemberStanding,
  type TokenVerifier,
  audienceFor,
  authInterceptor,
  callerOf,
  isEdgePeer,
  noStanding,
  rejectAllTokens,
} from './caller.js';

describe('audienceFor', () => {
  it.each([
    [[], false, 'public'],
    [['nwfl-pending'], false, 'public'],
    [['nwfl-members'], false, 'public'],
    [['nwfl-affiliates'], false, 'public'],
    [[], true, 'members'],
    [['nwfl-officers'], false, 'officers'],
    [['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'], true, 'officers'],
    [['fc-admins', 'members', 'officers', 'NWFL-OFFICERS'], false, 'public'],
  ])('maps groups %j with standing %s to %s', (groups, member, audience) => {
    expect(audienceFor(groups, member)).toBe(audience);
  });
});

const EDGE = DEFAULT_EDGE_CLIENT_IDS[0] as string;
const WEB = 'nwfl-web.nwfl.serviceaccount.identity.linkerd.cluster.local';

const fakeVerifier: TokenVerifier = {
  verify: (token) => {
    if (token === 'member-token') return Promise.resolve({ client: 'site', subject: 'sub-member', groups: ['nwfl-members', 'other-tenant'], scopes: [] });
    if (token === 'lapsed-token') return Promise.resolve({ client: 'site', subject: 'sub-lapsed', groups: ['nwfl-members'], scopes: [] });
    if (token === 'named-token') return Promise.resolve({ client: 'site', subject: 'sub-named', groups: [], scopes: [], name: 'Pat Example', email: 'pat@example.org' });
    if (token === 'officer-token') return Promise.resolve({ client: 'site', subject: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'], scopes: [] });
    if (token === 'agent-token') return Promise.resolve({ client: 'agent', subject: 'svc-nwfl-newsletter', groups: [], scopes: ['newsletter.read'] });
    if (token === 'verifier-token') return Promise.resolve({ client: 'verifier', subject: 'svc-nwfl-verifier', groups: [], scopes: ['membership.verify'] });
    // L-ITEM: the link checker; groups in its token (none are expected) grant nothing.
    if (token === 'linkcheck-token') return Promise.resolve({ client: 'linkcheck', subject: 'svc-nwfl-linkcheck', groups: ['nwfl-officers', 'nwfl-admin'], scopes: ['links.check'] });
    if (token === 'system-linkcheck-token') return Promise.resolve({ client: 'linkcheck', subject: 'system:issue-loader', groups: [], scopes: ['links.check'] });
    // EDITOR A1: a token naming a system subject, as the issue loader writes (load.ts LOADER).
    if (token === 'system-site-token') return Promise.resolve({ client: 'site', subject: 'system:issue-loader', groups: ['nwfl-officers', 'nwfl-admin', 'nwfl-webmaster'], scopes: [] });
    if (token === 'system-agent-token') return Promise.resolve({ client: 'agent', subject: 'system:issue-loader', groups: [], scopes: ['newsletter.read'] });
    if (token === 'system-other-token') return Promise.resolve({ client: 'site', subject: 'system:anything', groups: ['nwfl-officers'], scopes: [] });
    if (token === 'systemish-token') return Promise.resolve({ client: 'site', subject: 'System:issue-loader', groups: ['nwfl-officers'], scopes: [] });
    return Promise.reject(new ConnectError('kid unknown: details an attacker should not see', Code.PermissionDenied));
  },
};
const standing: MemberStanding = { officerToolsHeld: () => Promise.resolve(false), standingOf: (subject) => Promise.resolve(subject === 'sub-member' ? 'unconfirmed' : 'none') };

function harness(verifier: TokenVerifier = fakeVerifier, memberStanding: MemberStanding = standing, groupPrefix?: string, officerVerify?: boolean) {
  let seen: Caller | undefined;
  const record = (values: Parameters<typeof callerOf>[0]): void => {
    seen = callerOf(values);
  };
  const transport = createRouterTransport(
    ({ service }) => {
      service(Health, {
        check: (_request, ctx) => {
          record(ctx.values);
          return { status: HealthCheckResponse_ServingStatus.SERVING };
        },
      });
      service(EventService, {
        listVenues: (_request, ctx) => {
          record(ctx.values);
          return { venues: [] };
        },
      });
      service(NewsletterService, {
        listEditions: (_request, ctx) => {
          record(ctx.values);
          return { editions: [] };
        },
      });
      service(MembershipVerifierService, {
        listPendingVerifications: (_request, ctx) => {
          record(ctx.values);
          return { pending: [] };
        },
      });
      service(LinkCheckService, {
        listLinksAwaitingVerdict: (_request, ctx) => {
          record(ctx.values);
          return { urls: [] };
        },
      });
    },
    {
      router: {
        interceptors: [
          authInterceptor({
            verifier,
            standing: memberStanding,
            ...(groupPrefix === undefined ? {} : { groupPrefix }),
            ...(officerVerify === undefined ? {} : { officerVerify }),
          }),
        ],
      },
    },
  );
  const as = (headers: Record<string, string>) => ({ headers });
  const capture = async (call: () => Promise<unknown>): Promise<Caller> => {
    seen = undefined;
    await call();
    return seen as unknown as Caller;
  };
  return {
    health: (headers: Record<string, string> = {}) => capture(() => createClient(Health, transport).check({ service: '' }, as(headers))),
    events: (headers: Record<string, string> = {}) => capture(() => createClient(EventService, transport).listVenues({}, as(headers))),
    newsletter: (headers: Record<string, string> = {}) => capture(() => createClient(NewsletterService, transport).listEditions({}, as(headers))),
    verifier: (headers: Record<string, string> = {}) =>
      capture(() => createClient(MembershipVerifierService, transport).listPendingVerifications({}, as(headers))),
    linkcheck: (headers: Record<string, string> = {}) => capture(() => createClient(LinkCheckService, transport).listLinksAwaitingVerdict({}, as(headers))),
  };
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

describe('authInterceptor: who is calling', () => {
  const api = harness();

  it('treats a call with no authorization header as anonymous, audience public', async () => {
    expect(await api.events()).toEqual(ANONYMOUS);
    expect(ANONYMOUS).toMatchObject({ kind: 'anonymous', audience: 'public' });
  });

  it('makes a site caller a member only when member_account says so, whatever the token groups say', async () => {
    expect(await api.events(bearer('member-token'))).toEqual({ kind: 'user', subject: 'sub-member', groups: ['nwfl-members'], scopes: [], audience: 'members' });
    expect(await api.events(bearer('lapsed-token'))).toMatchObject({ kind: 'user', audience: 'public' });
  });

  it('carries a site caller’s name and email from the token, and a machine caller has none', async () => {
    expect(await api.events(bearer('named-token'))).toMatchObject({ kind: 'user', subject: 'sub-named', name: 'Pat Example', email: 'pat@example.org' });
    expect(await api.newsletter(bearer('agent-token'))).not.toHaveProperty('email');
  });

  it('makes a site caller an officer from the nwfl-officers group', async () => {
    expect(await api.events({ authorization: 'bearer officer-token' })).toMatchObject({ kind: 'user', subject: 'sub-officer', audience: 'officers' });
  });

  it('identifies the agent and the verifier as machine callers', async () => {
    expect(await api.newsletter(bearer('agent-token'))).toEqual({ kind: 'agent', subject: 'svc-nwfl-newsletter', groups: [], scopes: ['newsletter.read'], audience: 'members' });
    expect(await api.verifier(bearer('verifier-token'))).toMatchObject({ kind: 'verifier', audience: 'public' });
  });

  it('identifies the link checker as a machine caller at the officers audience, with no groups whatever its token carries', async () => {
    expect(await api.linkcheck(bearer('linkcheck-token'))).toEqual({ kind: 'linkcheck', subject: 'svc-nwfl-linkcheck', groups: [], scopes: ['links.check'], audience: 'officers' });
  });

  it('refuses a token that does not verify, with no detail, instead of downgrading it to public', async () => {
    const error = await api.events(bearer('forged')).catch((e: unknown) => ConnectError.from(e));
    expect(error).toMatchObject({ code: Code.Unauthenticated, rawMessage: 'invalid token' });
  });

  it.each(['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer ', 'Bearer a b', 'Token member-token', 'Bearer member-token,Bearer officer-token'])(
    'refuses a malformed authorization header: %s',
    async (header) => {
      await expect(api.events({ authorization: header })).rejects.toMatchObject({ code: Code.Unauthenticated });
    },
  );

  it('refuses a token whose subject is a system subject (the issue loader writes as one), for every kind of client', async () => {
    for (const token of ['system-site-token', 'system-other-token', 'systemish-token']) {
      await expect(api.events(bearer(token)), token).rejects.toMatchObject({ code: Code.Unauthenticated, rawMessage: 'invalid token' });
    }
    await expect(api.newsletter(bearer('system-agent-token'))).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(api.linkcheck(bearer('system-linkcheck-token'))).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('ignores every other header: no request header can choose the audience', async () => {
    expect(await api.events({ 'x-audience': 'members', 'x-nwfl-groups': 'nwfl-officers', 'l5d-client-id': WEB })).toEqual(ANONYMOUS);
  });

  it('refuses every token when verification is not configured, and makes nobody a member without a standing lookup', async () => {
    const unconfigured = harness(rejectAllTokens);
    await expect(unconfigured.events(bearer('member-token'))).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await unconfigured.events()).toEqual(ANONYMOUS);
    expect(await harness(fakeVerifier, noStanding).events(bearer('member-token'))).toMatchObject({ audience: 'public' });
  });
});

describe('authInterceptor: the chapter\'s group prefix (CF-ISO-0)', () => {
  const holding = (...groups: string[]): TokenVerifier => ({ verify: () => Promise.resolve({ client: 'site', subject: 'sub-chapter', groups, scopes: [] }) });

  it('with mensa-nwfl-, a mensa-nwfl-officers token is an officer, carried under the internal name', async () => {
    const caller = await harness(holding('mensa-nwfl-members', 'mensa-nwfl-officers'), noStanding, 'mensa-nwfl-').events(bearer('t'));
    expect(caller).toMatchObject({ kind: 'user', audience: 'officers', groups: ['nwfl-members', 'nwfl-officers'] });
  });

  it('with mensa-nwfl-, a bare nwfl-officers token is not an officer and carries no group', async () => {
    expect(await harness(holding('nwfl-officers', 'nwfl-admin'), noStanding, 'mensa-nwfl-').events(bearer('t'))).toMatchObject({ audience: 'public', groups: [] });
  });

  it('with mensa-nwfl-, another chapter\'s groups grant nothing', async () => {
    expect(await harness(holding('mensa-other-officers', 'mensa-other-admin'), noStanding, 'mensa-nwfl-').events(bearer('t'))).toMatchObject({ audience: 'public', groups: [] });
  });

  it('by default (nwfl-), today\'s nwfl-officers token is an officer and a mensa-nwfl-officers one is not', async () => {
    expect(await harness(holding('nwfl-officers'), noStanding).events(bearer('t'))).toMatchObject({ audience: 'officers', groups: ['nwfl-officers'] });
    expect(await harness(holding('mensa-nwfl-officers'), noStanding).events(bearer('t'))).toMatchObject({ audience: 'public', groups: [] });
  });
});

// OFFICER-VERIFY: with the switch on, an officer power needs member standing too. A holder without it keeps
// only the groups that carry no power, reads as the public, and the withheld groups ride apart (for the
// sign-up route and GetMyAccount only). With the switch off (the default), nothing changes.
describe('authInterceptor: officer powers need member standing (OFFICER-VERIFY)', () => {
  const ALL = ['nwfl-members', 'nwfl-officers', 'nwfl-office-membership', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers', 'nwfl-invited', 'nwfl-role-rvc'];
  const holding = (subject: string): TokenVerifier => ({ verify: () => Promise.resolve({ client: 'site', subject, groups: ALL, scopes: [] }) });
  const verified: MemberStanding = {
    officerToolsHeld: (subject) => Promise.resolve(subject === 'sub-back'),
    standingOf: (subject) =>
      Promise.resolve(({ 'sub-verified': 'chapter', 'sub-back': 'chapter', 'sub-affiliate': 'affiliate', 'sub-guest': 'guest', 'sub-unconfirmed': 'unconfirmed' } as const)[subject] ?? 'none'),
  };

  it('switched on, withholds every power from a holder without standing, who then reads as the public', async () => {
    const caller = await harness(holding('sub-unverified'), verified, undefined, true).events(bearer('t'));
    expect(caller).toEqual({
      kind: 'user',
      subject: 'sub-unverified',
      groups: ['nwfl-members', 'nwfl-invited', 'nwfl-role-rvc'],
      withheld: ['nwfl-officers', 'nwfl-office-membership', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers'],
      scopes: [],
      audience: 'public',
    });
  });

  it.each([true, false])('switched on or off (%s), withholds every power from somebody who came back, who reads as a member', async (on) => {
    const caller = await harness(holding('sub-back'), verified, undefined, on).events(bearer('t'));
    expect(caller).toMatchObject({ groups: ['nwfl-members', 'nwfl-invited', 'nwfl-role-rvc'], withheld: ['nwfl-officers', 'nwfl-office-membership', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers'], held: true, audience: 'members' });
  });

  it('asks about a hold only for a sign-in that has a power', async () => {
    const asked: string[] = [];
    const standing: MemberStanding = { standingOf: () => Promise.resolve('chapter'), officerToolsHeld: (subject) => { asked.push(subject); return Promise.resolve(true); } };
    const plain: TokenVerifier = { verify: () => Promise.resolve({ client: 'site', subject: 'sub-plain', groups: ['nwfl-members'], scopes: [] }) };
    expect(await harness(plain, standing).events(bearer('t'))).not.toHaveProperty('held');
    expect(asked).toEqual([]);
  });

  it('switched on, keeps every power of a holder with standing, at the officers audience, with nothing withheld', async () => {
    const caller = await harness(holding('sub-verified'), verified, undefined, true).events(bearer('t'));
    expect(caller).toEqual({ kind: 'user', subject: 'sub-verified', groups: ALL, scopes: [], audience: 'officers' });
  });

  it('switched on, an affiliate keeps every power; an unconfirmed member reads as a member, a guest too, powers withheld', async () => {
    expect(await harness(holding('sub-affiliate'), verified, undefined, true).events(bearer('t'))).toMatchObject({ groups: ALL, audience: 'officers' });
    const kept = ['nwfl-members', 'nwfl-invited', 'nwfl-role-rvc'];
    const unconfirmed = await harness(holding('sub-unconfirmed'), verified, undefined, true).events(bearer('t'));
    expect(unconfirmed).toMatchObject({ groups: kept, audience: 'members' });
    expect(unconfirmed).not.toHaveProperty('eventsAudience');
    const guest = await harness(holding('sub-guest'), verified, undefined, true).events(bearer('t'));
    expect(guest).toMatchObject({ groups: kept, audience: 'members' });
    expect(guest).not.toHaveProperty('eventsAudience');
  });

  // Fix round 1 (the orchestrator's rule: switched off, everything as develop) replaces a test that pinned
  // the guest policy with the switch off: there is no guest standing then, so a guest reads as a member.
  it('switched off (and by default), reads a guest or an unconfirmed member as a member, events too, as before', async () => {
    for (const subject of ['sub-guest', 'sub-unconfirmed']) {
      const reader: TokenVerifier = { verify: () => Promise.resolve({ client: 'site', subject, groups: ['nwfl-members'], scopes: [] }) };
      for (const api of [harness(reader, verified, undefined, false), harness(reader, verified)]) {
        expect(await api.events(bearer('t'))).toEqual({ kind: 'user', subject, groups: ['nwfl-members'], scopes: [], audience: 'members' });
      }
    }
  });

  it('switched on, a member without a power is untouched', async () => {
    expect(await harness(fakeVerifier, standing, undefined, true).events(bearer('member-token'))).toEqual({
      kind: 'user',
      subject: 'sub-member',
      groups: ['nwfl-members'],
      scopes: [],
      audience: 'members',
    });
  });

  it('switched off (and by default), a holder without standing keeps every power, as before', async () => {
    for (const api of [harness(holding('sub-unverified'), verified, undefined, false), harness(holding('sub-unverified'), verified)]) {
      const caller = await api.events(bearer('t'));
      expect(caller).toEqual({ kind: 'user', subject: 'sub-unverified', groups: ALL, scopes: [], audience: 'officers' });
    }
  });

  it('switched on, machine callers are untouched: the link checker still reads at the officers audience', async () => {
    expect(await harness(fakeVerifier, noStanding, undefined, true).linkcheck(bearer('linkcheck-token'))).toEqual({
      kind: 'linkcheck',
      subject: 'svc-nwfl-linkcheck',
      groups: [],
      scopes: ['links.check'],
      audience: 'officers',
    });
  });
});

describe('authInterceptor: one kind of caller per service', () => {
  const api = harness();

  it('admits only the agent to NewsletterService', async () => {
    await expect(api.newsletter()).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(api.newsletter(bearer('officer-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.newsletter(bearer('verifier-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await api.newsletter(bearer('agent-token'))).kind).toBe('agent');
  });

  it('admits only the verifier to MembershipVerifierService', async () => {
    await expect(api.verifier()).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(api.verifier(bearer('member-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.verifier(bearer('agent-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await api.verifier(bearer('verifier-token'))).kind).toBe('verifier');
  });

  it('admits only the link checker to LinkCheckService: no token, a site user (an officer too), the agent and the verifier are refused', async () => {
    await expect(api.linkcheck()).rejects.toMatchObject({ code: Code.Unauthenticated });
    for (const token of ['member-token', 'officer-token', 'agent-token', 'verifier-token']) {
      await expect(api.linkcheck(bearer(token))).rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    expect((await api.linkcheck(bearer('linkcheck-token'))).kind).toBe('linkcheck');
  });

  it('refuses the agent, the verifier and the link checker everywhere else, health included', async () => {
    for (const token of ['agent-token', 'verifier-token', 'linkcheck-token']) {
      await expect(api.events(bearer(token))).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(api.health(bearer(token))).rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    await expect(api.newsletter(bearer('linkcheck-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.verifier(bearer('linkcheck-token'))).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await api.events(bearer('member-token'))).kind).toBe('user');
  });
});

describe('authInterceptor: the mesh identity (l5d-client-id) only ever narrows', () => {
  // linkerd2-proxy v2.359.0 (the proxy of Linkerd edge-26.6.3) sets this header
  // on every inbound HTTP request from the mTLS peer identity, replacing any
  // value the client sent, and removes it when there is none
  // (linkerd/app/inbound/src/http/set_identity_header.rs lines 79-85, applied
  // in linkerd/app/inbound/src/http/server.rs line 63). The API still never
  // lets it GRANT anything: it only restricts the edge path.
  const api = harness();

  it('limits a call that arrived through the edge to the agent and verifier services', async () => {
    await expect(api.events({ ...bearer('officer-token'), 'l5d-client-id': EDGE })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.events({ 'l5d-client-id': EDGE })).rejects.toMatchObject({ code: Code.PermissionDenied });
    await expect(api.health({ 'l5d-client-id': EDGE })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await api.newsletter({ ...bearer('agent-token'), 'l5d-client-id': EDGE })).kind).toBe('agent');
    expect((await api.verifier({ ...bearer('verifier-token'), 'l5d-client-id': EDGE })).kind).toBe('verifier');
    expect((await api.linkcheck({ ...bearer('linkcheck-token'), 'l5d-client-id': EDGE })).kind).toBe('linkcheck');
  });

  it('gives a forged web identity nothing: the agent still cannot reach EventService, and an anonymous call stays public', async () => {
    await expect(api.events({ ...bearer('agent-token'), 'l5d-client-id': WEB })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect(await api.events({ 'l5d-client-id': WEB })).toEqual(ANONYMOUS);
    await expect(api.newsletter({ ...bearer('member-token'), 'l5d-client-id': WEB })).rejects.toMatchObject({ code: Code.PermissionDenied });
  });

  it('reads the edge identity without regard to case, so a case variant is narrowed too', async () => {
    await expect(api.events({ 'l5d-client-id': EDGE.toUpperCase() })).rejects.toMatchObject({ code: Code.PermissionDenied });
    expect((await api.newsletter({ ...bearer('agent-token'), 'l5d-client-id': EDGE.toUpperCase() })).kind).toBe('agent');
  });

  it('reads a header given as several values, and no header as no edge', () => {
    const edge = new Set([EDGE]);
    expect(isEdgePeer([WEB, EDGE.toUpperCase()], edge)).toBe(true);
    expect(isEdgePeer([WEB], edge)).toBe(false);
    expect(isEdgePeer(undefined, edge)).toBe(false);
    expect(isEdgePeer(null, edge)).toBe(false);
  });

  it('refuses a header carrying several identities, which the proxy never sends', async () => {
    await expect(api.newsletter({ ...bearer('agent-token'), 'l5d-client-id': `${WEB}, ${EDGE}` })).rejects.toMatchObject({ code: Code.PermissionDenied });
  });
});

describe('callerOf', () => {
  it('fails closed when the interceptor did not run', async () => {
    const transport = createRouterTransport(({ service }) => {
      service(Health, {
        check: (_request, ctx) => {
          callerOf(ctx.values);
          return { status: HealthCheckResponse_ServingStatus.SERVING };
        },
      });
    });
    await expect(createClient(Health, transport).check({ service: '' })).rejects.toMatchObject({ code: Code.Internal });
  });
});
