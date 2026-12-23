// A3 end to end: real signed tokens, verified by jose against a local key set,
// through the production interceptors and routes, over gRPC.
import { Code } from '@connectrpc/connect';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createJwtVerifier } from '../../src/auth/jwt.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EventService } from '../../src/gen/nwfl/mensa/v1/event_pb.js';
import { MembershipVerifierService } from '../../src/gen/nwfl/mensa/v1/membership_verifier_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { type Api, dump, insertId, startApi } from '../helpers/api.js';
import { membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { CALLERS, CHECKER, STRANGER, TUNNEL, WEB } from '../helpers/callers.js';
import { live } from '../helpers/pg.js';
import { accessTokenClaims, idTokenClaims } from '../helpers/token-claims.js';

const SITE = 'https://login.example.org/application/o/nwfl-site/';
const AGENT = 'https://login.example.org/application/o/nwfl-agent/';
const VERIFIER = 'https://login.example.org/application/o/nwfl-verifier/';
// Site subjects are Authentik user UUIDs (NA1). Made-up values.
const MEMBER_SUB = '3c5e7a91-2b4d-4f6a-8c1e-5d7f9a1b3c5e';
const NO_ACCOUNT_SUB = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const OFFICER_SUB = '1f2e3d4c-5b6a-4987-a654-3f2e1d0c9b8a';
const APPROVER_SUB = '7e6d5c4b-3a29-4817-b6a5-9e8d7c6b5a49';

describe.skipIf(!live)('auth end to end', () => {
  let api: Api;
  let sign: (claims: Record<string, unknown>) => Promise<string>;
  // Every call here is the site's, by its mesh name, unless it says another.
  const auth = (token: string, name = WEB) => ({ headers: { authorization: `Bearer ${token}`, 'l5d-client-id': name } });
  const person = (sub: string, groups: string[]) => sign(accessTokenClaims({ iss: SITE, sub, groups }));

  beforeAll(async () => {
    const keys = await generateKeyPair('RS256');
    const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256' }] });
    sign = (claims) => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).setIssuedAt().setExpirationTime('5m').sign(keys.privateKey);
    const verifier = createJwtVerifier([
      { kind: 'site', issuer: SITE, audience: 'nwfl-site', jwks },
      { kind: 'agent', issuer: AGENT, audience: 'nwfl-agent', jwks, scope: 'newsletter.read', subject: 'svc-nwfl-newsletter' },
      { kind: 'verifier', issuer: VERIFIER, audience: 'nwfl-verifier', jwks, scope: 'membership.verify', subject: 'svc-nwfl-verifier' },
    ]);
    api = await startApi('nwfl_auth_e2e', { verifier, callers: CALLERS });
    await api.pool.query(
      `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', $2, now(), '2026-10-01')`,
      [MEMBER_SUB, APPROVER_SUB],
    );
    const office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('president', 'President', 'elected') RETURNING id`);
    await publishItem(api.pool, { slug: 'report', officeId: office, title: 'Report', body: { blocks: [paragraph(text('Open '), membersSpan('members-only-words'))] } });
  });

  afterAll(async () => {
    await api?.close();
  });

  const report = async (options: { headers: Record<string, string> } = { headers: { 'l5d-client-id': WEB } }): Promise<string> => dump(await api.client(ContentService).getPublishedItem({ slug: 'report' }, options));

  it('shows members content to a signed-in member with a member_account, and not to one without', async () => {
    expect(await report(auth(await person(MEMBER_SUB, ['nwfl-members'])))).toContain('members-only-words');
    expect(await report(auth(await person(NO_ACCOUNT_SUB, ['nwfl-members'])))).not.toContain('members-only-words');
    expect(await report()).not.toContain('members-only-words');
  });

  it('refuses a site token whose subject is not a UUID, even one naming a member_account, and never reads it as public', async () => {
    // startApi seeds a member_account under 'sub-member'; the token's groups would make it an officer.
    const named = await person('sub-member', ['nwfl-members', 'nwfl-officers']);
    await expect(report(auth(named))).rejects.toMatchObject({ code: Code.Unauthenticated });
    await expect(report(auth(await person(MEMBER_SUB.toUpperCase(), ['nwfl-members'])))).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
  });

  it('refuses a token signed by anyone else', async () => {
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT(accessTokenClaims({ iss: SITE, sub: MEMBER_SUB, groups: ['nwfl-officers'] }))
      .setIssuedAt()
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setExpirationTime('5m')
      .sign(other.privateKey);
    await expect(report(auth(forged))).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('keeps the agent out of the site services and the site out of NewsletterService', async () => {
    const agent = await sign({ iss: AGENT, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read' });
    await expect(api.client(EventService).listVenues({}, auth(agent))).rejects.toMatchObject({ code: Code.PermissionDenied });
    const member = await person(MEMBER_SUB, ['nwfl-members']);
    await expect(api.client(NewsletterService).listEditions({}, auth(member))).rejects.toMatchObject({ code: Code.PermissionDenied });
    // The agent passes the gate and is answered.
    await expect(api.client(NewsletterService).listEditions({}, auth(agent))).resolves.toMatchObject({ editions: [] });
  });

  it('serves the pages to a signed-in member by the access token alone, not by the ID token of the same sign-in', async () => {
    const claims = { iss: SITE, sub: MEMBER_SUB, groups: ['nwfl-members'] };
    expect(await report(auth(await sign(accessTokenClaims(claims))))).toContain('members-only-words');
    for (const id of [idTokenClaims(claims), idTokenClaims({ ...claims, azp: 'nwfl-site' })]) {
      await expect(report(auth(await sign(id)))).rejects.toMatchObject({ code: Code.Unauthenticated });
    }
  });

  it('serves each service to its own callers alone, by mesh name, whatever the token', async () => {
    const officer = await person(OFFICER_SUB, ['nwfl-officers']);
    const agent = await sign({ iss: AGENT, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read' });
    const checker = await sign({ iss: VERIFIER, aud: 'nwfl-verifier', sub: 'svc-nwfl-verifier', scope: 'membership.verify' });
    expect((await api.client(EventService).listVenues({}, auth(officer))).venues).toEqual([]);
    await expect(api.client(MembershipVerifierService).listPendingVerifications({}, auth(checker, CHECKER))).resolves.toMatchObject({ pending: [] });
    for (const name of [TUNNEL, STRANGER, CHECKER, `${WEB}, ${TUNNEL}`]) {
      await expect(api.client(EventService).listVenues({}, auth(officer, name)), name).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(api.client(NewsletterService).listEditions({}, auth(agent, name)), name).rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    for (const name of [TUNNEL, STRANGER, WEB]) {
      await expect(api.client(MembershipVerifierService).listPendingVerifications({}, auth(checker, name)), name).rejects.toMatchObject({ code: Code.PermissionDenied });
    }
    await expect(api.client(EventService).listVenues({}, { headers: { authorization: `Bearer ${officer}` } })).rejects.toMatchObject({ code: Code.PermissionDenied });
  });
});
