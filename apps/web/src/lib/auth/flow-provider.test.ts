// LOGPATH-MASK: real openid-client errors, from a local stand-in provider, through the real flow. What a
// provider sends (a description, an error_uri, its own code or claim fields, an issuer URL) never reaches a
// line: only the error class, the library's code and the provider's error code by the vocabulary, with the
// description's length. Made-up people only.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthConfig } from '../../../server/auth-config.mjs';
import { SESSION_COOKIE, newSession, sessionSetCookie } from '../../../server/session.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import { ConsumedStates, beginSignIn, completeSignIn, signOut, type Deps } from './flow';
import { SignOutAnswers } from './sign-out-answers';
import * as realOidc from './oidc';

const NAME = 'Robin Fakename';
const DESCRIPTION = `${NAME} (robin@example.com) may not sign in`;
let mode = '';
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', base);
    const json = (o: unknown, status = 400, h: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...h });
      res.end(JSON.stringify(o));
    };
    if (u.pathname === '/app/.well-known/openid-configuration') {
      if (mode === 'disc-500') return json({ error: 'server_error', error_description: `${NAME} broke it`, code: 'RobinFakename' }, 500);
      return json(
        {
          issuer: mode === 'disc-iss' ? `https://robin.fakename.example/${NAME}` : `${base}/app/`,
          authorization_endpoint: `${base}/auth`,
          token_endpoint: `${base}/token`,
          jwks_uri: `${base}/jwks`,
          end_session_endpoint: `${base}/end`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
        },
        200,
      );
    }
    if (u.pathname === '/token') {
      if (mode === 'tok-400')
        return json({ error: 'invalid_grant', error_description: DESCRIPTION, error_uri: `https://idp.example/u/${NAME}`, code: 'RobinFakename', claim: 'robinfakename', cause: { code: 'RobinFakename', claim: 'robin' } });
      if (mode === 'tok-400-odd') return json({ error: 'Robin_Fakename', error_description: NAME });
      if (mode === 'tok-400-obj') return json({ error: { code: 'RobinFakename', message: NAME }, error_description: NAME });
      if (mode === 'tok-500-html') {
        res.writeHead(500, { 'content-type': 'text/html' });
        res.end(`<h1>${NAME}</h1>`);
        return;
      }
      if (mode === 'tok-401') return json({}, 401, { 'www-authenticate': `Bearer error="invalid_token", error_description="${NAME}", realm="robin"` });
      if (mode === 'tok-200-junk') return json({ access_token: 'a', token_type: 'bearer', id_token: `eyJ${Buffer.from(NAME).toString('base64url')}.x.y` }, 200);
      return json({ error: 'server_error' });
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const deps = (): Deps & { raw: string[] } => {
  const raw: string[] = [];
  const cfg: AuthConfig = {
    issuer: new URL(`${base}/app/`),
    clientId: 'site',
    clientSecret: 'x',
    redirectUri: 'https://site.example.test/auth/callback',
    postLogoutRedirectUri: 'https://site.example.test/signed-out',
    scope: 'openid profile email',
    allowInsecure: true,
    groupPrefix: 'nwfl-',
    timeoutMs: 3000,
  };
  return { setup: { enabled: true, config: cfg }, key: randomBytes(32), now: () => Math.floor(Date.now() / 1000), oidc: realOidc, tokens: new TokenStore(), consumed: new ConsumedStates(), signedOut: new SignOutAnswers(), log: (l: string) => raw.push(l), raw };
};
const jar = (c: string[]) => c.map((x) => x.split(';')[0]).filter((x) => !x!.endsWith('=')).join('; ');
const LEAK = /Robin|Fakename|robin|example\.com|idp\.example|https?:/;
/** A line without its stamp, which it must carry. */
const bare = (line: string | undefined) => {
  const { time, service, ...rest } = JSON.parse(String(line)) as Record<string, unknown>;
  expect([typeof time, service]).toEqual(['string', 'nwfl-web']);
  return rest;
};

/** A session's cookie, its tokens held. */
const signedIn = (d: Deps, idToken?: string) => {
  const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, d.now());
  d.tokens.put(session.sid, { access_token: 'a', ...(idToken === undefined ? {} : { id_token: idToken }) }, session.exp);
  return sessionSetCookie(session, d.key!, d.now()).split(';')[0]!;
};

/** The callback's line for a token answer in `m`, after a real sign-in start. */
async function callbackLine(m: string): Promise<{ line: Record<string, unknown>; raw: string[] }> {
  realOidc.forgetDiscovery();
  mode = 'ok';
  const d = deps();
  const begun = await beginSignIn(d, { cookieHeader: undefined, back: '/' });
  if (begun.kind !== 'redirect') throw new Error(begun.kind);
  const state = new URL(begun.location).searchParams.get('state');
  mode = m;
  await completeSignIn(d, { url: new URL(`https://site.example.test/auth/callback?code=c&state=${state}`), cookieHeader: jar(begun.cookies) });
  return { line: bare(d.raw.at(-1)), raw: d.raw };
}

describe('real provider errors through the real flow', () => {
  it('a ResponseBodyError: its error code and description length, never the body’s own code, claim or text', async () => {
    const { line, raw } = await callbackLine('tok-400');
    expect(line).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'ResponseBodyError', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_grant', error_description_len: DESCRIPTION.length });
    expect(raw.join('\n')).not.toMatch(LEAK);
  });

  it('a 401 challenge: its error code and description length from WWW-Authenticate', async () => {
    const { line, raw } = await callbackLine('tok-401');
    expect(line).toMatchObject({ err: 'WWWAuthenticateChallengeError', error: 'invalid_token', error_description_len: NAME.length });
    expect(raw.join('\n')).not.toMatch(LEAK);
  });

  for (const m of ['tok-400-odd', 'tok-400-obj', 'tok-500-html', 'tok-200-junk']) {
    it(`completeSignIn, ${m}: no text the provider sent`, async () => {
      const { line, raw } = await callbackLine(m);
      expect(line).toMatchObject({ msg: 'sign-in refused', reason: 'failed' });
      if (m === 'tok-400-odd') expect(line['error']).toBe('other');
      expect(raw.join('\n')).not.toMatch(LEAK);
    });
  }

  for (const m of ['disc-500', 'disc-iss']) {
    it(`beginSignIn and signOut, ${m}: no text or issuer URL the provider sent`, async () => {
      realOidc.forgetDiscovery();
      mode = m;
      const d = deps();
      await beginSignIn(d, { cookieHeader: undefined, back: '/' });
      await signOut(d, { cookieHeader: signedIn(d, 'id-7') });
      expect(d.raw).toHaveLength(2);
      expect(d.raw.join('\n')).not.toMatch(LEAK);
    });
  }

  it('the callback’s own error parameters: the code by the vocabulary, nothing else', async () => {
    realOidc.forgetDiscovery();
    mode = 'ok';
    const d = deps();
    const begun = await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    if (begun.kind !== 'redirect') throw new Error(begun.kind);
    const state = new URL(begun.location).searchParams.get('state');
    await completeSignIn(d, { url: new URL(`https://site.example.test/auth/callback?error=robin_fakename&error_description=Robin+Fakename&error_uri=https://idp.example/robin&state=${state}`), cookieHeader: jar(begun.cookies) });
    expect(bare(d.raw.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', error: 'other' });
    expect(d.raw.join('\n')).not.toMatch(LEAK);
  });
});

// The real flow and the real openid-client. The provider takes a return address only with an ID token, so none is ever
// sent without one.
describe('sign-out through the real flow: a return address only with an ID token', () => {
  const endOf = (location: string) => {
    const via = new URL(location);
    expect(`${via.origin}${via.pathname}`).toBe(`${base}/flows/-/cancel/`);
    const end = new URL(via.searchParams.get('next')!, via.origin);
    expect(`${end.origin}${end.pathname}`).toBe(`${base}/end`);
    return Object.fromEntries(end.searchParams);
  };
  it('with an ID token: the hint and the return address, as before', async () => {
    realOidc.forgetDiscovery();
    mode = 'ok';
    const d = deps();
    const out = await signOut(d, { cookieHeader: signedIn(d, 'id-7') });
    expect(endOf(out.location)).toEqual({ client_id: 'site', post_logout_redirect_uri: 'https://site.example.test/signed-out', id_token_hint: 'id-7' });
    expect(out.cookies[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=; `));
  });

  it.each([
    ['a cookie whose tokens are gone (the server restarted)', (d: Deps) => {
      const cookie = signedIn(d, 'id-7');
      d.tokens = new TokenStore(); // a restart: the same key, the memory empty
      return cookie;
    }],
    ['tokens held without an ID token', (d: Deps) => signedIn(d)],
    ['no session cookie at all', () => undefined],
  ])('with %s: no return address and no hint; with the provider down, our own page', async (_, cookie) => {
    for (const [now, location] of [['ok', `${base}/flows/-/cancel/?next=%2Fend`], ['disc-500', '/signed-out']] as const) {
      realOidc.forgetDiscovery();
      mode = now;
      const d = deps();
      const out = await signOut(d, { cookieHeader: cookie(d) });
      expect(out.location, now).toBe(location);
      expect(out.cookies[0]).toMatch(new RegExp(`^${SESSION_COOKIE}=; `));
    }
  });
});
