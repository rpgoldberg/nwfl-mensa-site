// The ID token's signature, checked by the real openid-client against a small provider made here, whose
// key set, signing key and faults each test chooses. Tokens are signed with node:crypto, so that wrong ones
// can be made too.
import { type KeyObject, constants, createHmac, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfig } from '../../../server/auth-config.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import { ConsumedStates, beginSignIn, completeSignIn, type Deps } from './flow';
import { SignOutAnswers } from './sign-out-answers';
import * as oidc from './oidc';

interface Pair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}
const ec = (namedCurve: string): Pair => generateKeyPairSync('ec', { namedCurve });
const PAIRS = {
  RSA: generateKeyPairSync('rsa', { modulusLength: 2048 }) as Pair,
  'P-256': ec('P-256'),
  'P-384': ec('P-384'),
  'P-521': ec('P-521'),
  Ed25519: generateKeyPairSync('ed25519') as Pair,
};
type KeyType = keyof typeof PAIRS;
const other384 = ec('P-384');
const ALL = ['RS256', 'RS384', 'PS256', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519', 'HS256', 'none'];

const jwk = (pair: Pair, kid: string, extra: Record<string, unknown> = {}) => ({ ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', ...extra });
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A token whose header says `alg`, signed by `pair` with that algorithm's hash (HS256: keyed with the public key's text). */
function signed(claims: Record<string, unknown>, pair: Pair, alg: string, kid?: string): string {
  const text = `${b64({ alg, ...(kid === undefined ? {} : { kid }) })}.${b64(claims)}`;
  const hash = `sha${/(256|384|512)/.exec(alg)?.[1] ?? '256'}`;
  const type = pair.privateKey.asymmetricKeyType;
  let signature: Buffer;
  if (alg === 'none') signature = Buffer.alloc(0);
  else if (alg === 'HS256') signature = createHmac(hash, pair.publicKey.export({ format: 'pem', type: 'spki' })).update(text).digest();
  else if (type === 'ed25519') signature = signBytes(null, Buffer.from(text), pair.privateKey);
  else if (type === 'ec') signature = signBytes(hash, Buffer.from(text), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' });
  else signature = signBytes(hash, Buffer.from(text), { key: pair.privateKey, ...(alg === 'PS256' ? { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } : {}) });
  return `${text}.${signature.toString('base64url')}`;
}

let server: http.Server;
let issuer: string;
let keys: unknown[] = [];
let algs: string[] = ALL;
let keySet: 'ok' | 'slow' | 'broken' | 'junk' | 'gone' | 'cut' | 'none' = 'ok';
let reads = 0;
let make: (claims: Record<string, unknown>) => string;
let nonce = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (path === '/.well-known/openid-configuration') {
      return json({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        token_endpoint: `${issuer}/token`,
        ...(keySet === 'none' ? {} : { jwks_uri: `${issuer}/jwks` }),
        id_token_signing_alg_values_supported: algs,
      });
    }
    if (path === '/jwks') {
      reads++;
      if (keySet === 'slow') return;
      if (keySet === 'cut') return req.socket.destroy();
      if (keySet === 'broken') return json({ error: 'down' }, 500);
      if (keySet === 'gone') return json({ error: 'gone' }, 404);
      if (keySet === 'junk') return json({ keys: 'none of your business' });
      return json({ keys });
    }
    if (path === '/token') {
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: 'nwfl-site', sub: 'user-1', name: 'Alex Sample', groups: ['nwfl-members'], iat: now, exp: now + 300, nonce };
      return json({ access_token: 'access-1', token_type: 'Bearer', expires_in: 300, id_token: make(claims) });
    }
    return json({}, 404);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  return new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  keys = [jwk(PAIRS['P-384'], 'k1', { alg: 'ES384' })];
  algs = ALL;
  keySet = 'ok';
  reads = 0;
  make = (claims) => signed(claims, PAIRS['P-384'], 'ES384', 'k1');
  oidc.forgetDiscovery();
});
afterEach(() => {
  vi.useRealTimers();
});

const config = (): AuthConfig => ({
  issuer: new URL(issuer),
  clientId: 'nwfl-site',
  clientSecret: 's3cret',
  redirectUri: 'https://localhost:8443/auth/callback',
  postLogoutRedirectUri: 'https://localhost:8443/signed-out',
  scope: 'openid profile',
  allowInsecure: true,
  groupPrefix: 'nwfl-',
  timeoutMs: 1000,
});

/** One whole sign-in through the client: true when it was taken, false when it was refused. */
async function signIn(): Promise<boolean> {
  const start = await oidc.startSignIn(config());
  nonce = start.nonce;
  const back = new URL(`https://localhost:8443/auth/callback?${new URLSearchParams({ code: 'c', state: start.state })}`);
  return oidc.finishSignIn(config(), back, start).then(
    (done) => done.claims['sub'] === 'user-1',
    () => false,
  );
}

describe('the ID token’s signature', () => {
  it('lets in a token signed by the provider’s key, and reads the key set once for many sign-ins', async () => {
    for (let i = 0; i < 4; i++) expect(await signIn()).toBe(true);
    expect(reads).toBe(1);
  });

  it('refuses a payload changed after signing', async () => {
    make = (claims) => {
      const [head, , signature] = signed(claims, PAIRS['P-384'], 'ES384', 'k1').split('.');
      return `${head}.${b64({ ...claims, groups: ['nwfl-officers'] })}.${signature}`;
    };
    expect(await signIn()).toBe(false);
  });

  it('refuses a token signed by another key under our key’s id, one with no signature, and one cut short', async () => {
    make = (claims) => signed(claims, other384, 'ES384', 'k1');
    expect(await signIn()).toBe(false);
    const good = (claims: Record<string, unknown>) => signed(claims, PAIRS['P-384'], 'ES384', 'k1');
    make = (claims) => good(claims).replace(/[^.]*$/, '');
    expect(await signIn()).toBe(false);
    make = (claims) => good(claims).slice(0, -8);
    expect(await signIn()).toBe(false);
  });

  const OWN: Partial<Record<KeyType, string>> = { RSA: 'RS256', 'P-256': 'ES256', 'P-384': 'ES384' };
  const cases = (Object.keys(PAIRS) as KeyType[]).flatMap((type) => ALL.map((alg) => ({ type, alg, taken: OWN[type] === alg })));
  it.each(cases)('$type key, header $alg, though the provider lists every algorithm: taken $taken', async ({ type, alg, taken }) => {
    keys = [jwk(PAIRS[type], 'k1')];
    make = (claims) => signed(claims, PAIRS[type], alg, 'k1');
    expect(await signIn()).toBe(taken);
  });
});

describe('the key set', () => {
  it('is read again once for a key id it does not hold, when the copy is over a minute old: the same sign-in works', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await signIn()).toBe(true);
    keys = [...keys, jwk(other384, 'k2', { alg: 'ES384' })];
    make = (claims) => signed(claims, other384, 'ES384', 'k2');
    vi.setSystemTime(Date.now() + 61_000);
    expect(await signIn()).toBe(true);
    expect(reads).toBe(2);
  });

  it('with a fresher copy, that one sign-in is refused and the next reads it again and works', async () => {
    expect(await signIn()).toBe(true);
    keys = [jwk(other384, 'k2', { alg: 'ES384' })];
    make = (claims) => signed(claims, other384, 'ES384', 'k2');
    expect(await signIn()).toBe(false);
    expect(await signIn()).toBe(true);
    expect(reads).toBe(2);
  });

  it('refuses a key id the provider does not list, reading the set once for each sign-in and no more', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await signIn()).toBe(true);
    make = (claims) => signed(claims, other384, 'ES384', 'stranger');
    vi.setSystemTime(Date.now() + 61_000);
    reads = 0;
    expect(await signIn()).toBe(false);
    expect(reads).toBe(1);
    expect(await signIn()).toBe(false);
    expect(reads).toBe(2);
  });

  it('follows a change of key type at the provider: one sign-in refused, the next taken', async () => {
    keys = [jwk(PAIRS.RSA, 'old', { alg: 'RS256' })];
    algs = ['RS256'];
    make = (claims) => signed(claims, PAIRS.RSA, 'RS256', 'old');
    expect(await signIn()).toBe(true);
    keys = [jwk(PAIRS['P-384'], 'new', { alg: 'ES384' })];
    algs = ['ES384'];
    make = (claims) => signed(claims, PAIRS['P-384'], 'ES384', 'new');
    expect(await signIn()).toBe(false);
    expect(await signIn()).toBe(true);
  });

  it.each(['slow', 'broken', 'junk', 'gone', 'cut', 'none'] as const)('%s: refused within the time limit, however good the token; taken once it is back', async (fault) => {
    keySet = fault;
    const started = performance.now();
    expect(await signIn()).toBe(false);
    expect(performance.now() - started).toBeLessThan(4000);
    keySet = 'ok';
    if (fault === 'none') oidc.forgetDiscovery();
    expect(await signIn()).toBe(true);
  });

  it('kept from before, does not outlast five minutes when the provider’s is gone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await signIn()).toBe(true);
    keySet = 'gone';
    vi.setSystemTime(Date.now() + 299_000);
    expect(await signIn()).toBe(true);
    vi.setSystemTime(Date.now() + 2_000);
    expect(await signIn()).toBe(false);
  });
});

describe('what the reader gets', () => {
  const deps = () => {
    const lines: string[] = [];
    const d: Deps = {
      setup: { enabled: true, config: config() },
      key: Buffer.alloc(32, 5),
      now: () => Math.floor(Date.now() / 1000),
      oidc,
      tokens: new TokenStore(),
      consumed: new ConsumedStates(), signedOut: new SignOutAnswers(),
      log: (line) => lines.push(line),
    };
    return { d, lines };
  };
  /** One round: sign-in, then the callback. `fresh` as /sign-in?fresh=1 starts it. */
  async function round(d: Deps, fresh = false) {
    const begun = await beginSignIn(d, { cookieHeader: undefined, back: '/news', fresh });
    if (begun.kind !== 'redirect') throw new Error(begun.kind);
    const to = new URL(begun.location);
    nonce = to.searchParams.get('nonce') ?? '';
    const cookieHeader = begun.cookies.map((c) => c.split(';')[0]).join('; ');
    return completeSignIn(d, { url: new URL(`https://localhost:8443/auth/callback?code=c&state=${to.searchParams.get('state')}`), cookieHeader });
  }

  it.each(['slow', 'broken', 'gone', 'junk'] as const)('key set %s: at most one fresh round, then the usual page; no session, and no detail in the log', async (fault) => {
    keySet = fault;
    const { d, lines } = deps();
    const first = await round(d);
    if (first.kind === 'redirect') expect(first.location).toBe('/sign-in?return=%2Fnews&fresh=1');
    const out = first.kind === 'redirect' ? await round(d, true) : first;
    expect(out).toMatchObject({ kind: 'refused', reason: 'failed' });
    for (const o of [first, out]) if ('cookies' in o) expect(o.cookies.join()).not.toMatch(/nwfl-session=v1/);
    expect(lines.join()).toContain('sign-in refused');
    for (const word of ['jwks', 'Alex', 'eyJ', '127.0.0.1']) expect(lines.join()).not.toContain(word);
  });

  it('a forged token: the usual page, no session, and nothing of the token or the key in the log', async () => {
    make = (claims) => signed({ ...claims, name: 'Robin Fakename' }, other384, 'ES384', 'k1');
    const { d, lines } = deps();
    expect(await round(d)).toMatchObject({ kind: 'refused', reason: 'failed' });
    for (const word of ['Robin', 'eyJ', 'k1']) expect(lines.join()).not.toContain(word);
  });
});
