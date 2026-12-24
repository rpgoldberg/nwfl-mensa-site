import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SIZE_COOKIE, THEME_COOKIE } from '../../../server/prefs.mjs';
import { AUTH_COOKIE, SESSION_COOKIE, SIGNED_OUT_COOKIE, TRANSACTION_SECONDS, newSession, openTransaction, readSession, sessionSetCookie, transactionSetCookie } from '../../../server/session.mjs';
import type { AuthConfig, AuthSetup } from '../../../server/auth-config.mjs';
import { TokenStore } from '../../../server/token-store.mjs';
import { ConsumedStates, REFUSALS, beginSignIn, completeSignIn, depsFromEnv, passing, signOut, signedOutPage, type Deps } from './flow';
import { SignOutAnswers } from './sign-out-answers';

const key = randomBytes(32);
const NOW = 1_800_000_000;
const cfg: AuthConfig = {
  issuer: new URL('https://login.nwflorida.us/application/o/nwfl-site/'),
  clientId: 'nwfl-site',
  clientSecret: 'x',
  redirectUri: 'https://nwflorida.us/auth/callback',
  postLogoutRedirectUri: 'https://nwflorida.us/signed-out',
  scope: 'openid profile',
  allowInsecure: false,
  groupPrefix: 'nwfl-',
  timeoutMs: 8000,
};

function deps(over: Partial<Deps> = {}): Deps & { lines: string[] } {
  const lines: string[] = [];
  let n = 0;
  return {
    setup: { enabled: true, config: cfg },
    key,
    now: () => NOW,
    oidc: {
      startSignIn: vi.fn(async () => {
        n++;
        return { location: new URL(`https://login.nwflorida.us/auth?n=${n}`), state: `state-${n}`, nonce: `nonce-${n}`, verifier: `verifier-${n}` };
      }),
      finishSignIn: vi.fn(async () => ({
        claims: { sub: 'user-1', name: 'Alex Sample', groups: ['nwfl-members', 'nwfl-officers'] },
        tokens: { access_token: 'access-1', id_token: 'id-1' },
      })),
      endSessionUrl: vi.fn(async () => new URL('https://login.nwflorida.us/end')),
    },
    tokens: new TokenStore(),
    consumed: new ConsumedStates(),
    signedOut: new SignOutAnswers(),
    log: (line: string) => lines.push(line),
    lines,
    ...over,
  };
}

/** The Cookie header a browser sends back for the Set-Cookie values it was given. */
const jar = (setCookies: string[]) => setCookies.map((c) => c.split(';')[0]).filter((c) => !c!.endsWith('=')).join('; ');

/** SIGNIN-SLOW: `fresh`, the sign-in a refused callback started in its place (/sign-in?fresh=1); `again`, "Sign in again". */
async function started(d: Deps, back = '/about', { fresh = false, again = false } = {}) {
  const begun = await beginSignIn(d, { cookieHeader: undefined, back, fresh, again });
  if (begun.kind !== 'redirect') throw new Error(begun.kind);
  return { cookieHeader: jar(begun.cookies), state: new URL(begun.location).searchParams.get('n') ? `state-${new URL(begun.location).searchParams.get('n')}` : '' };
}

describe('beginSignIn', () => {
  it('sends the reader to the provider, with the transaction in a host-only cookie', async () => {
    const d = deps();
    const out = await beginSignIn(d, { cookieHeader: undefined, back: '/about' });
    expect(out).toMatchObject({ kind: 'redirect', location: 'https://login.nwflorida.us/auth?n=1' });
    expect(out.kind === 'redirect' && out.cookies[0]).toMatch(new RegExp(`^${AUTH_COOKIE}=v1\\.`));
  });

  it('measures the return address as the cookie carries it: one that grows past 1,024 as it is written gives way to Home', async () => {
    const d = deps();
    // As long as the library makes them.
    d.oidc.startSignIn = async () => ({ location: new URL('https://login.nwflorida.us/auth'), state: 's'.repeat(43), nonce: 'n'.repeat(43), verifier: 'v'.repeat(43) });
    const begun = async (back: string) => {
      const out = await beginSignIn(d, { cookieHeader: undefined, back, again: true, fresh: true });
      const cookie = (out as { cookies: string[] }).cookies[0]!;
      return { length: cookie.length, back: openTransaction(cookie.split(';')[0], key, NOW)?.back };
    };
    // Every character a return may hold, alone and again and again, up to the most one may be asked for.
    for (let code = 0x21; code < 0x7f; code++) {
      const long = `/${String.fromCharCode(code).repeat(1023)}`;
      const { length, back } = await begun(long);
      expect(JSON.stringify(back).length - 2, String.fromCharCode(code)).toBeLessThanOrEqual(1024);
      expect(length, String.fromCharCode(code)).toBeLessThan(2048);
    }
    expect((await begun(`/news?q=${'"'.repeat(1000)}`)).back).toBe('/');
    // A long address that stays as long as it was is still returned to.
    const plain = `/news?q=${'a'.repeat(1016)}`;
    expect((await begun(plain)).back).toBe(plain);
  });

  it('sends someone already signed in straight back, with no new sign-in', async () => {
    const d = deps();
    const session = newSession({ sub: 'u' }, NOW);
    d.tokens.put(session.sid, { access_token: 'a' }, session.exp);
    const header = sessionSetCookie(session, key, NOW).split(';')[0];
    expect(await beginSignIn(d, { cookieHeader: header, back: '/calendar' })).toEqual({ kind: 'redirect', location: '/calendar', cookies: [] });
    expect(d.oidc.startSignIn).not.toHaveBeenCalled();
  });

  // A14: "Sign in again" on /news, when the token has lapsed or the API refused it, must get a fresh token.
  it('starts a fresh sign-in for someone already signed in who asks again', async () => {
    const d = deps();
    const session = newSession({ sub: 'u' }, NOW);
    d.tokens.put(session.sid, { access_token: 'a' }, session.exp);
    const header = sessionSetCookie(session, key, NOW).split(';')[0];
    const out = await beginSignIn(d, { cookieHeader: header, back: '/news', again: true });
    expect(out).toMatchObject({ kind: 'redirect', location: 'https://login.nwflorida.us/auth?n=1' });
    expect(d.oidc.startSignIn).toHaveBeenCalledTimes(1);
  });

  it('is unavailable, and says why in the log, when sign-in is not set up or the provider cannot be reached', async () => {
    const off = deps({ setup: { enabled: false, reason: 'OIDC_ISSUER is not set' } as AuthSetup });
    expect(await beginSignIn(off, { cookieHeader: undefined, back: '/' })).toEqual({ kind: 'unavailable' });
    expect(off.lines.join()).toContain('OIDC_ISSUER is not set');
    expect(await beginSignIn(deps({ key: undefined }), { cookieHeader: undefined, back: '/' })).toEqual({ kind: 'unavailable' });
    const down = deps();
    // LOGPATH-MASK: logged by its code (undici's shape: fetch failed, caused by the socket's error), never its text.
    vi.mocked(down.oidc.startSignIn).mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }) }));
    expect(await beginSignIn(down, { cookieHeader: undefined, back: '/' })).toEqual({ kind: 'unavailable' });
    expect(down.lines.join()).toContain('ECONNREFUSED');
  });
});

// S2: the session cookie is host-only on the profile's origin, so /sign-in on any other host of ours starts there.
describe('beginSignIn on another of our hosts', () => {
  // In production authConfig names the SITE_ORIGIN profile's origin (siteOrigin); outside it, none.
  const local: AuthConfig = { ...cfg, redirectUri: 'https://canary.nwflmensa.us/auth/callback', postLogoutRedirectUri: 'https://canary.nwflmensa.us/signed-out' };
  const canary: AuthConfig = { ...local, siteOrigin: 'https://canary.nwflmensa.us' };
  const onCanary = (over: Partial<Deps> = {}) => deps({ setup: { enabled: true, config: canary }, ...over });
  const outsideProduction = () => deps({ setup: { enabled: true, config: local } });

  it.each(['www.nwflmensa.us', 'nwflmensa.us', 'nwflorida.us', 'www.nwflorida.us', 'canary.nwflorida.us', 'WWW.NWFLMENSA.US:443'])(
    'sends a reader on %s to sign in on the profile’s origin, with the same return, never stored',
    async (host) => {
      const d = onCanary();
      const out = await beginSignIn(d, { cookieHeader: undefined, back: '/news', host });
      expect(out).toEqual({ kind: 'redirect', location: 'https://canary.nwflmensa.us/sign-in?return=%2Fnews', cookies: [], cache: 'private, no-store' });
      expect(d.oidc.startSignIn).not.toHaveBeenCalled();
    },
  );

  // SIGNIN-RETURN: the header's Sign in returns to the page it is on; on "You're signed out" that page would greet someone signed in.
  it.each(['/signed-out', '/signed-out/', '/signed-out?state=x', '/Signed-Out.html', '/signed-out.html/', '/%73igned-out', '//signed-out', '/sign-out', '/sign-in', '/sign-in?return=%2Fnews', '/auth/callback?code=x&state=y', '/auth'])(
    'returns home, not to %s, a page of signing in or out',
    async (back) => {
      const signedOut = outsideProduction();
      const cookie = (await beginSignIn(signedOut, { cookieHeader: undefined, back }) as { cookies: string[] }).cookies[0]!;
      expect(openTransaction(cookie.split(';')[0], signedOut.key!, signedOut.now())).toMatchObject({ back: '/' });
      expect(await beginSignIn(onCanary(), { cookieHeader: undefined, back, host: 'www.nwflmensa.us' })).toMatchObject({ location: 'https://canary.nwflmensa.us/sign-in' });
    },
  );

  it.each(['/account', '/officer-area/news', '/signed-out-of-date', '/signings', '/authors', '/news?from=/signed-out'])('still returns to %s', async (back) => {
    const d = outsideProduction();
    const cookie = (await beginSignIn(d, { cookieHeader: undefined, back }) as { cookies: string[] }).cookies[0]!;
    expect(openTransaction(cookie.split(';')[0], d.key!, d.now())).toMatchObject({ back });
  });

  it('keeps a return only when it is a path on this site, sanitised as any return is', async () => {
    const d = onCanary();
    const at = async (back: string | null) => {
      const out = await beginSignIn(d, { cookieHeader: undefined, back, host: 'www.nwflmensa.us' });
      return out.kind === 'redirect' ? out.location : out.kind;
    };
    expect(await at('/events?month=2027-01')).toBe('https://canary.nwflmensa.us/sign-in?return=%2Fevents%3Fmonth%3D2027-01');
    expect(await at('/about#top')).toBe('https://canary.nwflmensa.us/sign-in?return=%2Fabout');
    for (const back of [null, '', '/', '//evil.example/', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', '/a\nb', '/caf\u00e9']) {
      expect(await at(back), String(back)).toBe('https://canary.nwflmensa.us/sign-in');
    }
  });

  it('keeps asking again (a fresh token, A14)', async () => {
    const out = await beginSignIn(onCanary(), { cookieHeader: undefined, back: '/news', again: true, host: 'nwflorida.us' });
    expect(out.kind === 'redirect' && out.location).toBe('https://canary.nwflmensa.us/sign-in?return=%2Fnews&again=1');
  });

  it.each(['canary.nwflmensa.us', 'canary.nwflmensa.us:443', 'Canary.NWFLmensa.us', ' canary.nwflmensa.us '])('signs in on the profile’s own host (%j)', async (host) => {
    for (const d of [onCanary(), outsideProduction()]) {
      const out = await beginSignIn(d, { cookieHeader: undefined, back: '/about', host });
      expect(out).toMatchObject({ kind: 'redirect', location: 'https://login.nwflorida.us/auth?n=1' });
      expect(d.oidc.startSignIn).toHaveBeenCalledTimes(1);
    }
  });

  // F5: in production every other Host, listed or not, a trailing dot, or none, gets the same fixed address.
  it.each(['www.nwflmensa.us.', 'canary.nwflmensa.us.', 'evil.example', 'canary.nwflmensa.us.evil.example', 'localhost:8443', `x${'@'}canary.nwflmensa.us`, 'canary.nwflmensa.us:x', '', undefined, null])(
    'in production, sends a reader on any other host (%j) to sign in on the profile’s origin, never stored',
    async (host) => {
      const d = onCanary();
      const out = await beginSignIn(d, { cookieHeader: undefined, back: '/news', again: true, host });
      expect(out).toEqual({ kind: 'redirect', location: 'https://canary.nwflmensa.us/sign-in?return=%2Fnews&again=1', cookies: [], cache: 'private, no-store' });
      expect(d.oidc.startSignIn).not.toHaveBeenCalled();
    },
  );

  it('in production, sends an unlisted host on with the return sanitised, so the address is never the reader’s to choose', async () => {
    for (const host of ['evil.example', 'www.nwflmensa.us.']) {
      for (const back of ['//evil.example/', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)', '/a\r\nSet-Cookie: x=1']) {
        const out = await beginSignIn(onCanary(), { cookieHeader: undefined, back, host });
        expect(out, `${host} ${back}`).toEqual({ kind: 'redirect', location: 'https://canary.nwflmensa.us/sign-in', cookies: [], cache: 'private, no-store' });
      }
    }
  });

  it.each(['localhost:8443', 'evil.example', 'canary.nwflmensa.us.evil.example', 'www.nwflmensa.us.', `x${'@'}www.nwflmensa.us`, '', undefined, null])(
    'outside production, signs in as before on a host that is not ours (%j): a local run stays where it is',
    async (host) => {
      const d = outsideProduction();
      const out = await beginSignIn(d, { cookieHeader: undefined, back: '/about', host });
      expect(out).toMatchObject({ kind: 'redirect', location: 'https://login.nwflorida.us/auth?n=1' });
      expect(d.oidc.startSignIn).toHaveBeenCalledTimes(1);
    },
  );

  it('is unavailable on any host when sign-in is off, as before', async () => {
    const off = deps({ setup: { enabled: false, reason: 'SITE_ORIGIN is not set' } as AuthSetup });
    expect(await beginSignIn(off, { cookieHeader: undefined, back: '/news', host: 'www.nwflmensa.us' })).toEqual({ kind: 'unavailable' });
    expect(await beginSignIn(onCanary({ key: undefined }), { cookieHeader: undefined, back: '/news', host: 'www.nwflmensa.us' })).toEqual({ kind: 'unavailable' });
  });

  it('starts there for the local provider too: the callback’s origin is where the cookie lives', async () => {
    const local = deps({ setup: { enabled: true, config: { ...cfg, redirectUri: 'https://localhost:8443/auth/callback' } } });
    const out = await beginSignIn(local, { cookieHeader: undefined, back: '/news', host: 'www.nwflmensa.us' });
    expect(out.kind === 'redirect' && out.location).toBe('https://localhost:8443/sign-in?return=%2Fnews');
  });

  it('signs in as before when the callback is not a URL (a local misconfiguration), rather than guess', async () => {
    const d = deps({ setup: { enabled: true, config: { ...cfg, redirectUri: 'not a url' } } });
    const out = await beginSignIn(d, { cookieHeader: undefined, back: '/news', host: 'www.nwflmensa.us' });
    expect(out).toMatchObject({ kind: 'redirect', location: 'https://login.nwflorida.us/auth?n=1' });
  });
});

describe('completeSignIn: the callback', () => {
  const url = (params: Record<string, string>) => new URL(`https://nwflorida.us/auth/callback?${new URLSearchParams(params)}`);

  it('signs the reader in with a new session id, keeps the tokens on the server, and goes back where they were', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    const out = await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
    expect(out.kind).toBe('redirect');
    if (out.kind !== 'redirect') return;
    expect(out.location).toBe('/about');
    expect(out.cookies[0]).toBe(`${AUTH_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`);
    const session = readSession(jar(out.cookies), key, NOW, d.tokens);
    expect(session).toMatchObject({ sub: 'user-1', name: 'Alex Sample', officer: true });
    // W-SIGNUP D3: the new session goes back to the callback, which picks the first stop by it.
    expect(out.session).toEqual(session);
    expect(out.cookies.join()).not.toMatch(/access-1|id-1/);
    expect(d.tokens.get(session!.sid, NOW)).toMatchObject({ access_token: 'access-1', id_token: 'id-1' });
    expect(d.oidc.finishSignIn).toHaveBeenCalledWith(cfg, expect.any(URL), expect.objectContaining({ state, nonce: 'nonce-1', verifier: 'verifier-1' }));
  });

  // A14 (S5a): the site forwards a token only while it has time to live, so it keeps when the token expires.
  it('keeps when the access token expires, from expires_in, and no expiry at all when the provider gave none or a nonsense one', async () => {
    const signIn = async (expires_in: unknown) => {
      const d = deps();
      vi.mocked(d.oidc.finishSignIn).mockResolvedValueOnce({ claims: { sub: 'user-4' }, tokens: { access_token: 'a', id_token: 'i', expires_in: expires_in as number } });
      const { cookieHeader, state } = await started(d);
      const out = await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
      if (out.kind !== 'redirect') throw new Error(out.kind);
      return d.tokens.get(readSession(jar(out.cookies), key, NOW, d.tokens)!.sid, NOW);
    };
    expect(await signIn(300)).toEqual({ access_token: 'a', id_token: 'i', expires_in: 300, expires_at: NOW + 300 });
    for (const odd of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, '300']) {
      const kept = await signIn(odd);
      expect(kept, String(odd)).toMatchObject({ access_token: 'a' });
      expect(kept, String(odd)).not.toHaveProperty('expires_at');
    }
  });

  it('ends the session it replaces: signing in again leaves the old session cookie reading as nobody', async () => {
    const d = deps();
    const old = newSession({ sub: 'user-1' }, NOW);
    d.tokens.put(old.sid, { access_token: 'old' }, old.exp);
    const oldCookie = sessionSetCookie(old, key, NOW).split(';')[0]!;
    const begun = await beginSignIn(d, { cookieHeader: oldCookie, back: '/news', again: true });
    if (begun.kind !== 'redirect') throw new Error(begun.kind);
    const cookieHeader = `${oldCookie}; ${jar(begun.cookies)}`;
    const out = await completeSignIn(d, { url: url({ code: 'c', state: 'state-1' }), cookieHeader });
    expect(out.kind).toBe('redirect');
    expect(readSession(oldCookie, key, NOW, d.tokens)).toBeUndefined();
    if (out.kind === 'redirect') expect(readSession(jar(out.cookies), key, NOW, d.tokens)).toBeDefined();
  });

  it('With no room for another sign-in, says it is not available and ends no one else\'s', async () => {
    const d = deps({ tokens: new TokenStore(1) });
    const other = newSession({ sub: 'user-9' }, NOW);
    d.tokens.put(other.sid, { access_token: 'other' }, other.exp, { person: 'user-9', now: NOW });
    const { cookieHeader, state } = await started(d);
    expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toEqual({ kind: 'unavailable' });
    expect(d.tokens.has(other.sid, NOW)).toBe(true);
    expect(JSON.parse(d.lines.at(-1) as string)).toMatchObject({ level: 'error', msg: 'sign-in refused', reason: 'full' });
  });

  it('An eleventh sign-in of one person ends their own oldest', async () => {
    const d = deps();
    const sessions = [];
    for (let i = 0; i < 11; i += 1) {
      const { cookieHeader, state } = await started(d);
      const out = await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
      if (out.kind === 'redirect' && out.session) sessions.push(out.session.sid);
    }
    expect(sessions).toHaveLength(11);
    expect(sessions.map((sid) => d.tokens.has(sid, NOW))).toEqual([false, ...Array.from({ length: 10 }, () => true)]);
  });

  it('reads the groups under the configured chapter prefix (CF-ISO-0): mensa-nwfl-officers is an officer, a bare nwfl-officers is not', async () => {
    const signIn = async (prefix: string, groups: string[]) => {
      const d = deps({ setup: { enabled: true, config: { ...cfg, groupPrefix: prefix } } });
      vi.mocked(d.oidc.finishSignIn).mockResolvedValueOnce({ claims: { sub: 'user-2', groups }, tokens: { access_token: 'a', id_token: 'i' } });
      const { cookieHeader, state } = await started(d);
      const out = await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
      return out.kind === 'redirect' ? readSession(jar(out.cookies), key, NOW, d.tokens) : undefined;
    };
    expect(await signIn('mensa-nwfl-', ['mensa-nwfl-members', 'mensa-nwfl-officers'])).toMatchObject({ officer: true, member: true, groups: ['nwfl-members', 'nwfl-officers'] });
    expect(await signIn('mensa-nwfl-', ['nwfl-members', 'nwfl-officers'])).toMatchObject({ officer: false, member: false, groups: [] });
  });

  it('refuses a sign-in whose groups claim holds a non-string, as the API would refuse the token (CF-ISO-0 N3)', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockResolvedValueOnce({ claims: { sub: 'user-3', groups: ['nwfl-officers', 7] }, tokens: { access_token: 'a', id_token: 'i' } });
    const { cookieHeader, state } = await started(d);
    expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ kind: 'refused', reason: 'failed' });
  });

  // SIGNIN-SLOW: an old transaction never takes a round, marked or not (below, one fresh round).
  it('refuses a callback with no transaction, or one older than ten minutes, as timed out', async () => {
    const d = deps();
    expect(await completeSignIn(d, { url: url({ code: 'c', state: 's' }), cookieHeader: undefined })).toMatchObject({ kind: 'refused', reason: 'expired' });
    const { cookieHeader, state } = await started(d, '/about', { fresh: true });
    const late = { ...d, now: () => NOW + TRANSACTION_SECONDS };
    expect(await completeSignIn(late, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ kind: 'refused', reason: 'expired' });
  });

  it('refuses a state that is not exactly this browser’s', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    for (const forged of [`${state}x`, state.slice(0, -1), state.toUpperCase(), '']) {
      expect(await completeSignIn(d, { url: url({ code: 'c', state: forged }), cookieHeader }), forged).toMatchObject({ kind: 'refused', reason: 'mismatch' });
    }
    expect(await completeSignIn(d, { url: url({ code: 'c' }), cookieHeader })).toMatchObject({ kind: 'refused', reason: 'mismatch' });
    expect(d.oidc.finishSignIn).not.toHaveBeenCalled();
  });

  it('takes a callback once only, even with the same cookie sent again', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    expect((await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).kind).toBe('redirect');
    expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ kind: 'redirect', location: '/sign-in?return=%2Fabout&fresh=1' });
    const fresh = await started(d, '/about', { fresh: true });
    expect((await completeSignIn(d, { url: url({ code: 'c', state: fresh.state }), cookieHeader: fresh.cookieHeader })).kind).toBe('redirect');
    expect(await completeSignIn(d, { url: url({ code: 'c', state: fresh.state }), cookieHeader: fresh.cookieHeader })).toMatchObject({ kind: 'refused', reason: 'used' });
    expect(d.oidc.finishSignIn).toHaveBeenCalledTimes(2);
  });

  it('says plainly that sign-in was cancelled, and never repeats what the provider said', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    const out = await completeSignIn(d, { url: url({ error: 'access_denied', error_description: '<script>alert(1)</script>', state }), cookieHeader });
    expect(out).toMatchObject({ kind: 'refused', reason: 'cancelled' });
    expect(JSON.stringify(out)).not.toContain('script');
    expect(d.lines.join()).toContain('access_denied');
    expect(d.lines.join()).not.toContain('script');
  });

  it('logs only a tidy error code from the provider', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    await completeSignIn(d, { url: url({ error: 'server_error<b>\n', state }), cookieHeader });
    // LOGPATH-MASK: a code outside the OAuth vocabulary is "other".
    expect(d.lines.join()).toContain('"error":"other"');
    expect(d.lines.join()).not.toContain('server_error');
  });

  it('refuses when the code exchange or the ID token check fails (a wrong nonce among them)', async () => {
    const d = deps();
    // LOGPATH-MASK: openid-client's own shape, logged by its code and the claim's name, never its text.
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(
      Object.assign(new Error('unexpected JWT claim value encountered', {
        cause: Object.assign(new Error('unexpected ID Token "nonce" claim value', { cause: { claim: 'nonce' } }), { name: 'OperationProcessingError', code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' }),
      }), { code: 'OAUTH_JWT_CLAIM_COMPARISON_FAILED' }),
    );
    const { cookieHeader, state } = await started(d);
    expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ kind: 'refused', reason: 'failed' });
    expect(d.lines.join()).toContain('nonce');
  });

  it('is unavailable when sign-in is not set up', async () => {
    expect(await completeSignIn(deps({ key: undefined }), { url: url({}), cookieHeader: undefined })).toEqual({ kind: 'unavailable' });
  });

  it('words every refusal for a reader, with a way forward', () => {
    expect(Object.keys(REFUSALS).sort()).toEqual(['cancelled', 'expired', 'failed', 'mismatch', 'used']);
    for (const message of Object.values(REFUSALS)) expect(message).toMatch(/^[A-Z][^<>]+\.$/);
  });
});

// SIGNIN-SLOW: a callback refused as used, or failed on a slow or broken path to the provider
// starts one fresh sign-in instead of the refusal page; the provider still has the reader's session, so
// it normally passes straight through. The mark rides in the signed transaction (/sign-in?fresh=1), never
// in a cookie of its own: a refusal of the fresh round's own callback shows the page as before. Only a
// current transaction with the right state may take it; an old one, a provider's error= (a cancel) or a mismatch never does.
describe('completeSignIn: one fresh round', () => {
  const url = (params: Record<string, string>) => new URL(`https://nwflorida.us/auth/callback?${new URLSearchParams(params)}`);
  const CLEAR_TX = `${AUTH_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`;
  const timedOut = () => Object.assign(new Error('operation timed out'), { name: 'ClientError', code: 'OAUTH_TIMEOUT' });
  const late = (d: Deps, by = TRANSACTION_SECONDS + 60) => ({ ...d, now: () => NOW + by });
  /** The cookie names any outcome sets: only the ones the site set before SIGNIN-SLOW. */
  const names = (out: Awaited<ReturnType<typeof completeSignIn>>) => (out.kind === 'unavailable' ? [] : out.cookies.map((c) => c.slice(0, c.indexOf('='))));

  it('takes a used callback (a code already spent) to a fresh sign-in, back to the same page, once only', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d, '/calendar?month=2026-12');
    await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
    const out = await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
    expect(out).toEqual({ kind: 'redirect', location: '/sign-in?return=%2Fcalendar%3Fmonth%3D2026-12&fresh=1', cookies: [CLEAR_TX] });
    const to = new URL(`https://nwflorida.us${out.kind === 'redirect' ? out.location : ''}`).searchParams;
    expect([to.get('return'), to.get('fresh'), to.get('again')]).toEqual(['/calendar?month=2026-12', '1', null]);
    const fresh = await started(d, '/calendar?month=2026-12', { fresh: true });
    await completeSignIn(d, { url: url({ code: 'c', state: fresh.state }), cookieHeader: fresh.cookieHeader });
    expect(await completeSignIn(d, { url: url({ code: 'c', state: fresh.state }), cookieHeader: fresh.cookieHeader })).toEqual({ kind: 'refused', reason: 'used', cookies: [CLEAR_TX] });
  });

  // Round 2: no round for an old transaction at all. A browser drops it at Max-Age=600 anyway, and one that
  // replays it (a stale jar, a bot) would otherwise skip the state check and could loop for ever.
  it('refuses a transaction that is old, future-dated or unreadable as expired, exactly as main: never a round, whatever the state', async () => {
    const tx = { state: 'st', nonce: 'n', verifier: 'v'.repeat(43), back: '/news' };
    const sealedAt = (at: number) => transactionSetCookie(tx, key, at).split(';')[0]!;
    const current = sealedAt(NOW);
    const unreadable = `${current.slice(0, -2)}${current.endsWith('AA') ? 'BB' : 'AA'}`;
    const cases = { 'eleven minutes old': sealedAt(NOW - 11 * 60), 'three days old': sealedAt(NOW - 3 * 86400), 'an hour ahead': sealedAt(NOW + 3600), unreadable };
    for (const [what, cookieHeader] of Object.entries(cases)) {
      for (const params of [{ code: 'c', state: 'st' }, { code: 'c', state: 'not-the-state' }, { error: 'access_denied', state: 'st' }, { error: 'access_denied', state: 'x' }]) {
        const d = deps();
        expect(await completeSignIn(d, { url: url(params), cookieHeader }), `${what} ${JSON.stringify(params)}`).toEqual({ kind: 'refused', reason: 'expired', cookies: [CLEAR_TX] });
        expect(d.oidc.finishSignIn).not.toHaveBeenCalled();
        expect(d.consumed.has('st', NOW)).toBe(false);
        expect(d.lines.join()).not.toContain('fresh_round');
      }
    }
    // A transaction this browser really started, read eleven minutes later: the same.
    const d = deps();
    const { cookieHeader, state } = await started(d, '/news');
    expect(await completeSignIn(late(d), { url: url({ code: 'c', state }), cookieHeader })).toEqual({ kind: 'refused', reason: 'expired', cookies: [CLEAR_TX] });
  });

  // Round 2: the state check runs first on every path that could sign in or take a round. Remove it, or move
  // it after any other, and one of these signs in, takes a round, or spends the state.
  it('checks the state before anything else on every path: a wrong one is a mismatch, touching nothing', async () => {
    const wrong = (state: string) => [`${state}x`, state.slice(0, -1), '', 'not-the-state'];
    const expectMismatch = async (d: Deps & { lines: string[] }, state: string, cookieHeader: string, extra: Record<string, string> = { code: 'c' }) => {
      for (const forged of wrong(state)) {
        const before = vi.mocked(d.oidc.finishSignIn).mock.calls.length;
        const out = await completeSignIn(d, { url: url({ ...extra, state: forged }), cookieHeader });
        expect(out, forged).toEqual({ kind: 'refused', reason: 'mismatch', cookies: [CLEAR_TX] });
        expect(vi.mocked(d.oidc.finishSignIn).mock.calls.length).toBe(before);
        expect(d.consumed.has(forged, NOW)).toBe(false);
      }
      expect(d.lines.join()).not.toContain('fresh_round');
    };
    // An ordinary transaction, one that was itself the fresh round, and "Sign in again".
    for (const opts of [{}, { fresh: true }, { again: true }, { fresh: true, again: true }]) {
      const d = deps();
      const { cookieHeader, state } = await started(d, '/news', opts);
      await expectMismatch(d, state, cookieHeader);
      await expectMismatch(d, state, cookieHeader, { error: 'access_denied' });
      // ...and the right state still signs in afterwards: nothing was spent.
      expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ kind: 'redirect', location: '/news' });
    }
    // A spent state (the used path), and a token call that would time out (the passing path).
    const used = deps();
    const spent = await started(used, '/news');
    await completeSignIn(used, { url: url({ code: 'c', state: spent.state }), cookieHeader: spent.cookieHeader });
    for (const forged of wrong(spent.state)) used.consumed.add(forged, NOW + TRANSACTION_SECONDS);
    for (const forged of wrong(spent.state)) {
      expect(await completeSignIn(used, { url: url({ code: 'c', state: forged }), cookieHeader: spent.cookieHeader }), forged).toEqual({ kind: 'refused', reason: 'mismatch', cookies: [CLEAR_TX] });
    }
    expect(used.lines.join()).not.toContain('fresh_round');
    const slow = deps();
    vi.mocked(slow.oidc.finishSignIn).mockRejectedValue(timedOut());
    const pending = await started(slow, '/news');
    await expectMismatch(slow, pending.state, pending.cookieHeader);
  });

  // A browser that keeps no cookie of this site, its provider session kept: every callback has none, so a round would loop.
  it('never starts a round for a browser that carried no transaction: cookies blocked, a bot, a link from elsewhere', async () => {
    const d = deps();
    const forged = `${AUTH_COOKIE}=v1.not-sealed-by-us`;
    const other = (await started(deps({ key: randomBytes(32) }))).cookieHeader;
    for (const cookieHeader of [undefined, '', 'x=1', forged, other]) {
      for (const params of [{ code: 'c', state: 's' }, { error: 'access_denied', state: 's' }, {}]) {
        const out = await completeSignIn(d, { url: url(params), cookieHeader });
        expect(out, `${cookieHeader} ${JSON.stringify(params)}`).toEqual({ kind: 'refused', reason: 'expired', cookies: [CLEAR_TX] });
      }
    }
    expect(d.lines.join()).not.toContain('fresh_round');
  });

  it('takes a token call that timed out to a fresh sign-in, never the same code again; the fresh round’s own failure shows the page', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValue(timedOut());
    const first = await started(d);
    expect(await completeSignIn(d, { url: url({ code: 'c', state: first.state }), cookieHeader: first.cookieHeader })).toEqual({
      kind: 'redirect',
      location: '/sign-in?return=%2Fabout&fresh=1',
      cookies: [CLEAR_TX],
    });
    expect(d.oidc.finishSignIn).toHaveBeenCalledTimes(1);
    const second = await started(d, '/about', { fresh: true });
    expect(await completeSignIn(d, { url: url({ code: 'c2', state: second.state }), cookieHeader: second.cookieHeader })).toEqual({ kind: 'refused', reason: 'failed', cookies: [CLEAR_TX] });
    expect(d.oidc.finishSignIn).toHaveBeenCalledTimes(2);
  });

  it('records the mark, and "Sign in again", in the new transaction, and keeps both through the round', async () => {
    const d = deps();
    const read = async (opts: { fresh?: boolean; again?: boolean }) => openTransaction((await started(d, '/news', opts)).cookieHeader, key, NOW);
    expect(await read({})).not.toHaveProperty('fresh');
    expect(await read({})).not.toHaveProperty('again');
    expect(await read({ fresh: true })).toMatchObject({ fresh: true });
    expect(await read({ again: true })).toMatchObject({ again: true });
    vi.mocked(d.oidc.finishSignIn).mockRejectedValue(timedOut());
    const again = await started(d, '/news', { again: true });
    expect(await completeSignIn(d, { url: url({ code: 'c', state: again.state }), cookieHeader: again.cookieHeader })).toMatchObject({ location: '/sign-in?return=%2Fnews&again=1&fresh=1' });
    const home = await started(d, '/', { again: true });
    expect(await completeSignIn(d, { url: url({ code: 'c', state: home.state }), cookieHeader: home.cookieHeader })).toMatchObject({ location: '/sign-in?again=1&fresh=1' });
  });

  it('never takes a round for an error the provider sent; after ten minutes, the expired page, exactly as main', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    for (const error of ['access_denied', 'server_error']) {
      expect(await completeSignIn(late(d), { url: url({ error, state }), cookieHeader }), error).toEqual({ kind: 'refused', reason: 'expired', cookies: [CLEAR_TX] });
      expect(await completeSignIn(late(d, 3600 * 24), { url: url({ error, state }), cookieHeader }), error).toMatchObject({ kind: 'refused', reason: 'expired' });
    }
    for (const [error, reason] of [['access_denied', 'cancelled'], ['server_error', 'failed']] as const) {
      const now = await started(d);
      expect(await completeSignIn(d, { url: url({ error, state: now.state }), cookieHeader: now.cookieHeader }), error).toEqual({ kind: 'refused', reason, cookies: [CLEAR_TX] });
    }
    // A used state with an error= too: the page, never a round.
    const used = await started(d);
    await completeSignIn(d, { url: url({ code: 'c', state: used.state }), cookieHeader: used.cookieHeader });
    expect(await completeSignIn(d, { url: url({ error: 'access_denied', state: used.state }), cookieHeader: used.cookieHeader })).toMatchObject({ kind: 'refused', reason: 'used' });
    expect(d.lines.join()).not.toContain('fresh_round');
  });

  it('counts a network failure, a stall or a gateway error on the way to the provider as passing too', async () => {
    const network = new TypeError('fetch failed', { cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
    const wrapped = Object.assign(new Error('something went wrong', { cause: network }), { name: 'ClientError' });
    const gateway = Object.assign(new Error('unexpected HTTP response status code', { cause: { status: 524 } }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const edgePage = Object.assign(new Error('unexpected HTTP response status code', { cause: new Response('<html>Bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }) }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const aborted = Object.assign(new Error('operation aborted'), { code: 'OAUTH_ABORT' });
    const dns = new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo'), { code: 'EAI_AGAIN' }) });
    const socket = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
    // openid-client 6.8.8's own chains (a real stub: slow-signin.test.ts): the body stalls after the headers, or the socket closes mid-body.
    const opError = (cause: unknown) => Object.assign(new Error('failed to parse', { cause }), { name: 'OperationProcessingError', code: 'OAUTH_PARSE_ERROR' });
    const client = (cause: unknown) => Object.assign(new Error('something went wrong', { cause }), { name: 'ClientError', code: 'OAUTH_PARSE_ERROR' });
    const stalledBody = client(opError(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
    const abortedBody = client(opError(new DOMException('This operation was aborted', 'AbortError')));
    const closedBody = client(opError(new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })));
    // Round 2: an edge's 5xx is passing whatever its body says, unless that body is an OAuth error object (a string `error`).
    // Cloudflare's structured errors (RFC 9457, sent to Accept: application/json, as openid-client asks) carry
    // type, title, status, error_code (a number) and error_name, never `error`: developers.cloudflare.com/fundamentals/reference/error-responses/
    const notConform = (res: Response) => Object.assign(new Error('unexpected HTTP response status code', { cause: res }), { name: 'OperationProcessingError', code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const cf = (status: number, code: number, type = 'application/json; charset=utf-8') =>
      notConform(new Response(JSON.stringify({ type: `https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-${code}/`, title: `Error ${code}: Cloudflare Tunnel error`, status, detail: 'The origin could not be reached.', instance: '9f140b785e57c458', error_code: code, error_name: 'tunnel_error', error_category: 'origin', ray_id: '9f140b785e57c458', cloudflare_error: true, retryable: true, retry_after: 60 }), { status, headers: { 'content-type': type } }));
    const cf530 = cf(530, 1033);
    const cf522 = cf(522, 522, 'application/problem+json; charset=utf-8');
    const numericError = notConform(new Response('{"error":503,"message":"down"}', { status: 503, headers: { 'content-type': 'application/json' } }));
    const notJson = notConform(new Response('{"error":"invalid_gr', { status: 503, headers: { 'content-type': 'application/json' } }));
    const arrayBody = notConform(new Response('["error"]', { status: 502, headers: { 'content-type': 'application/json' } }));
    const noBody = notConform(new Response(null, { status: 504 }));
    const brokenBody = notConform(new Response(new ReadableStream({ pull: (c) => c.error(new Error('reset')) }), { status: 502 }));
    for (const err of [network, wrapped, gateway, edgePage, aborted, dns, socket, stalledBody, abortedBody, closedBody, cf530, cf522, numericError, notJson, arrayBody, noBody, brokenBody]) {
      const d = deps();
      vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(err);
      const { cookieHeader, state } = await started(d);
      expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader }), `${err.name} ${err.message}`).toMatchObject({ kind: 'redirect', location: '/sign-in?return=%2Fabout&fresh=1' });
    }
    expect(await passing(closedBody)).toBe(true);
    expect(await passing(client(cf530))).toBe(true);
  });

  it('reads an edge 5xx body only so far: one that never ends, or is huge, is passing, and soon', async () => {
    const notConform = (res: Response) => Object.assign(new Error('unexpected HTTP response status code', { cause: res }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const never = notConform(new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('{"error":')) }), { status: 502, headers: { 'content-type': 'application/json' } }));
    const t0 = performance.now();
    expect(await passing(never)).toBe(true);
    expect(performance.now() - t0).toBeLessThan(1500);
    const huge = notConform(new Response(`{"pad":"${'x'.repeat(100_000)}","error":"invalid_grant"}`, { status: 503, headers: { 'content-type': 'application/json' } }));
    expect(await passing(huge)).toBe(true);
  });

  it('shows the page at once for a failure that another round would not mend: a bad token, the provider’s refusal, a bug', async () => {
    const notFound = Object.assign(new Error('unexpected HTTP response status code', { cause: { status: 404 } }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const refused = Object.assign(new Error('server responded with an error in the response body'), { code: 'OAUTH_RESPONSE_BODY_ERROR', status: 400, error: 'invalid_client' });
    // The provider itself refused the code, on a 5xx: openid-client leaves the body unread (a Response as the cause).
    const grant5xx = Object.assign(new Error('server responded with an error in the response body'), { code: 'OAUTH_RESPONSE_BODY_ERROR', status: 500, error: 'invalid_grant' });
    const json5xx = Object.assign(new Error('unexpected HTTP response status code', { cause: new Response('{"error":"invalid_grant"}', { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } }) }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    const typeBug = new TypeError("Cannot read properties of undefined (reading 'x')");
    const odd = { cause: { cause: { cause: { cause: { cause: { cause: { code: 'ECONNRESET' } } } } } } };
    const named = { name: 'TimeoutErrorX', code: 'xECONNRESET', status: 600 };
    // A 5xx whose body is an OAuth error object, whatever its content type: the provider's own answer.
    const problemGrant = Object.assign(new Error('unexpected HTTP response status code', { cause: new Response('{"error":"invalid_grant","error_description":"x"}', { status: 500 }) }), { code: 'OAUTH_RESPONSE_IS_NOT_CONFORM' });
    for (const err of [new Error('unexpected ID Token "nonce" claim value'), notFound, refused, grant5xx, json5xx, problemGrant, typeBug, odd, named, 'a string', null]) {
      const d = deps();
      vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(err);
      const { cookieHeader, state } = await started(d);
      expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader }), JSON.stringify(err)).toMatchObject({ kind: 'refused', reason: 'failed' });
    }
  });

  it('never takes a mismatch, a cancel or an error the provider sent: those show the page as before', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d);
    for (const params of [{ code: 'c', state: `${state}x` }, { error: 'access_denied', state }]) {
      const out = await completeSignIn(deps(), { url: url(params), cookieHeader });
      expect(out.kind, JSON.stringify(params)).toBe('refused');
    }
    expect(await completeSignIn(d, { url: url({ error: 'server_error', state }), cookieHeader })).toMatchObject({ kind: 'refused', reason: 'failed' });
  });

  it('sets no cookie but the transaction’s and the session’s, on any outcome (the privacy page lists them all)', async () => {
    const d = deps();
    const seen = new Set<string>();
    const { cookieHeader, state } = await started(d);
    seen.add(names(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).join());
    seen.add(names(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).join());
    seen.add(names(await completeSignIn(late(d), { url: url({ code: 'c', state }), cookieHeader })).join());
    seen.add(names(await completeSignIn(d, { url: url({ code: 'c', state: 'x' }), cookieHeader: undefined })).join());
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(timedOut());
    const slow = await started(d);
    seen.add(names(await completeSignIn(d, { url: url({ code: 'c', state: slow.state }), cookieHeader: slow.cookieHeader })).join());
    expect([...seen].sort()).toEqual([AUTH_COOKIE, `${AUTH_COOKIE},${SESSION_COOKIE}`]);
  });

  it('keeps the return rules: a return that is not a path on this site goes home', async () => {
    const d = deps();
    const { cookieHeader, state } = await started(d, '//evil.example.org/x');
    await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader });
    expect(await completeSignIn(d, { url: url({ code: 'c', state }), cookieHeader })).toMatchObject({ location: '/sign-in?fresh=1' });
    // Even a transaction sealed with an unsafe return (none of ours is) is read through the same rules.
    for (const back of ['https://evil.example.org/', '/\\evil.example.org', '/ok\nx']) {
      const tx = transactionSetCookie({ state: 'st', nonce: 'n', verifier: 'v', back }, key, NOW).split(';')[0]!;
      const d2 = deps();
      vi.mocked(d2.oidc.finishSignIn).mockRejectedValueOnce(timedOut());
      expect(await completeSignIn(d2, { url: url({ code: 'c', state: 'st' }), cookieHeader: tx }), back).toMatchObject({ location: '/sign-in?fresh=1' });
    }
  });

  it('logs the refusal as before, saying a fresh round was taken, and never the code or the state', async () => {
    const d = deps();
    vi.mocked(d.oidc.finishSignIn).mockRejectedValueOnce(timedOut());
    const { cookieHeader, state } = await started(d);
    await completeSignIn(d, { url: url({ code: 'SECRETCODE', state }), cookieHeader });
    const line = JSON.parse(d.lines.at(-1)!) as Record<string, unknown>;
    expect(line).toMatchObject({ level: 'warn', msg: 'sign-in refused', reason: 'failed', fresh_round: true });
    expect(d.lines.join('\n')).not.toContain('SECRETCODE');
    expect(d.lines.join('\n')).not.toContain(state);
  });
});

describe('beginSignIn: the fresh round', () => {
  it('carries the mark on to the profile’s origin when it starts there (S2)', async () => {
    const d = deps({ setup: { enabled: true, config: { ...cfg, redirectUri: 'https://canary.nwflmensa.us/auth/callback' } } });
    const out = await beginSignIn(d, { cookieHeader: undefined, back: '/news', again: true, fresh: true, host: 'nwflorida.us' });
    expect(out.kind === 'redirect' && out.location).toBe('https://canary.nwflmensa.us/sign-in?return=%2Fnews&again=1&fresh=1');
  });
});

describe('signOut', () => {
  /** What an answer leaves in the browser: the names, with "gone" for one it expires. */
  const left = (cookies: string[]) => cookies.map((c) => `${c.split('=')[0]}${/=; .*Max-Age=0;/.test(c) ? ' gone' : ''}`);
  const ENDED = [`${SESSION_COOKIE} gone`, `${AUTH_COOKIE} gone`, SIGNED_OUT_COOKIE];
  const expired = [`${SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`, `${AUTH_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`];

  it('expires our own cookies by name, drops the tokens, and ends the provider’s session, clearing no site data', async () => {
    const d = deps();
    const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
    d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
    const header = `${sessionSetCookie(session, key, NOW).split(';')[0]}; ${SIZE_COOKIE}=4; ${THEME_COOKIE}=dark`;
    const out = await signOut(d, { cookieHeader: header });
    // SIGNOUT: no Clear-Site-Data at all. "cookies" would clear the whole registered domain (the
    // provider's cookies, the reader's text size and theme); "cache" stalled the installed app's
    // navigation, and nothing members-only is ever stored (every such answer is private, no-store);
    // "storage" has nothing to clear (the site keeps nothing in the browser's storage).
    expect(out).not.toHaveProperty('clearSiteData');
    expect(left(out.cookies)).toEqual(ENDED);
    expect(d.tokens.get(session.sid, NOW)).toBeUndefined();
    expect(d.oidc.endSessionUrl).toHaveBeenCalledWith(cfg, { idToken: 'id-9' });
    expect(out.location).toBe('https://login.nwflorida.us/flows/-/cancel/?next=%2Fend');
  });

  it.each([
    ['offers no end-session endpoint', async (): Promise<URL | undefined> => undefined, 0],
    ['cannot be reached', async (): Promise<URL | undefined> => { throw new Error('down'); }, 1],
  ] as const)('when the provider %s, still takes the tokens and expires the cookies, and lands on /signed-out', async (_, end, warns) => {
    const d = deps();
    vi.mocked(d.oidc.endSessionUrl).mockImplementationOnce(end);
    const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
    d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
    const out = await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]! });
    expect(out.location).toBe('/signed-out');
    expect(left(out.cookies)).toEqual(ENDED);
    expect(d.tokens.get(session.sid, NOW)).toBeUndefined();
    expect(d.lines).toHaveLength(warns);
  });

  describe('goes through the provider’s cancel view on its way to end-session (SIGNOUT-A)', () => {
    // A realistic ID token: three base64url parts (dots, dashes, underscores), about 1 KB in all.
    const part = (n: number, seed: string) => Array.from({ length: n }, (_, i) => seed[i % seed.length]).join('');
    const idToken = `${part(36, 'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9')}.${part(700, 'eyJ-pc3_MiOi-Jod_HRwcz')}.${part(342, 'Sfl-KxwR_JSMeKK-F2QT4_fwpM')}`;
    const postLogout = 'https://nwflorida.us/signed-out?from=site&lang=en';
    const state = 'st-AbC_123-xyz';
    const endOf = () => {
      const end = new URL('https://login.nwflorida.us/application/o/nwfl-site/end-session/');
      end.searchParams.set('id_token_hint', idToken);
      end.searchParams.set('post_logout_redirect_uri', postLogout);
      end.searchParams.set('state', state);
      return end;
    };
    const signedOutVia = async () => {
      const d = deps();
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      d.tokens.put(session.sid, { access_token: 'a', id_token: idToken }, session.exp);
      vi.mocked(d.oidc.endSessionUrl).mockResolvedValueOnce(endOf());
      const out = await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]! });
      expect(d.oidc.endSessionUrl).toHaveBeenCalledWith(cfg, { idToken });
      expect(left(out.cookies)).toEqual(ENDED);
      return out.location;
    };

    it('sends the reader to the cancel view, on the end-session URL’s own origin', async () => {
      expect(idToken.length).toBeGreaterThan(1000);
      const location = new URL(await signedOutVia());
      expect(location.origin).toBe(endOf().origin);
      expect(location.pathname).toBe('/flows/-/cancel/');
      expect([...location.searchParams.keys()]).toEqual(['next']);
    });

    it('carries the end-session path and query as `next`, encoded once: one decode gives it back byte for byte', async () => {
      const location = await signedOutVia();
      const end = endOf();
      // One decode, as the cancel view's query parsing (Django's QueryDict) does it.
      const next = new URLSearchParams(location.split('?')[1]).get('next')!;
      expect(next).toBe(end.pathname + end.search);
      const ended = new URL(next, end.origin);
      expect(ended.href).toBe(end.href);
      expect(ended.searchParams.get('id_token_hint')).toBe(idToken);
      expect(ended.searchParams.get('post_logout_redirect_uri')).toBe(postLogout);
      expect(ended.searchParams.get('state')).toBe(state);
      // The token and state need no escaping, so they appear in the Location as they are, never re-escaped.
      expect(location).toContain(`id_token_hint%3D${idToken}%26`);
      expect(location).toContain(`state%3D${state}`);
      // The return address is escaped once by end-session's own query and once more as part of `next`: no further.
      expect(location).toContain(`post_logout_redirect_uri%3D${encodeURIComponent(encodeURIComponent(postLogout))}%26`);
      expect(location).not.toMatch(/%2525/);
    });

    it('keeps `next` relative: a single leading slash, never "//" or "/\\"', async () => {
      const next = new URL(await signedOutVia()).searchParams.get('next')!;
      expect(next[0]).toBe('/');
      expect(['/', '\\']).not.toContain(next[1]);
    });
  });

  it('kills the session at once: its cookie, kept and sent again, reads as nobody', async () => {
    const d = deps();
    const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
    d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
    const kept = sessionSetCookie(session, key, NOW).split(';')[0]!;
    expect(readSession(kept, key, NOW, d.tokens)).toBeDefined();
    await signOut(d, { cookieHeader: kept });
    expect(readSession(kept, key, NOW, d.tokens)).toBeUndefined();
    // Sign-in no longer takes it for a signed-in reader either.
    expect(await beginSignIn(d, { cookieHeader: kept, back: '/about' })).toMatchObject({ location: expect.stringMatching(/^https:\/\/login\.nwflorida\.us\//) });
  });

  // The provider takes no return address without an ID token, so the reader ends at the sign-in page, signed out there.
  describe('with no ID token held', () => {
    const END = new URL('https://login.nwflorida.us/application/o/nwfl-site/end-session/');
    const THERE = 'https://login.nwflorida.us/flows/-/cancel/?next=%2Fapplication%2Fo%2Fnwfl-site%2Fend-session%2F';
    const NOTHING_NOTED = [...ENDED.slice(0, 2), `${SIGNED_OUT_COOKIE} gone`];

    it.each([
      ['its tokens gone (the server restarted)', false, undefined],
      ['its tokens held without an ID token', true, undefined],
      ['its tokens held with an empty ID token', true, ''],
    ] as const)('%s: expires our cookies, drops the tokens, and asks for end-session with no ID token', async (_, held, idToken) => {
      const d = deps();
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      if (held) d.tokens.put(session.sid, { access_token: 'a', ...(idToken === undefined ? {} : { id_token: idToken }) }, session.exp);
      let heldAtEnd: unknown = 'not asked';
      vi.mocked(d.oidc.endSessionUrl).mockImplementationOnce(async () => {
        heldAtEnd = d.tokens.get(session.sid, NOW);
        return END;
      });
      const out = await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]! });
      expect(out.location).toBe(THERE);
      expect(left(out.cookies)).toEqual(NOTHING_NOTED);
      expect(heldAtEnd).toBeUndefined();
      expect(d.tokens.get(session.sid, NOW)).toBeUndefined();
      expect(d.oidc.endSessionUrl).toHaveBeenCalledExactlyOnceWith(cfg, {});
      // Nothing comes back from there, so /signed-out opened next says only what is known.
      expect(signedOutPage(d, { cookieHeader: jar(out.cookies), arriving: true, site: 'same-site' })).toEqual({ ended: false, cookies: [] });
    });

    it.each([
      ['no session cookie', undefined],
      ['a cookie that is not ours', `${SESSION_COOKIE}=v1.madeup`],
    ])('%s: the same way', async (_, cookieHeader) => {
      const d = deps();
      vi.mocked(d.oidc.endSessionUrl).mockResolvedValue(END);
      const out = await signOut(d, { cookieHeader });
      expect(out.location).toBe(THERE);
      expect(left(out.cookies)).toEqual(NOTHING_NOTED);
    });

    it('comes to the signed-out page directly when the provider offers no logout, or cannot be reached', async () => {
      const d = deps();
      const here = { location: '/signed-out', cookies: [...expired, `${SIGNED_OUT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`] };
      vi.mocked(d.oidc.endSessionUrl).mockResolvedValueOnce(undefined);
      expect(await signOut(d, { cookieHeader: undefined })).toEqual(here);
      vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(new Error('down'));
      expect(await signOut(d, { cookieHeader: undefined })).toEqual(here);
      expect(d.lines).toHaveLength(1);
    });
  });

  // What /signed-out may say: that the provider was asked too, only of a browser that was sent there by a
  // sign-out in the last minute and comes from there.
  describe('the signed-out page', () => {
    const asked = async (d: Deps) => {
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
      return jar((await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]! })).cookies);
    };

    // WebKit says same-origin of a way back that was redirects only.
    it.each(['same-site', 'cross-site', 'same-origin', undefined])('back from the provider (Sec-Fetch-Site %s): ended, and still so when opened again; Sign out then stays here', async (site) => {
      const d = deps();
      const first = signedOutPage(d, { cookieHeader: await asked(d), arriving: true, site });
      expect(first).toMatchObject({ ended: true });
      expect(left(first.cookies)).toEqual([SIGNED_OUT_COOKIE]);
      expect(first.cookies[0]).toContain('; Max-Age=60; ');
      const cookieHeader = jar(first.cookies);
      expect(signedOutPage(d, { cookieHeader, arriving: true, site: 'none' })).toEqual({ ended: true, cookies: [] });
      expect(await signOut(d, { cookieHeader })).toEqual({ location: '/signed-out', cookies: expired });
      expect(d.oidc.endSessionUrl).toHaveBeenCalledTimes(1);
    });

    it('signed in again since, and its tokens gone: the ending before does not count for this session', async () => {
      const d = deps();
      const ended = jar(signedOutPage(d, { cookieHeader: await asked(d), arriving: true, site: 'same-site' }).cookies);
      const since = sessionSetCookie(newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW), key, NOW).split(';')[0]!;
      const out = await signOut(d, { cookieHeader: `${ended}; ${since}` });
      expect(left(out.cookies)).toEqual([...ENDED.slice(0, 2), `${SIGNED_OUT_COOKIE} gone`]);
    });

    // Back, a reload, or the text-size form of a /signed-out already open: the browser says the same of them as of a way back.
    it.each(['same-site', 'cross-site', 'same-origin', undefined])('shown again while the provider is still being asked (Sec-Fetch-Site %s): not known to have ended', async (site) => {
      const d = deps();
      const cookieHeader = await asked(d);
      expect(signedOutPage(d, { cookieHeader, arriving: false, site })).toEqual({ ended: false, cookies: [] });
      expect(signedOutPage(d, { cookieHeader, arriving: true, site })).toMatchObject({ ended: true });
    });

    it('typed, or from a bookmark, after a sign-out: not known to have ended', async () => {
      const d = deps();
      expect(signedOutPage(d, { cookieHeader: await asked(d), arriving: true, site: 'none' })).toMatchObject({ ended: false, cookies: [] });
    });

    it('when the provider could not be reached: not ended, and the next request says the same', async () => {
      const d = deps();
      vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(new Error('down'));
      const cookieHeader = await asked(d);
      expect(signedOutPage(d, { cookieHeader, arriving: true, site: 'same-site' })).toMatchObject({ ended: false, cookies: [] });
      expect((await signOut(d, { cookieHeader })).location).toBe('/signed-out');
      expect(d.lines).toHaveLength(1);
    });

    it('a new sign-in, as it starts and as it completes, ends what the sign-out before said', async () => {
      const d = deps();
      const gone = `${SIGNED_OUT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly; Secure`;
      const before = jar(signedOutPage(d, { cookieHeader: await asked(d), arriving: true, site: 'same-site' }).cookies);
      const begun = await beginSignIn(d, { cookieHeader: before, back: '/about' });
      if (begun.kind !== 'redirect') throw new Error(begun.kind);
      expect(begun.cookies.at(-1)).toBe(gone);
      // Another tab signed out in between, so the browser has one again.
      const url = new URL('https://nwflorida.us/auth/callback?code=c&state=state-1');
      const done = await completeSignIn(d, { url, cookieHeader: `${jar(begun.cookies)}; ${before}` });
      expect(done).toMatchObject({ kind: 'redirect', location: '/about' });
      expect(done.kind === 'redirect' && left(done.cookies)).toEqual([`${AUTH_COOKIE} gone`, `${SIGNED_OUT_COOKIE} gone`, SESSION_COOKIE]);
    });

    // Signed out in one tab while a sign-in was open in another, which then comes back.
    describe('a sign-in that comes back from the provider and is refused here', () => {
      const refused = async (query: string, over: Partial<Deps> = {}) => {
        const d = deps(over);
        const before = jar(signedOutPage(d, { cookieHeader: await asked(d), arriving: true, site: 'same-site' }).cookies);
        expect(signedOutPage(d, { cookieHeader: before, arriving: false, site: 'none' }).ended).toBe(true);
        // Somebody else has come in since.
        if (over.tokens) d.tokens.put('other', { access_token: 'b' }, NOW + 600, { person: 'other', now: NOW });
        const tx = transactionSetCookie({ state: 's', nonce: 'n', verifier: 'v', back: '/about' }, key, NOW).split(';')[0]!;
        const out = await completeSignIn(d, { url: new URL(`https://nwflorida.us/auth/callback${query}`), cookieHeader: over.oidc || over.tokens ? `${tx}; ${before}` : before });
        return { kind: out.kind, gone: left('cookies' in out ? (out.cookies ?? []) : []).includes(`${SIGNED_OUT_COOKIE} gone`) };
      };

      it.each([
        ['its cookie taken by the sign-out', '?code=c&state=s'],
        ['the provider said no', '?error=access_denied&state=s'],
      ])('%s: ends what the sign-out said', async (_, query) => {
        expect(await refused(query)).toEqual({ kind: 'refused', gone: true });
      });

      it('no room for one more session, or the provider’s answer lost on the way: the same', async () => {
        const tokens = new TokenStore<{ access_token: string }>(1);
        expect(await refused('?code=c&state=s', { tokens: tokens as unknown as Deps['tokens'] })).toEqual({ kind: 'unavailable', gone: true });
        const oidc = { ...deps().oidc, finishSignIn: vi.fn(async () => Promise.reject(Object.assign(new Error('x'), { code: 'ECONNRESET' }))) };
        expect(await refused('?code=c&state=s', { oidc })).toEqual({ kind: 'redirect', gone: true });
      });

      it('the address opened with nothing from the provider: takes nothing away', async () => {
        expect(await refused('')).toEqual({ kind: 'refused', gone: false });
        expect(await refused('?state=s')).toEqual({ kind: 'refused', gone: false });
      });
    });

    it('with no cookie, a made-up one, or the session cookie in its place: not ended', async () => {
      const d = deps();
      const real = await asked(d);
      for (const cookieHeader of [undefined, `${SIGNED_OUT_COOKIE}=v1.madeup`, real.replace(SIGNED_OUT_COOKIE, SESSION_COOKIE)]) {
        expect(signedOutPage(d, { cookieHeader, arriving: true, site: 'same-site' }), String(cookieHeader)).toMatchObject({ ended: false });
      }
    });
  });

  describe('with an ID token', () => {
    it('with an ID token, the tokens are gone before end-session is asked for, too', async () => {
      const d = deps();
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
      let heldAtEnd: unknown = 'not asked';
      vi.mocked(d.oidc.endSessionUrl).mockImplementationOnce(async () => {
        heldAtEnd = d.tokens.get(session.sid, NOW);
        return new URL('https://login.nwflorida.us/end');
      });
      const out = await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]! });
      expect(heldAtEnd).toBeUndefined();
      expect(left(out.cookies)).toEqual(ENDED);
    });
  });

  // The signed-out page's button, "Sign out of the sign-in page too".
  describe('asked to sign out of the sign-in page too', () => {
    const BARE = 'https://login.nwflorida.us/flows/-/cancel/?next=%2Fapplication%2Fo%2Fsite%2Fend-session%2F';
    /** The provider as it is: with a token, the token goes along; without one, its bare address. */
    const provider = (over: Partial<Deps> = {}) => {
      const d = deps(over);
      vi.mocked(d.oidc.endSessionUrl).mockImplementation(async (_cfg, { idToken }) => new URL(idToken ? `https://login.nwflorida.us/end?id_token_hint=${idToken}` : 'https://login.nwflorida.us/application/o/site/end-session/'));
      return d;
    };
    const signedIn = (d: Deps) => {
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      d.tokens.put(session.sid, { access_token: 'a', id_token: 'id-9' }, session.exp);
      return sessionSetCookie(session, key, NOW).split(';')[0]!;
    };

    it('with no session here: through the cancel view to end-session, no token, no return address, and nothing noted of a way back', async () => {
      const d = provider();
      const out = await signOut(d, { cookieHeader: undefined, signInPage: true });
      expect(out.location).toBe(BARE);
      expect(left(out.cookies)).toEqual([...ENDED.slice(0, 2), `${SIGNED_OUT_COOKIE} gone`]);
      expect(d.oidc.endSessionUrl).toHaveBeenCalledExactlyOnceWith(cfg, {});
      expect(signedOutPage(d, { cookieHeader: jar(out.cookies), arriving: true, site: 'same-site' })).toMatchObject({ ended: false });
    });

    it('with a session here, from a sign-in in another tab: ends as by any Sign out, with its token and the way back', async () => {
      const d = provider();
      const cookieHeader = signedIn(d);
      const out = await signOut(d, { cookieHeader, signInPage: true });
      expect(out.location).toBe(`https://login.nwflorida.us/flows/-/cancel/?next=${encodeURIComponent('/end?id_token_hint=id-9')}`);
      expect(left(out.cookies)).toEqual(ENDED);
      expect(readSession(cookieHeader, key, NOW, d.tokens)).toBeUndefined();
      expect(signedOutPage(d, { cookieHeader: jar(out.cookies), arriving: true, site: 'same-site' })).toMatchObject({ ended: true });
    });

    it('with a session whose ID token is not held: its cookies go, and the reader goes on to the sign-in page', async () => {
      const d = provider();
      const session = newSession({ sub: 'u', groups: ['nwfl-members'] }, NOW);
      const out = await signOut(d, { cookieHeader: sessionSetCookie(session, key, NOW).split(';')[0]!, signInPage: true });
      expect(out.location).toBe(BARE);
      expect(left(out.cookies)).toEqual([...ENDED.slice(0, 2), `${SIGNED_OUT_COOKIE} gone`]);
    });

    it('after a Sign out that could not reach the provider: asks it anew, within the minute too', async () => {
      const d = provider();
      vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(new Error('down'));
      const first = await signOut(d, { cookieHeader: signedIn(d) });
      expect(first.location).toBe('/signed-out');
      expect((await signOut(d, { cookieHeader: jar(first.cookies), signInPage: true })).location).toBe(BARE);
    });

    it('does as it says even when a sign-out just now is known to have ended', async () => {
      const d = provider();
      const out = await signOut(d, { cookieHeader: signedIn(d) });
      const ended = jar(signedOutPage(d, { cookieHeader: jar(out.cookies), arriving: true, site: 'same-site' }).cookies);
      expect((await signOut(d, { cookieHeader: ended, signInPage: true })).location).toBe(BARE);
    });

    it('leads to the cancel view alone when the provider names no end-session address or cannot be reached', async () => {
      const d = deps();
      const alone = 'https://login.nwflorida.us/flows/-/cancel/';
      vi.mocked(d.oidc.endSessionUrl).mockResolvedValueOnce(undefined);
      expect((await signOut(d, { cookieHeader: undefined, signInPage: true })).location).toBe(alone);
      vi.mocked(d.oidc.endSessionUrl).mockRejectedValueOnce(new Error('down'));
      expect((await signOut(d, { cookieHeader: undefined, signInPage: true })).location).toBe(alone);
      expect(d.lines).toHaveLength(1);
    });

    it('stays here with sign-in off', async () => {
      const d = deps({ key: undefined, setup: { enabled: false, reason: 'x' } });
      expect((await signOut(d, { cookieHeader: undefined, signInPage: true })).location).toBe('/signed-out');
    });
  });

  describe('one answer for every request', () => {
    /** A provider that takes its time, and answers each token with an address of its own. */
    const slowly = (over: Partial<Deps> = {}) => {
      const clock = { now: NOW };
      const d = deps({ now: () => clock.now, ...over });
      vi.mocked(d.oidc.endSessionUrl).mockImplementation(async (_cfg, { idToken }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return new URL(`https://login.nwflorida.us/end?id_token_hint=${idToken ?? 'id-of-nobody'}`);
      });
      const signedIn = (sub: string) => {
        const session = newSession({ sub, groups: ['nwfl-members'] }, clock.now);
        d.tokens.put(session.sid, { access_token: 'a', id_token: `id-of-${sub}` }, session.exp);
        return sessionSetCookie(session, key, clock.now).split(';')[0]!;
      };
      return { d, clock, signedIn };
    };
    const toEnd = (sub: string) => `https://login.nwflorida.us/flows/-/cancel/?next=${encodeURIComponent(`/end?id_token_hint=id-of-${sub}`)}`;

    it('two at once get the same answer, and the provider’s address is asked for once', async () => {
      const { d, signedIn } = slowly();
      const cookieHeader = signedIn('u');
      const [one, two] = await Promise.all([signOut(d, { cookieHeader }), signOut(d, { cookieHeader })]);
      expect([one.location, two.location]).toEqual([toEnd('u'), toEnd('u')]);
      expect([left(one.cookies), left(two.cookies)]).toEqual([ENDED, ENDED]);
      expect(d.oidc.endSessionUrl).toHaveBeenCalledTimes(1);
    });

    // The browser may have taken the first answer's cookies already, or not yet.
    it.each(['sends the session cookie', 'has taken the first answer’s cookies'])('up to 60 seconds later, by a browser that %s: the same answer, then the way with no token', async (which) => {
      const { d, clock, signedIn } = slowly();
      const cookieHeader = signedIn('u');
      const first = await signOut(d, { cookieHeader });
      const sent = which.startsWith('sends') ? cookieHeader : jar(first.cookies);
      for (const after of [0, 1, 59]) {
        clock.now = NOW + after;
        const again = await signOut(d, { cookieHeader: sent });
        expect(again.location, `${after} s`).toBe(toEnd('u'));
        expect(left(again.cookies), `${after} s`).toEqual(ENDED);
      }
      expect(d.oidc.endSessionUrl).toHaveBeenCalledTimes(1);
      for (const after of [60, 61, 3600]) {
        clock.now = NOW + after;
        expect((await signOut(d, { cookieHeader: sent })).location, `${after} s`).toBe(toEnd('nobody'));
      }
    });

    it('gives a session its own answer only: another one’s, a made-up one and none at all never get it', async () => {
      const { d, signedIn } = slowly();
      const [a, b] = [signedIn('a'), signedIn('b')];
      const first = await signOut(d, { cookieHeader: a });
      expect((await signOut(d, { cookieHeader: b })).location).toBe(toEnd('b'));
      for (const cookieHeader of [undefined, '', `${SESSION_COOKIE}=v1.madeup`, `${SIGNED_OUT_COOKIE}=v1.madeup`, a.replace(SESSION_COOKIE, SIGNED_OUT_COOKIE), jar(first.cookies).replace(SIGNED_OUT_COOKIE, SESSION_COOKIE)]) {
        expect((await signOut(d, { cookieHeader })).location, String(cookieHeader)).toBe(toEnd('nobody'));
      }
    });

    it('signs out the session of now, not the one before, whose answer the browser may still hold', async () => {
      const { d, signedIn } = slowly();
      const before = await signOut(d, { cookieHeader: signedIn('before') });
      const both = `${jar(before.cookies)}; ${signedIn('now')}`;
      expect((await signOut(d, { cookieHeader: both })).location).toBe(toEnd('now'));
    });

    it('opens nothing: neither cookie reads as signed in, and no line holds the address or the token', async () => {
      const { d, signedIn } = slowly();
      const cookieHeader = signedIn('u');
      const { cookies } = await signOut(d, { cookieHeader });
      await signOut(d, { cookieHeader });
      for (const sent of [cookieHeader, jar(cookies)]) expect(readSession(sent, key, NOW, d.tokens)).toBeUndefined();
      expect(jar(cookies)).not.toContain('id-of-u');
      expect(d.lines).toEqual([]);
    });

    it('the same when the provider cannot be reached: the signed-out page, said once in the log', async () => {
      const { d, signedIn } = slowly();
      vi.mocked(d.oidc.endSessionUrl).mockRejectedValue(new Error('down'));
      const cookieHeader = signedIn('u');
      for (let i = 0; i < 3; i++) expect((await signOut(d, { cookieHeader })).location).toBe('/signed-out');
      expect(d.lines).toHaveLength(1);
    });
  });

  it('comes to the signed-out page directly when sign-in is not set up', async () => {
    const out = await signOut(deps({ key: undefined, setup: { enabled: false, reason: 'x' } }), { cookieHeader: undefined });
    expect(out).toEqual({ location: '/signed-out', cookies: expired });
  });
});

describe('ConsumedStates (server-side, bounded)', () => {
  it('remembers a used state until its transaction could no longer be used anyway', () => {
    const used = new ConsumedStates(2);
    used.add('s1', NOW + 600);
    expect(used.has('s1', NOW + 599)).toBe(true);
    expect(used.has('s1', NOW + 600)).toBe(false);
    used.add('s2', NOW + 600);
    used.add('s3', NOW + 600);
    used.add('s4', NOW + 600);
    expect(used.has('s2', NOW)).toBe(false);
    expect(used.has('s4', NOW)).toBe(true);
  });
});

describe('depsFromEnv', () => {
  it('reads the settings and the key from the environment, with the real OIDC client', () => {
    const d = depsFromEnv({
      OIDC_ISSUER: 'https://login.nwflorida.us/application/o/nwfl-site/',
      OIDC_CLIENT_ID: 'nwfl-site',
      OIDC_CLIENT_SECRET: 'x',
      OIDC_REDIRECT_URI: 'https://nwflorida.us/auth/callback',
      OIDC_POST_LOGOUT_REDIRECT_URI: 'https://nwflorida.us/signed-out',
      SESSION_KEY: key.toString('base64'),
    });
    expect(d.setup.enabled).toBe(true);
    expect(d.key?.equals(key)).toBe(true);
    expect(Math.abs(d.now() - Date.now() / 1000)).toBeLessThan(2);
    expect(typeof d.oidc.startSignIn).toBe('function');
  });

  it('logs a malformed key and runs without one, so sign-in is unavailable rather than broken', () => {
    const lines: string[] = [];
    const d = depsFromEnv({ SESSION_KEY: 'short' }, (line) => lines.push(line));
    expect(d.key).toBeUndefined();
    expect(lines.join()).toContain('SESSION_KEY must be 32 bytes');
  });
});
