// A3: bearer tokens verified against each client's JWKS with jose. Three
// clients, each with its own issuer, audience and (for the two machine
// clients) scope and subject. Tested against LOCAL key sets, plus one served
// over HTTP to exercise the remote path.
import { type AddressInfo } from 'node:net';
import http from 'node:http';
import { type JWK, type JWTVerifyGetKey, SignJWT, UnsecuredJWT, createLocalJWKSet, createRemoteJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accessTokenClaims, idTokenClaims } from '../../test/helpers/token-claims.js';
import { type ClientConfig, MAX_LIFETIME_SECONDS, createJwtVerifier } from './jwt.js';

const SITE_ISS = 'https://login.example.org/application/o/nwfl-site/';
const AGENT_ISS = 'https://login.example.org/application/o/nwfl-agent/';
const VERIFIER_ISS = 'https://login.example.org/application/o/nwfl-verifier/';
const LINKCHECK_ISS = 'https://login.example.org/application/o/nwfl-linkcheck/';
// A site token names its user as Authentik's user_uuid sub mode does, str(user.uuid):
// lowercase and hyphenated (NA1). Made-up values.
const MEMBER_SUB = '6f1c2a9e-3b4d-4e5f-8a7b-0c1d2e3f4a5b';
const OTHER_SUB = '0b9e8d7c-6a5f-4e3d-9c2b-1a0f9e8d7c6b';

type Keys = Awaited<ReturnType<typeof generateKeyPair>>;
let rsa: Keys;
let ec: Keys;
let stranger: Keys;
let jwks: { keys: JWK[] };

async function sign(claims: Record<string, unknown>, options: { keys?: Keys; alg?: string; kid?: string; expiresIn?: string | number } = {}): Promise<string> {
  const keys = options.keys ?? rsa;
  const alg = options.alg ?? 'RS256';
  let jwt = new SignJWT(claims).setProtectedHeader({ alg, kid: options.kid ?? (keys === ec ? 'ec-1' : 'rsa-1') }).setIssuedAt();
  if (options.expiresIn !== undefined) jwt = jwt.setExpirationTime(options.expiresIn);
  else jwt = jwt.setExpirationTime('5m');
  return jwt.sign(keys.privateKey);
}

function clients(keySet: JWTVerifyGetKey = createLocalJWKSet(jwks)): ClientConfig[] {
  return [
    { kind: 'site', issuer: SITE_ISS, audience: 'nwfl-site', jwks: keySet },
    { kind: 'agent', issuer: AGENT_ISS, audience: 'nwfl-agent', jwks: keySet, scope: 'newsletter.read', subject: 'svc-nwfl-newsletter' },
    { kind: 'verifier', issuer: VERIFIER_ISS, audience: 'nwfl-verifier', jwks: keySet, scope: 'membership.verify', subject: 'svc-nwfl-verifier' },
    { kind: 'linkcheck', issuer: LINKCHECK_ISS, audience: 'nwfl-linkcheck', jwks: keySet, scope: 'links.check', subject: 'svc-nwfl-linkcheck' },
  ];
}

const PERSON = { iss: SITE_ISS, sub: MEMBER_SUB, groups: ['nwfl-members', 'nwfl-office-treasurer'] };
const site = (extra: Record<string, unknown> = {}): Record<string, unknown> => accessTokenClaims({ ...PERSON, ...extra });

beforeAll(async () => {
  rsa = await generateKeyPair('RS256');
  ec = await generateKeyPair('ES256');
  stranger = await generateKeyPair('RS256');
  jwks = {
    keys: [
      { ...(await exportJWK(rsa.publicKey)), kid: 'rsa-1', alg: 'RS256', use: 'sig' },
      { ...(await exportJWK(ec.publicKey)), kid: 'ec-1', alg: 'ES256', use: 'sig' },
    ],
  };
});

describe('createJwtVerifier', () => {
  it('verifies a site token and reports its client, subject, groups and scopes', async () => {
    const verifier = createJwtVerifier(clients());
    const token = await sign(site({ scope: 'openid profile' }));
    expect(await verifier.verify(token)).toEqual({ client: 'site', subject: MEMBER_SUB, groups: ['nwfl-members', 'nwfl-office-treasurer'], scopes: ['openid', 'profile'] });
  });

  it('reads the name and email a site token carries, for the sign-up; a machine token gives none', async () => {
    const verifier = createJwtVerifier(clients());
    expect(await verifier.verify(await sign(site({ name: 'Pat Example', email: 'pat@example.org' })))).toMatchObject({ name: 'Pat Example', email: 'pat@example.org' });
    const odd = await verifier.verify(await sign(site({ name: 42, email: ['pat@example.org'] })));
    expect(odd.name).toBeUndefined();
    expect(odd.email).toBeUndefined();
    const agent = await verifier.verify(await sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read', name: 'Bot', email: 'bot@example.org' }));
    expect(agent.name).toBeUndefined();
    expect(agent.email).toBeUndefined();
  });

  it('accepts ES256 as well as RS256', async () => {
    const verifier = createJwtVerifier(clients());
    expect((await verifier.verify(await sign(site(), { keys: ec, alg: 'ES256' }))).client).toBe('site');
  });

  it('verifies the agent and the verifier by their own audience, scope and subject, with no groups', async () => {
    const verifier = createJwtVerifier(clients());
    const agent = await sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read', groups: ['nwfl-admin'] });
    expect(await verifier.verify(agent)).toEqual({ client: 'agent', subject: 'svc-nwfl-newsletter', groups: [], scopes: ['newsletter.read'] });
    const checker = await sign({ iss: VERIFIER_ISS, aud: 'nwfl-verifier', sub: 'svc-nwfl-verifier', scope: 'openid membership.verify' });
    expect((await verifier.verify(checker)).client).toBe('verifier');
  });

  it('verifies the link checker by its own audience, scope and subject, with no groups (L-ITEM)', async () => {
    const verifier = createJwtVerifier(clients());
    const linkcheck = await sign({ iss: LINKCHECK_ISS, aud: 'nwfl-linkcheck', sub: 'svc-nwfl-linkcheck', scope: 'openid links.check', groups: ['nwfl-officers'] });
    expect(await verifier.verify(linkcheck)).toEqual({ client: 'linkcheck', subject: 'svc-nwfl-linkcheck', groups: [], scopes: ['openid', 'links.check'] });
  });

  it.each([
    ['an expired token', () => sign(site(), { expiresIn: Math.floor(Date.now() / 1000) - 120 })],
    ['a token not valid yet', () => new SignJWT(site()).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).setNotBefore('10m').setExpirationTime('20m').sign(rsa.privateKey)],
    ['a token without an expiry', () => new SignJWT(site()).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).sign(rsa.privateKey)],
    ['a token from an unknown issuer', () => sign(site({ iss: 'https://evil.example.org/' }))],
    ['a site token for another audience', () => sign(site({ aud: 'fc-coordinator' }))],
    ['a token for two of our audiences at once', () => sign(site({ aud: ['nwfl-site', 'nwfl-agent'] }))],
    ['a token signed by a key not in the set', () => sign(site(), { keys: stranger })],
    ['a token whose kid names our key but was signed by another', () => sign(site(), { keys: stranger, kid: 'rsa-1' })],
    ['an unsigned token (alg none)', () => Promise.resolve(new UnsecuredJWT(site()).setExpirationTime('5m').encode())],
    ['a token without a subject', () => sign(site({ sub: undefined }))],
    ['a site token whose groups are not a list of strings', () => sign(site({ groups: 'nwfl-officers' }))],
    ['an agent token without the read scope', () => sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'openid' })],
    ['an agent token for another subject', () => sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'someone-else', scope: 'newsletter.read' })],
    ['a verifier token presented with the agent audience', () => sign({ iss: VERIFIER_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-verifier', scope: 'membership.verify' })],
    ['a token that is not a JWT', () => Promise.resolve('not.a.jwt')],
    ['a link checker token without its scope', () => sign({ iss: LINKCHECK_ISS, aud: 'nwfl-linkcheck', sub: 'svc-nwfl-linkcheck', scope: 'openid' })],
    ['a link checker token for another subject', () => sign({ iss: LINKCHECK_ISS, aud: 'nwfl-linkcheck', sub: 'svc-nwfl-verifier', scope: 'links.check' })],
    ['a link checker token presented with the verifier audience', () => sign({ iss: LINKCHECK_ISS, aud: 'nwfl-verifier', sub: 'svc-nwfl-linkcheck', scope: 'links.check' })],
    ['a verifier token presented with the link checker audience', () => sign({ iss: VERIFIER_ISS, aud: 'nwfl-linkcheck', sub: 'svc-nwfl-verifier', scope: 'membership.verify' })],
    ['a link checker token naming the site audience too', () => sign({ iss: LINKCHECK_ISS, aud: ['nwfl-linkcheck', 'nwfl-site'], sub: 'svc-nwfl-linkcheck', scope: 'links.check' })],
  ])('refuses %s', async (_label, make) => {
    await expect(createJwtVerifier(clients()).verify(await make())).rejects.toThrow();
  });

  describe('the site subject pin (NA1, MT-02): a site token names its user by a lowercase UUID', () => {
    it('accepts a UUID subject and reports it unchanged', async () => {
      const verifier = createJwtVerifier(clients());
      expect((await verifier.verify(await sign(site({ sub: OTHER_SUB })))).subject).toBe(OTHER_SUB);
      expect((await verifier.verify(await sign(site(), { keys: ec, alg: 'ES256' }))).subject).toBe(MEMBER_SUB);
    });

    it.each([
      ['a subject that is not a UUID', 'user-123'],
      ['the uppercase form of a UUID, which Authentik never emits', MEMBER_SUB.toUpperCase()],
      ['a mixed-case UUID', `${MEMBER_SUB.slice(0, 9).toUpperCase()}${MEMBER_SUB.slice(9)}`],
      ['an empty subject', ''],
      ['a UUID with surrounding spaces', ` ${MEMBER_SUB} `],
      ['a UUID with a trailing newline', `${MEMBER_SUB}\n`],
      ['a UUID without its hyphens', MEMBER_SUB.replaceAll('-', '')],
      ['a braced UUID', `{${MEMBER_SUB}}`],
      ['a URN UUID', `urn:uuid:${MEMBER_SUB}`],
      ['a UUID with one character too many', `${MEMBER_SUB}0`],
      ['a UUID with a non-hex character', `${MEMBER_SUB.slice(0, -1)}g`],
      ["the newsletter agent's service account", 'svc-nwfl-newsletter'],
      ['a list holding one UUID', [MEMBER_SUB]],
      ['a number', 42],
      ['null', null],
      ['an object', { id: MEMBER_SUB }],
    ])('refuses a site token whose subject is %s', async (_label, sub) => {
      await expect(createJwtVerifier(clients()).verify(await sign(site({ sub })))).rejects.toThrow(/subject is not a UUID/);
    });

    it('refuses a site token with no subject at all', async () => {
      await expect(createJwtVerifier(clients()).verify(await sign(site({ sub: undefined })))).rejects.toThrow(/"sub"/);
    });

    it('leaves the agent and the verifier as they were: service-account subjects, each held to its own', async () => {
      const verifier = createJwtVerifier(clients());
      const agent = await sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read' });
      expect((await verifier.verify(agent)).subject).toBe('svc-nwfl-newsletter');
      const checker = await sign({ iss: VERIFIER_ISS, aud: 'nwfl-verifier', sub: 'svc-nwfl-verifier', scope: 'membership.verify' });
      expect((await verifier.verify(checker)).subject).toBe('svc-nwfl-verifier');
      // A UUID is no pass for a machine token: its own subject pin still decides.
      await expect(verifier.verify(await sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: MEMBER_SUB, scope: 'newsletter.read' }))).rejects.toThrow(/unexpected subject/);
      await expect(verifier.verify(await sign({ iss: VERIFIER_ISS, aud: 'nwfl-verifier', sub: MEMBER_SUB, scope: 'membership.verify' }))).rejects.toThrow(/unexpected subject/);
      // The UUID rule is the site's alone, not a rule for every client without a subject pin.
      const unpinned = createJwtVerifier([{ kind: 'agent', issuer: AGENT_ISS, audience: 'nwfl-agent', jwks: createLocalJWKSet(jwks), scope: 'newsletter.read' }]);
      expect((await unpinned.verify(await sign({ iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-any', scope: 'newsletter.read' }))).subject).toBe('svc-any');
    });
  });

  describe('token lifetime (STACK-FIX): an issue time is required, and exp - iat is at most 1 h for a site or link checker token, 15 minutes for the verifier, 24 h for the agent', () => {
    const now = (): number => Math.floor(Date.now() / 1000);
    const at = (claims: Record<string, unknown>, iat: number | undefined, exp: number): Promise<string> => {
      let jwt = new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).setExpirationTime(exp);
      if (iat !== undefined) jwt = jwt.setIssuedAt(iat);
      return jwt.sign(rsa.privateKey);
    };
    const agent = { iss: AGENT_ISS, aud: 'nwfl-agent', sub: 'svc-nwfl-newsletter', scope: 'newsletter.read' };
    const verifierClaims = { iss: VERIFIER_ISS, aud: 'nwfl-verifier', sub: 'svc-nwfl-verifier', scope: 'membership.verify' };

    it('refuses a token without an issue time, and one with an issue time but no expiry', async () => {
      await expect(createJwtVerifier(clients()).verify(await at(site(), undefined, now() + 300))).rejects.toThrow(/"iat"/);
      const noExpiry = await new SignJWT(site()).setProtectedHeader({ alg: 'RS256', kid: 'rsa-1' }).setIssuedAt().sign(rsa.privateKey);
      await expect(createJwtVerifier(clients()).verify(noExpiry)).rejects.toThrow(/"exp"/);
    });

    it('accepts a site token living exactly 1 h, and refuses one living longer', async () => {
      const verifier = createJwtVerifier(clients());
      const t = now();
      expect((await verifier.verify(await at(site(), t, t + 3600))).client).toBe('site');
      await expect(verifier.verify(await at(site(), t, t + 3601))).rejects.toThrow(/lifetime/);
      await expect(verifier.verify(await at(site(), t, t + 10 * 365 * 86400))).rejects.toThrow(/lifetime/);
    });

    it('refuses a site token issued over 1 h ago even with a near expiry', async () => {
      const t = now();
      await expect(createJwtVerifier(clients()).verify(await at(site(), t - 7200, t + 300))).rejects.toThrow();
    });

    it('refuses a token issued in the future', async () => {
      const t = now();
      await expect(createJwtVerifier(clients()).verify(await at(site(), t + 600, t + 900))).rejects.toThrow(/"iat"/);
    });

    it('accepts an agent token living 24 h, a verifier token living 15 minutes and a link checker token living 1 h, and refuses one living longer', async () => {
      const verifier = createJwtVerifier(clients());
      const t = now();
      expect((await verifier.verify(await at(agent, t, t + 86400))).client).toBe('agent');
      await expect(verifier.verify(await at(agent, t, t + 86401))).rejects.toThrow(/lifetime/);
      expect((await verifier.verify(await at(verifierClaims, t, t + 900))).client).toBe('verifier');
      await expect(verifier.verify(await at(verifierClaims, t, t + 901))).rejects.toThrow(/lifetime/);
      // Its age too, with the clock difference every kind is allowed.
      expect((await verifier.verify(await at(verifierClaims, t - 910, t - 10))).client).toBe('verifier');
      await expect(verifier.verify(await at(verifierClaims, t - 960, t - 60))).rejects.toThrow();
      const linkcheck = { iss: LINKCHECK_ISS, aud: 'nwfl-linkcheck', sub: 'svc-nwfl-linkcheck', scope: 'links.check' };
      // Fix round 1 (F5): the link checker's tokens are issued for 1 h (FC-REQUEST), so no longer one is taken.
      expect(MAX_LIFETIME_SECONDS.linkcheck).toBe(3600);
      expect((await verifier.verify(await at(linkcheck, t, t + 3600))).client).toBe('linkcheck');
      await expect(verifier.verify(await at(linkcheck, t, t + 3601))).rejects.toThrow(/lifetime/);
      await expect(verifier.verify(await at(linkcheck, t, t + 86400))).rejects.toThrow(/lifetime/);
      // And its age: one issued over an hour ago is refused though its expiry is still ahead.
      await expect(verifier.verify(await at(linkcheck, t - 3700, t - 3700 + 3600 + 200))).rejects.toThrow();
    });
  });

  // Each kind takes access tokens alone, by a mark of their own: azp and the openid scope for a person, the client's
  // scope for a machine client. nonce and sid are in both of a sign-in's tokens and decide nothing.
  describe('access tokens alone', () => {
    const verify = async (claims: Record<string, unknown>) => createJwtVerifier(clients()).verify(await sign(claims));

    it('takes a sign-in\'s access token, which carries nonce and sid, and not its ID token', async () => {
      const access = site();
      expect(access).toMatchObject({ nonce: expect.any(String) as string, sid: expect.any(String) as string, azp: 'nwfl-site', scope: 'openid profile email' });
      await expect(verify(access)).resolves.toMatchObject({ client: 'site', subject: MEMBER_SUB });
      await expect(verify(idTokenClaims(PERSON))).rejects.toThrow(/missing scope/);
      await expect(verify(idTokenClaims({ ...PERSON, azp: 'nwfl-site' }))).rejects.toThrow(/missing scope/);
    });

    it.each([
      ['none', undefined],
      ['empty', ''],
      ['without openid', 'profile email'],
      ['with openid inside a word', 'openidx my-openid open id'],
      ['in capitals', 'OPENID'],
      ['a list', ['openid']],
      ['an object', { openid: true }],
    ])('refuses a site token whose scope is %s', async (_label, scope) => {
      await expect(verify(site({ scope }))).rejects.toThrow(/missing scope/);
    });

    it.each(['openid', 'profile openid', ' openid  email '])('takes a site token whose scope is %j', async (scope) => {
      await expect(verify(site({ scope }))).resolves.toMatchObject({ client: 'site' });
    });

    it.each([
      ['none', undefined],
      ['another client', 'nwfl-agent'],
      ['ours in capitals', 'NWFL-SITE'],
      ['a list holding ours', ['nwfl-site']],
    ])('refuses a site token whose azp is %s', async (_label, azp) => {
      await expect(verify(site({ azp }))).rejects.toThrow(/issued to another client/);
    });

    it('refuses to be set up with a machine client that has no scope of its own', () => {
      for (const kind of ['agent', 'verifier', 'linkcheck'] as const) {
        const set = clients().map((client) => (client.kind === kind ? { kind, issuer: client.issuer, audience: client.audience, jwks: client.jwks } : client));
        expect(() => createJwtVerifier(set)).toThrow(`the ${kind} client needs a scope`);
      }
    });
  });

  // CF-ISO-0, the chapter claim contract: a site token belongs to this deployment's chapter only by
  // (issuer, audience). Another chapter's provider on the same Authentik, signing with the same key and
  // even naming groups under our prefix, is never this chapter.
  describe('one chapter per site token, by issuer and audience', () => {
    const OTHER_ISS = 'https://login.example.org/application/o/mensa-other-site/';
    const ours = ['mensa-nwfl-members', 'mensa-nwfl-officers'];
    it.each([
      ['another chapter\'s issuer and audience', { iss: OTHER_ISS, aud: 'mensa-other-site' }],
      ['another chapter\'s issuer with our audience', { iss: OTHER_ISS, aud: 'nwfl-site' }],
      ['our issuer with another chapter\'s audience', { iss: SITE_ISS, aud: 'mensa-other-site' }],
      ['our issuer and audience alongside another chapter\'s audience', { iss: SITE_ISS, aud: ['nwfl-site', 'mensa-other-site'] }],
    ])('refuses %s, signed by the same key', async (_label, claims) => {
      await expect(createJwtVerifier(clients()).verify(await sign(site({ ...claims, groups: ours })))).rejects.toThrow();
    });

    it('accepts our issuer with our audience alone, as a string or a list of one', async () => {
      await expect(createJwtVerifier(clients()).verify(await sign(site({ groups: ours })))).resolves.toMatchObject({ client: 'site', groups: ours });
      await expect(createJwtVerifier(clients()).verify(await sign(site({ aud: ['nwfl-site'] })))).resolves.toMatchObject({ client: 'site' });
    });
  });

  it('refuses every token when no client is configured', async () => {
    await expect(createJwtVerifier([]).verify(await sign(site()))).rejects.toThrow();
  });

  describe('a JWKS served over HTTP (the production path)', () => {
    let server: http.Server;
    let fetches = 0;

    beforeAll(async () => {
      server = http.createServer((_req, res) => {
        fetches += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jwks));
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('fetches the key set once and verifies against it', async () => {
      const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks/`);
      const verifier = createJwtVerifier(clients(createRemoteJWKSet(url)));
      expect((await verifier.verify(await sign(site()))).subject).toBe(MEMBER_SUB);
      expect((await verifier.verify(await sign(site({ sub: OTHER_SUB })))).subject).toBe(OTHER_SUB);
      expect(fetches).toBe(1);
    });
  });
});
