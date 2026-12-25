// LG-N3: what sign-in logs. A provider's or a library's error is logged by its name and codes, never its
// text (LOGPATH-MASK; before it, the text went through the site redactor), every line is stamped
// (time, service, trace id), and "signed in" says two booleans and nothing about who.
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthConfig } from '../../../server/auth-config.mjs';
import { newSession, sessionSetCookie } from '../../../server/session.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import { newTrace, runWithTrace } from '../../../server/trace.mjs';
import { ConsumedStates, beginSignIn, completeSignIn, signOut, type Deps } from './flow';
import { SignOutAnswers } from './sign-out-answers';

const key = randomBytes(32);
const NOW = 1_800_000_000;
/** A session's cookie, its ID token held: only then is the provider asked. */
const signedIn = (d: Deps) => {
  const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
  d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-7' }, session.exp);
  return sessionSetCookie(session, key, NOW).split(';')[0]!;
};
const cfg: AuthConfig = {
  issuer: new URL('https://login.example.test/application/o/site/'),
  clientId: 'site',
  clientSecret: 'x',
  redirectUri: 'https://site.example.test/auth/callback',
  postLogoutRedirectUri: 'https://site.example.test/signed-out',
  scope: 'openid profile',
  allowInsecure: false,
  groupPrefix: 'nwfl-',
  timeoutMs: 8000,
};
// Made-up: an address and a bearer token, the shapes an HTTP client's error can echo.
const EMAIL = 'pat.example@example.org';
const TOKEN = 'Bearer abcDEF123.ghi-jkl_mno';
const LEAKY = () => new Error(`request for ${EMAIL} failed with ${TOKEN}`);

function deps(over: Partial<Deps> = {}): Deps & { lines: Record<string, unknown>[]; raw: string[] } {
  const raw: string[] = [];
  return {
    setup: { enabled: true, config: cfg },
    key,
    now: () => NOW,
    oidc: {
      startSignIn: vi.fn(async () => ({ location: new URL('https://login.example.test/auth'), state: 'state-1', nonce: 'nonce-1', verifier: 'verifier-1' })),
      finishSignIn: vi.fn(async () => ({
        claims: { sub: 'user-1', name: 'Alex Sample', email: EMAIL, groups: ['nwfl-members', 'nwfl-officers'] },
        tokens: { access_token: 'access-1', id_token: 'id-1' },
      })),
      endSessionUrl: vi.fn(async () => new URL('https://login.example.test/end')),
    },
    tokens: new TokenStore(),
    consumed: new ConsumedStates(),
    signedOut: new SignOutAnswers(),
    log: (line: string) => raw.push(line),
    raw,
    get lines() {
      return raw.map((l) => JSON.parse(l) as Record<string, unknown>);
    },
    ...over,
  };
}

const jar = (setCookies: string[]) => setCookies.map((c) => c.split(';')[0]).filter((c) => !c!.endsWith('=')).join('; ');
const callback = async (d: Deps) => {
  const begun = await beginSignIn(d, { cookieHeader: undefined, back: '/about' });
  if (begun.kind !== 'redirect') throw new Error(begun.kind);
  return completeSignIn(d, { url: new URL('https://site.example.test/auth/callback?code=c&state=state-1'), cookieHeader: jar(begun.cookies) });
};
// LOGPATH-MASK: the error by its class name only, so neither the address nor the token is in the line.
const expectClean = (raw: string[]) => {
  const all = raw.join('\n');
  expect(all).not.toContain(EMAIL);
  expect(all).not.toContain('abcDEF123');
  expect(all).toContain('"err":"Error"');
};

afterEach(() => {
  vi.doUnmock('../../../server/session.mjs');
  vi.resetModules();
});

describe('sign-in error text never reaches the line', () => {
  it('beginSignIn: the provider could not be reached', async () => {
    const d = deps();
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(LEAKY());
    expect((await beginSignIn(d, { cookieHeader: undefined, back: '/' })).kind).toBe('unavailable');
    expect(d.lines[0]).toMatchObject({ level: 'error', msg: 'the sign-in provider could not be reached' });
    expectClean(d.raw);
  });

  it('completeSignIn: the callback failed', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(LEAKY());
    expect((await callback(d)).kind).toBe('refused');
    expect(d.lines.at(-1)).toMatchObject({ level: 'warn', msg: 'sign-in refused', reason: 'failed' });
    expectClean(d.raw);
  });

  it('signOut: the provider could not be reached to end its session', async () => {
    const d = deps();
    vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(LEAKY());
    expect((await signOut(d, { cookieHeader: signedIn(d) })).location).toBe('/signed-out');
    expectClean(d.raw);
  });

  it('masks before it cuts, so the cut cannot leave half an address behind', async () => {
    const d = deps();
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(new Error(`${'x'.repeat(180)} ${EMAIL}`));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(d.raw.join()).not.toMatch(/pat\.ex/);
  });

  it('depsFromEnv: a key that cannot be read', async () => {
    vi.resetModules();
    vi.doMock('../../../server/session.mjs', async (original) => ({
      ...(await original<object>()),
      sessionKey: () => {
        throw LEAKY();
      },
    }));
    const fresh = await import('./flow');
    const raw: string[] = [];
    expect(fresh.depsFromEnv({}, (line) => raw.push(line)).key).toBeUndefined();
    expect(JSON.parse(raw[0]!)).toMatchObject({ level: 'error', service: 'nwfl-web' });
    // Not a provider error: its text still goes through the site redactor.
    expect(raw.join('\n')).not.toMatch(/pat\.example@example\.org|abcDEF123/);
    expect(raw.join('\n')).toContain('[REDACTED]');
  });
});

// LOGPATH-MASK: what the provider said comes back as its error code, only from the RFC 6749 / OIDC
// vocabulary (else "other"), and the length of its description: never the description, the
// error's text or a URL from the response. A made-up name stands in for what a description can hold.
describe('a provider error is logged by its code and the length of its description', () => {
  const DESCRIPTION = 'Robin Fakename may not sign in at https://login.example.test/x';
  const provider = (error: string, description = DESCRIPTION) =>
    Object.assign(new Error(`server responded with an error in the response body: ${description}`), {
      code: 'OAUTH_RESPONSE_BODY_ERROR',
      status: 400,
      error,
      error_description: description,
    });
  /** A line without its stamp, which it must carry. */
  const bare = (line: Record<string, unknown> | undefined) => {
    const { time, service, ...rest } = line ?? {};
    expect([typeof time, service]).toEqual(['string', 'nwfl-web']);
    return rest;
  };
  const clean = (raw: string[]) => expect(raw.join('\n')).not.toMatch(/Robin|Fakename|login\.example|https:|response body/);

  it('beginSignIn (the provider could not be reached): code, description length, no text', async () => {
    const d = deps();
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(provider('invalid_client'));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(bare(d.lines[0])).toEqual({ level: 'error', msg: 'the sign-in provider could not be reached', err: 'Error', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_client', error_description_len: DESCRIPTION.length });
    clean(d.raw);
  });

  it('completeSignIn (the code exchange failed): code, description length, no text', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(provider('invalid_grant'));
    expect((await callback(d)).kind).toBe('refused');
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'Error', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_grant', error_description_len: DESCRIPTION.length });
    clean(d.raw);
  });

  it('signOut (the provider could not be reached to end its session): code, description length, no text', async () => {
    const d = deps();
    vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(provider('server_error'));
    await signOut(d, { cookieHeader: signedIn(d) });
    expect(bare(d.lines[0])).toEqual({ level: 'warn', msg: 'the sign-in provider could not be reached to end its session', err: 'Error', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'server_error', error_description_len: DESCRIPTION.length });
    clean(d.raw);
  });

  it('logs a code outside the vocabulary as "other", at each of the three', async () => {
    const d = deps();
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(provider('robin_fakename'));
    vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(provider('Invalid_Grant'));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    await signOut(d, { cookieHeader: signedIn(d) });
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(provider('invalid_grant '));
    await callback(d);
    expect(d.lines.filter((l) => 'error' in l).map((l) => l['error'])).toEqual(['other', 'other', 'other']);
    clean(d.raw);
  });

  it('reads the code and description along the error’s causes, and logs neither for an error with none', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(new TypeError('Robin Fakename', { cause: new Error('wrapped', { cause: provider('access_denied', 'Robin') }) }));
    await callback(d);
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'TypeError', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'access_denied', error_description_len: 5 });
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(Object.assign(new Error('connect to Robin Fakename refused'), { code: 'ECONNREFUSED' }));
    vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce('Robin Fakename');
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    await signOut(d, { cookieHeader: signedIn(d) });
    expect(d.lines.slice(-2).map(bare)).toEqual([
      { level: 'error', msg: 'the sign-in provider could not be reached', err: 'Error', code: 'ECONNREFUSED' },
      { level: 'warn', msg: 'the sign-in provider could not be reached to end its session', err: 'NonError' },
    ]);
    clean(d.raw);
  });

  // openid-client 6.9.1: a ClientError (code) caused by oauth4webapi's OperationProcessingError, whose cause
  // (the library's own object) names the claim. Built here with the same names and codes.
  class OperationProcessingError extends Error {
    override name = 'OperationProcessingError';
  }
  const claimCheck = (claim: string, cause: Record<string, unknown> = {}) =>
    Object.assign(new Error('unexpected JWT claim value encountered', {
      cause: Object.assign(new OperationProcessingError('unexpected ID Token "nonce" claim value', { cause: { ...cause, claim } }), { code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' }),
    }), { code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' });

  it('names the ID token claim a check failed on (openid-client\u2019s shape), never the claims themselves', async () => {
    const d = deps();
    const claims = { sub: 'user-9', name: 'Robin Fakename', email: EMAIL, nonce: 'n-1' };
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(claimCheck('nonce', { claims, expected: 'n-2' }));
    await callback(d);
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'Error', code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED', claim: 'nonce' });
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(claimCheck('Robin Fakename'));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(d.lines.at(-1)).not.toHaveProperty('claim');
    clean(d.raw);
    expect(d.raw.join('\n')).not.toMatch(/user-9|n-1|n-2|pat\.example/);
  });

  // SHOULD 1: a provider's body is the provider's text. A claim (or a code) in it is never read; only the
  // library's own OperationProcessingError names a claim.
  it('reads no claim or code from anything but the library\u2019s own errors', async () => {
    const d = deps();
    // The body even dresses a cause up as the library's claim check: it is still the body.
    const body = { error: 'invalid_grant', error_description: 'Robin Fakename', code: 'RobinFakename', claim: 'robinfakename', cause: { name: 'OperationProcessingError', code: 'RobinFakename', cause: { claim: 'robin' } } };
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(Object.assign(new Error('server responded with an error in the response body', { cause: body }), { name: 'ResponseBodyError', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_grant', error_description: 'Robin Fakename' }));
    await callback(d);
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'ResponseBodyError', code: 'OAUTH_RESPONSE_BODY_ERROR', error: 'invalid_grant', error_description_len: 14 });
    // An error with no code or error code of its own, over a body that has both: neither is read.
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(new Error('x', { cause: { code: 'RobinFakename', error: 'invalid_grant', error_description: 'Robin' } }));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(bare(d.lines.at(-1))).toEqual({ level: 'error', msg: 'the sign-in provider could not be reached', err: 'Error' });
    // A body's claim stays unread even under an error that names a claim check (the body is no Error).
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(Object.assign(new Error('x', { cause: { cause: { claim: 'nonce' } } }), { name: 'OperationProcessingError' }));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(d.lines.at(-1)).not.toHaveProperty('claim');
    clean(d.raw);
  });

  // C16: the outermost error code wins; a deeper cause never overrides it.
  it('keeps the outermost error code and its description, whatever a deeper cause says', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(Object.assign(provider('invalid_grant', 'abc'), { cause: provider('access_denied', 'Robin Fakename') }));
    await callback(d);
    expect(bare(d.lines.at(-1))).toMatchObject({ error: 'invalid_grant', error_description_len: 3 });
    clean(d.raw);
  });

  // NOTE 2: a 401's WWW-Authenticate challenge carries the error code; by the same vocabulary, with the description's length.
  it('reads the error code of a WWW-Authenticate challenge, never its description or realm', async () => {
    const d = deps();
    const challenge = (error: string) =>
      Object.assign(new Error('server responded with a challenge in the WWW-Authenticate HTTP Header', {
        cause: [{ scheme: 'bearer', parameters: { error, error_description: 'Robin Fakename', realm: 'robin' } }],
      }), { name: 'WWWAuthenticateChallengeError', code: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE', status: 401 });
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(challenge('invalid_token'));
    await callback(d);
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', err: 'WWWAuthenticateChallengeError', code: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE', error: 'invalid_token', error_description_len: 14 });
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(challenge('robin_fakename'));
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(d.lines.at(-1)).toMatchObject({ error: 'other' });
    // A challenge with no error code (a realm only), or none at all: no error field.
    for (const cause of [[{ scheme: 'bearer', parameters: { realm: 'robin' } }], []]) {
      vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(Object.assign(new Error('x', { cause }), { name: 'WWWAuthenticateChallengeError', code: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE' }));
      await beginSignIn(d, { cookieHeader: undefined, back: '/' });
      expect(bare(d.lines.at(-1))).toEqual({ level: 'error', msg: 'the sign-in provider could not be reached', err: 'WWWAuthenticateChallengeError', code: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE' });
    }
    clean(d.raw);
  });

  it('never logs an error name or code that is free text, nor a description that is no string', async () => {
    const d = deps();
    const odd = Object.assign(new Error('x'), { code: 'robin fakename', error: 'invalid_request', error_description: 42 });
    odd.name = 'Robin Fakename';
    vi.mocked(d.oidc.startSignIn).mockRejectedValueOnce(odd);
    await beginSignIn(d, { cookieHeader: undefined, back: '/' });
    expect(bare(d.lines[0])).toEqual({ level: 'error', msg: 'the sign-in provider could not be reached', err: 'Error', error: 'invalid_request' });
    clean(d.raw);
  });

  it('logs the callback’s own error parameter by the same vocabulary', async () => {
    const d = deps();
    const begun = await beginSignIn(d, { cookieHeader: undefined, back: '/about' });
    if (begun.kind !== 'redirect') throw new Error(begun.kind);
    const cookieHeader = jar(begun.cookies);
    await completeSignIn(d, { url: new URL('https://site.example.test/auth/callback?error=robin_fakename&error_description=Robin+Fakename&state=state-1'), cookieHeader });
    expect(bare(d.lines.at(-1))).toEqual({ level: 'warn', msg: 'sign-in refused', reason: 'failed', error: 'other' });
    clean(d.raw);
  });
});

describe('sign-in lines are stamped', () => {
  it('with time, service and the request’s trace id', async () => {
    const d = deps();
    const trace = newTrace();
    await runWithTrace(trace, () => beginSignIn({ ...d, key: undefined }, { cookieHeader: undefined, back: '/' }));
    expect(d.lines[0]).toMatchObject({ level: 'error', msg: 'sign-in is not set up', service: 'nwfl-web', trace_id: trace.traceId, time: expect.any(String) });
  });
});

describe('"signed in" (flow.ts) logs two booleans and nothing about who', () => {
  it('officer and member, as booleans, and no name, subject, address or token', async () => {
    const d = deps();
    expect((await callback(d)).kind).toBe('redirect');
    const line = d.lines.find((l) => l['msg'] === 'signed in')!;
    expect(Object.keys(line).sort()).toEqual(['level', 'member', 'msg', 'officer', 'service', 'time']);
    expect(line['officer']).toBe(true);
    expect(line['member']).toBe(true);
    const all = d.raw.join('\n');
    for (const word of ['Alex', 'Sample', 'user-1', EMAIL, 'access-1', 'id-1']) expect(all).not.toContain(word);
  });

  it('false for a reader in neither group', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockResolvedValueOnce({ claims: { sub: 'user-2', groups: [] }, tokens: { access_token: 'a', id_token: 'i' } });
    await callback(d);
    expect(d.lines.find((l) => l['msg'] === 'signed in')).toMatchObject({ officer: false, member: false });
  });
});
