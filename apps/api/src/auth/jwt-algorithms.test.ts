// The signature algorithm belongs to the key: an RSA key verifies RS256, a P-256 key ES256, a P-384 key
// ES384, and nothing else verifies anything, whatever a token's header says. The tokens here are signed
// with node:crypto, not jose, which would refuse to make most of them.
import { type KeyObject, constants, createHmac, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type JWK, createLocalJWKSet } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientKind } from './caller.js';
import { toClientConfigs } from './config.js';
import { accessTokenClaims } from '../../test/helpers/token-claims.js';
import { type ClientConfig, createJwtVerifier } from './jwt.js';

const ISS = 'https://login.example.org/application/o/nwfl-site/';
const SUB = '6f1c2a9e-3b4d-4e5f-8a7b-0c1d2e3f4a5b';

interface Pair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}
const ecPair = (namedCurve: string): Pair => generateKeyPairSync('ec', { namedCurve });
const PAIRS = {
  RSA: generateKeyPairSync('rsa', { modulusLength: 2048 }),
  'P-256': ecPair('P-256'),
  'P-384': ecPair('P-384'),
  'P-521': ecPair('P-521'),
  secp256k1: ecPair('secp256k1'),
  Ed25519: generateKeyPairSync('ed25519'),
};
type KeyType = keyof typeof PAIRS;
const KEY_TYPES = Object.keys(PAIRS) as KeyType[];
const OWN: Partial<Record<KeyType, string>> = { RSA: 'RS256', 'P-256': 'ES256', 'P-384': 'ES384' };
const HEADERS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'ES256K', 'EdDSA', 'Ed25519', 'HS256', 'HS384', 'HS512', 'none', 'es384', ''];

const jwkOf = (pair: Pair, extra: Partial<JWK> = {}): JWK => ({ ...(pair.publicKey.export({ format: 'jwk' }) as JWK), use: 'sig', ...extra });
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token whose header says `alg`, truly signed by `pair` with that algorithm's hash (HS*: keyed with the public key's text). */
function forge(pair: Pair, alg: string, kid?: string, claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const text = `${b64({ alg, ...(kid === undefined ? {} : { kid }) })}.${b64({ ...accessTokenClaims({ iss: ISS, sub: SUB }), iat: now, exp: now + 300, ...claims })}`;
  const hash = `sha${/(256|384|512)/.exec(alg)?.[1] ?? '256'}`;
  let signature: Buffer;
  if (alg === 'none') signature = Buffer.alloc(0);
  else if (alg.startsWith('HS')) signature = createHmac(hash, pair.publicKey.export({ format: 'pem', type: 'spki' })).update(text).digest();
  else if (pair.privateKey.asymmetricKeyType === 'ed25519') signature = signBytes(null, Buffer.from(text), pair.privateKey);
  else if (pair.privateKey.asymmetricKeyType === 'ec') signature = signBytes(hash, Buffer.from(text), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' });
  else {
    signature = signBytes(hash, Buffer.from(text), {
      key: pair.privateKey,
      ...(alg.startsWith('PS') ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST } : {}),
    });
  }
  return `${text}.${signature.toString('base64url')}`;
}

const siteWith = (jwks: ClientConfig['jwks']) => createJwtVerifier([{ kind: 'site', issuer: ISS, audience: 'nwfl-site', jwks }]);
const verifierFor = (...keys: JWK[]) => siteWith(createLocalJWKSet({ keys }));
const accepts = (verifier: ReturnType<typeof siteWith>, token: string): Promise<boolean> =>
  verifier.verify(token).then(
    (verified) => verified.subject === SUB,
    () => false,
  );

describe('every algorithm against every key type', () => {
  const cases = KEY_TYPES.flatMap((type) => HEADERS.map((alg) => ({ type, alg, taken: OWN[type] === alg })));

  it('takes exactly three of them', () => {
    expect(cases.filter((c) => c.taken).map((c) => `${c.type} ${c.alg}`)).toEqual(['RSA RS256', 'P-256 ES256', 'P-384 ES384']);
  });

  it.each(cases)('$type key, header $alg: taken $taken', async ({ type, alg, taken }) => {
    const token = forge(PAIRS[type], alg, 'k1');
    // The key set with no "alg" on the key (the curve alone decides), and, where the key has one, with its own.
    expect(await accepts(verifierFor(jwkOf(PAIRS[type], { kid: 'k1' })), token)).toBe(taken);
    const own = OWN[type];
    if (own !== undefined) expect(await accepts(verifierFor(jwkOf(PAIRS[type], { kid: 'k1', alg: own })), token)).toBe(taken);
  });
});

describe('a key set that says something else than the key', () => {
  it.each([
    ['a P-384 key marked ES256', 'P-384', { alg: 'ES256' }],
    ['a P-256 key marked ES384', 'P-256', { alg: 'ES384' }],
    ['a P-384 key marked RS256', 'P-384', { alg: 'RS256' }],
    ['a P-384 key marked ES512', 'P-384', { alg: 'ES512' }],
    ['a P-384 key that says its curve is P-256', 'P-384', { crv: 'P-256' }],
    ['a P-256 key that says its curve is P-384', 'P-256', { crv: 'P-384' }],
    ['a P-384 key for encryption', 'P-384', { use: 'enc' }],
    ['an RSA key marked PS256', 'RSA', { alg: 'PS256' }],
  ] as [string, KeyType, Partial<JWK>][])('refuses %s, under any header', async (_label, type, extra) => {
    const verifier = verifierFor(jwkOf(PAIRS[type], { kid: 'k1', ...extra }));
    for (const alg of HEADERS) expect(await accepts(verifier, forge(PAIRS[type], alg, 'k1')), alg).toBe(false);
  });
});

describe('several keys in the set', () => {
  const second = ecPair('P-384');

  it('picks the RSA, P-256 or P-384 key that the token names, and refuses a token naming another', async () => {
    const verifier = verifierFor(...(['RSA', 'P-256', 'P-384'] as const).map((type) => jwkOf(PAIRS[type], { kid: type })));
    for (const type of ['RSA', 'P-256', 'P-384'] as const) {
      for (const kid of ['RSA', 'P-256', 'P-384']) {
        expect(await accepts(verifier, forge(PAIRS[type], OWN[type] as string, kid)), `${type} named ${kid}`).toBe(type === kid);
      }
    }
  });

  it('tells two P-384 keys apart by their names, and refuses a token that names neither', async () => {
    const verifier = verifierFor(jwkOf(PAIRS['P-384'], { kid: 'a', alg: 'ES384' }), jwkOf(second, { kid: 'b', alg: 'ES384' }));
    expect(await accepts(verifier, forge(PAIRS['P-384'], 'ES384', 'a'))).toBe(true);
    expect(await accepts(verifier, forge(second, 'ES384', 'b'))).toBe(true);
    expect(await accepts(verifier, forge(second, 'ES384', 'a'))).toBe(false);
    expect(await accepts(verifier, forge(second, 'ES384', 'c'))).toBe(false);
    expect(await accepts(verifier, forge(second, 'ES384'))).toBe(false);
  });

  it('refuses a P-384 token changed after it was signed', async () => {
    const verifier = verifierFor(jwkOf(PAIRS['P-384'], { kid: 'a' }));
    const [head, , signature] = forge(PAIRS['P-384'], 'ES384', 'a').split('.');
    const body = forge(PAIRS['P-384'], 'ES384', 'a', { groups: ['nwfl-officers'] }).split('.')[1];
    expect(await accepts(verifier, `${head}.${body}.${signature}`)).toBe(false);
  });
});

it.each([
  ['agent', 'newsletter.read'],
  ['verifier', 'membership.verify'],
  ['linkcheck', 'links.check'],
] as [ClientKind, string][])('takes ES384 for the %s client too', async (kind, scope) => {
  const jwks = createLocalJWKSet({ keys: [jwkOf(PAIRS['P-384'], { kid: 'k1', alg: 'ES384' })] });
  const verifier = createJwtVerifier([{ kind, issuer: ISS, audience: `nwfl-${kind}`, scope, subject: `svc-${kind}`, jwks }]);
  const claims = { aud: `nwfl-${kind}`, sub: `svc-${kind}`, scope };
  expect((await verifier.verify(forge(PAIRS['P-384'], 'ES384', 'k1', claims))).client).toBe(kind);
  await expect(verifier.verify(forge(PAIRS['P-256'], 'ES256', 'k1', claims))).rejects.toThrow();
});

describe('the provider changes its key while the service runs (the key set is read over HTTP)', () => {
  let server: http.Server;
  let served: JWK[] = [];
  let reads = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      reads += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: served }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  // Only the clock is moved; the requests are real.
  beforeEach(() => {
    reads = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const pass = (seconds: number): void => void vi.setSystemTime(Date.now() + seconds * 1000);
  /** The key set as the service itself makes it (config.ts), at this server's address. */
  const keySetVerifier = () => {
    const spec = { kind: 'site', issuer: ISS, audience: 'nwfl-site', jwksUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks/` } as const;
    return createJwtVerifier(toClientConfigs([spec]));
  };

  it('is asked for its keys once in half a minute, however many key ids it does not know, and then again for a new key', async () => {
    served = [jwkOf(PAIRS['P-384'], { kid: 'k1', alg: 'ES384' })];
    const verifier = keySetVerifier();
    const strangers = Array.from({ length: 100 }, (_, i) => forge(PAIRS['P-256'], 'ES256', `unknown-${i}`));
    expect((await Promise.all(strangers.slice(0, 50).map((t) => accepts(verifier, t)))).some(Boolean)).toBe(false);
    for (const t of strangers.slice(50)) expect(await accepts(verifier, t)).toBe(false);
    expect(reads).toBe(1);
    served = [...served, jwkOf(PAIRS['P-256'], { kid: 'k2', alg: 'ES256' })];
    pass(29);
    expect(await accepts(verifier, forge(PAIRS['P-256'], 'ES256', 'k2'))).toBe(false);
    expect(reads).toBe(1);
    pass(2);
    expect(await accepts(verifier, forge(PAIRS['P-256'], 'ES256', 'k2'))).toBe(true);
    expect(reads).toBe(2);
  });

  it('takes the new P-384 key within half a minute, with no restart, and the old one only while the provider lists it', async () => {
    const rsa = jwkOf(PAIRS.RSA, { kid: 'old', alg: 'RS256' });
    const ec = jwkOf(PAIRS['P-384'], { kid: 'new', alg: 'ES384' });
    const oldToken = () => forge(PAIRS.RSA, 'RS256', 'old');
    const newToken = () => forge(PAIRS['P-384'], 'ES384', 'new');
    served = [rsa];
    const verifier = keySetVerifier();
    expect(await accepts(verifier, oldToken())).toBe(true);
    expect(await accepts(verifier, newToken())).toBe(false);
    expect(reads).toBe(1);

    served = [rsa, ec];
    pass(31);
    expect(await accepts(verifier, newToken())).toBe(true);
    expect(await accepts(verifier, oldToken())).toBe(true);
    expect(reads).toBe(2);

    // The old key is gone from the provider: refused once the ten-minute copy is read again.
    served = [ec];
    pass(601);
    expect(await accepts(verifier, oldToken())).toBe(false);
    expect(await accepts(verifier, newToken())).toBe(true);
  });
});
