// Sign-in, the callback and sign-out (W4), as plain steps the pages call. The
// callback takes a transaction only from this browser's own cookie, matches its
// state exactly, uses it once, within ten minutes, and has openid-client check
// the nonce. A refusal is told to the reader in plain words; what the provider
// said is never repeated, and only its error code (from the OAuth vocabulary) is logged. SIGNIN-SLOW: a refusal another
// round may mend (used, or a slow or broken path to the provider), with a current transaction, starts one fresh sign-in first,
// marked in its own transaction so it is never taken twice running.
import { timingSafeEqual } from 'node:crypto';
import { readCookie } from '../../../server/cookies.mjs';
import { readPath } from '../../../server/path.mjs';
import { safeBack } from '../../../server/prefs.mjs';
import {
  AUTH_COOKIE,
  SESSION_COOKIE,
  SIGNED_OUT_COOKIE,
  type Session,
  type SignedOutMark,
  TRANSACTION_SECONDS,
  type Transaction,
  clearCookie,
  newSession,
  openTransaction,
  readSession,
  readSignedOut,
  sessionKey,
  sessionSetCookie,
  sessionSid,
  signedOutSetCookie,
  transactionSetCookie,
} from '../../../server/session.mjs';
import { authConfig, type AuthConfig, type AuthSetup } from '../../../server/auth-config.mjs';
import { logEntry } from '../../../server/log.mjs';
import { PUBLIC_HOSTS } from '../../../server/public-hosts.mjs';
import { TokenStore, sharedTokenStore } from '../../../server/token-store.mjs';
import { redactText } from '../redact';
import * as realOidc from './oidc';
import type { Tokens } from './oidc';
import { type Answer, SAME_ANSWER_SECONDS, SignOutAnswers } from './sign-out-answers';

export type Refusal = 'expired' | 'mismatch' | 'used' | 'cancelled' | 'failed';

export const REFUSALS: Record<Refusal, string> = {
  expired: 'This sign-in took more than ten minutes, or was started in another window. Please start again.',
  mismatch: 'This sign-in does not match the one started in this browser. Please start again.',
  used: 'This sign-in has already been used. Please start again.',
  cancelled: 'Sign-in was cancelled. You can start again whenever you like.',
  failed: 'Something went wrong while signing you in. Please start again, and ask for help if it happens again.',
};

export type Outcome =
  /**
   * session: the one a completed sign-in has just opened (W-SIGNUP D3: the callback picks the first stop by it).
   * cache: the response's Cache-Control, when the redirect must never be stored (S2: to the profile's origin).
   */
  | { kind: 'redirect'; location: string; cookies: string[]; session?: Session; cache?: string }
  | { kind: 'refused'; reason: Refusal; cookies: string[] }
  | { kind: 'unavailable'; cookies?: string[] };

/** States already used, until their transaction would have expired anyway. */
export class ConsumedStates {
  readonly #until = new Map<string, number>();
  constructor(private readonly cap = 10_000) {}
  add(state: string, until: number): void {
    if (this.#until.size >= this.cap) this.#until.delete(this.#until.keys().next().value as string);
    this.#until.set(state, until);
  }
  has(state: string, now: number): boolean {
    return (this.#until.get(state) ?? 0) > now;
  }
}

export interface Deps {
  setup: AuthSetup;
  key: Buffer | undefined;
  /** Seconds. */
  now: () => number;
  oidc: Pick<typeof realOidc, 'startSignIn' | 'finishSignIn' | 'endSessionUrl'>;
  tokens: TokenStore<Tokens>;
  consumed: ConsumedStates;
  signedOut: SignOutAnswers;
  log: (line: string) => void;
}

// LG-N3: stamped (time, service, the request's trace id). LOGPATH-MASK: an error by providerError, never its text.
const log = (d: Deps, level: string, msg: string, extra: Record<string, unknown> = {}) => d.log(logEntry({ level, msg, ...extra }));

/** The OAuth 2.0 and OIDC error codes (RFC 6749 4.1.2.1 and 5.2, RFC 6750 3.1, RFC 7009 2.2.1, OIDC Core 3.1.2.6). */
const OAUTH_ERRORS = new Set([
  'invalid_request', 'unauthorized_client', 'access_denied', 'unsupported_response_type', 'invalid_scope', 'server_error',
  'temporarily_unavailable', 'invalid_client', 'invalid_grant', 'unsupported_grant_type', 'invalid_token', 'insufficient_scope',
  'unsupported_token_type', 'interaction_required', 'login_required', 'account_selection_required', 'consent_required',
  'invalid_request_uri', 'invalid_request_object', 'request_not_supported', 'request_uri_not_supported', 'registration_not_supported',
]);

/** A provider's error code as it may be logged: one of the vocabulary, else "other". */
export const oauthError = (code: string): string => (OAUTH_ERRORS.has(code) ? code : 'other');

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * LOGPATH-MASK: what a failed call to the provider is logged as. The error's class name and a library or
 * network code (bounded identifiers), the ID token claim a check failed on, the provider's error code by
 * the vocabulary (the outermost one; a 401's from its challenge), and the length of its error_description,
 * read along the error's causes as passing() reads them, through the library's own errors only. Never the
 * error's text, the description or a URL from the response: any of them can hold a name.
 */
export function providerError(err: unknown): Record<string, string | number> {
  const fields: Record<string, string | number> = {
    err: err instanceof Error ? (IDENTIFIER.test(err.name) ? err.name : 'Error') : 'NonError',
  };
  const setError = (error: string, description: unknown) => {
    fields['error'] = oauthError(error);
    if (typeof description === 'string') fields['error_description_len'] = description.length;
  };
  let e = err;
  for (let depth = 0; depth < CAUSE_DEPTH && typeof e === 'object' && e !== null; depth++) {
    const { code, error, error_description: description, cause } = e as { code?: unknown; error?: unknown; error_description?: unknown; cause?: unknown };
    // Only the library's own errors are read: a cause that is no Error is what the provider sent (a
    // ResponseBodyError's body), and its fields (a code, a claim) are the provider's text.
    if (!(e instanceof Error)) break;
    if (fields['code'] === undefined && typeof code === 'string' && IDENTIFIER.test(code)) fields['code'] = code;
    // oauth4webapi's OperationProcessingError names the ID token claim a check failed on (nonce, iss, aud,
    // exp...) in its own cause: a protocol name, never a value.
    if (fields['claim'] === undefined && e.name === 'OperationProcessingError' && typeof cause === 'object' && cause !== null) {
      const { claim } = cause as { claim?: unknown };
      if (typeof claim === 'string' && /^[a-z][a-z_]{0,31}$/.test(claim)) fields['claim'] = claim;
    }
    if (fields['error'] === undefined && typeof error === 'string') {
      setError(error, description);
    }
    // A 401's WWW-Authenticate challenge (WWWAuthenticateChallengeError): its first challenge's parameters.
    if (fields['error'] === undefined && e.name === 'WWWAuthenticateChallengeError' && Array.isArray(cause)) {
      const parameters = (cause[0] as { parameters?: Record<string, unknown> } | undefined)?.parameters;
      if (typeof parameters?.['error'] === 'string') setError(parameters['error'], parameters['error_description']);
    }
    e = cause;
  }
  return fields;
}

const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

const OURS = new Set(PUBLIC_HOSTS.map((h) => h.hostname));

/**
 * S2: where sign-in starts when the reader asked for /sign-in on another host. The session cookie is
 * host-only on the callback's origin, so sign-in starts there. In production that is the SITE_ORIGIN
 * profile's origin, and every other Host goes there: one of ours, an unlisted one, one with a
 * trailing dot, or none. Outside production only our listed hosts go to the callback's origin, and
 * a local run (localhost, any host not ours) signs in where it is, as does a callback that is not a
 * URL. undefined on the home host itself. Only that origin, a fixed path and a sanitised return go
 * in: never an open redirect.
 */
function signInElsewhere(config: AuthConfig, host: string | null | undefined, to: string, again: boolean, fresh: boolean): string | undefined {
  const asked = host?.trim().toLowerCase() ?? '';
  const name = /^[a-z0-9.-]+(:\d{1,5})?$/.test(asked) ? asked.split(':')[0] : undefined;
  let home: URL;
  try {
    home = new URL(config.siteOrigin ?? config.redirectUri);
  } catch {
    return undefined;
  }
  if (name === home.hostname) return undefined;
  if (config.siteOrigin === undefined && (name === undefined || !OURS.has(name))) return undefined;
  const params = new URLSearchParams();
  if (to !== '/') params.set('return', to);
  if (again) params.set('again', '1');
  if (fresh) params.set('fresh', '1');
  const query = params.toString();
  return `${home.origin}/sign-in${query ? `?${query}` : ''}`;
}

/** The most characters a return address may take in the transaction cookie. */
const RETURN_MAX = 1024;

/** A return address by its length as the cookie holds it (JSON), not as it was asked for: Home for one too long. */
const thatFits = (to: string): string => (JSON.stringify(to).length - 2 > RETURN_MAX ? '/' : to);

/** The pages of signing in and out: nothing to come back to once signed in. */
const SIGN_PAGES = ['/sign-in', '/sign-out', '/signed-out', '/auth'];

/**
 * SIGNIN-RETURN: where sign-in returns to. The header's link names the page it is on; from "You're signed out"
 * (or any page above, however its URL spells it) that is home, or the reader would be back on that page, signed in.
 */
function signInBack(back: string | null | undefined): string {
  const to = safeBack(back);
  const route = (readPath(to.replace(/\?.*$/, ''))?.address ?? '/').toLowerCase();
  return SIGN_PAGES.some((page) => route === page || route.startsWith(`${page}/`)) ? '/' : to;
}

/** A new sign-in ends what a sign-out in the last minute said; nothing for a browser that carries no such cookie. */
const sinceSignedOut = (cookieHeader: string | null | undefined): string[] =>
  readCookie(cookieHeader, SIGNED_OUT_COOKIE) === undefined ? [] : [clearCookie(SIGNED_OUT_COOKIE)];

/**
 * `again`: a fresh sign-in even for someone signed in, for a new token ("Sign in again" on /news, A14).
 * `host`: the Host the reader asked for (S2): on another host (signInElsewhere), sign-in starts on the profile's.
 * `fresh`: the sign-in a refused callback started in its place (SIGNIN-SLOW, /sign-in?fresh=1), marked in
 * its transaction so its own callback never starts another. A reader may send it: it only gives up a round.
 */
export async function beginSignIn(
  d: Deps,
  {
    cookieHeader,
    back,
    again = false,
    fresh = false,
    host,
  }: { cookieHeader: string | null | undefined; back: string | null | undefined; again?: boolean; fresh?: boolean; host?: string | null | undefined },
): Promise<Outcome> {
  const now = d.now();
  if (!d.setup.enabled || !d.key) {
    log(d, 'error', 'sign-in is not set up', { reason: d.setup.enabled ? 'SESSION_KEY is not set' : d.setup.reason });
    return { kind: 'unavailable' };
  }
  const to = thatFits(signInBack(back));
  const elsewhere = signInElsewhere(d.setup.config, host, to, again, fresh);
  if (elsewhere) return { kind: 'redirect', location: elsewhere, cookies: [], cache: 'private, no-store' };
  if (!again && readSession(cookieHeader, d.key, now, d.tokens)) return { kind: 'redirect', location: to, cookies: [] };
  try {
    const start = await d.oidc.startSignIn(d.setup.config);
    const tx = { state: start.state, nonce: start.nonce, verifier: start.verifier, back: to, ...(fresh && { fresh: true as const }), ...(again && { again: true as const }) };
    return { kind: 'redirect', location: start.location.href, cookies: [transactionSetCookie(tx, d.key, now), ...sinceSignedOut(cookieHeader)] };
  } catch (error) {
    log(d, 'error', 'the sign-in provider could not be reached', providerError(error));
    return { kind: 'unavailable' };
  }
}

/** The error codes of a path to the provider that stalled or broke: openid-client's timeout and abort, Node's and undici's network codes. */
const PASSING_CODES = /^(OAUTH_TIMEOUT|OAUTH_ABORT|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+)$/;
/** A fetch cut by its timeout or an abort, as openid-client meets it when the body stalls after the headers. */
const PASSING_NAMES = /^(TimeoutError|AbortError)$/;
/** openid-client 6.8.8's own chain for a socket closed mid-body is four deep: ClientError, OperationProcessingError, TypeError, SocketError. */
const CAUSE_DEPTH = 4;

/** An edge's 5xx body is read this far and this long, no further: an OAuth error object is short. */
const BODY_MAX_BYTES = 16_384;
const BODY_MAX_MS = 500;

/**
 * Whether a 5xx body is an OAuth error object (a string `error`: invalid_grant, the code was refused, not
 * lost on the way). openid-client 6.8.8 leaves a 5xx body unread, so it is read here, bounded. Anything
 * else (a page, nothing, Cloudflare's JSON error with its numeric error_code, a body too long or too slow)
 * is an edge's, not the provider's.
 */
async function oauthErrorBody(res: Response): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), BODY_MAX_MS);
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    if (!res.body) return false;
    reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    for (let size = 0; ; ) {
      const next = await Promise.race([reader.read(), late]);
      if (next === 'late') return false;
      if (next.done) break;
      size += next.value.byteLength;
      if (size > BODY_MAX_BYTES) return false;
      chunks.push(next.value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'string';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    reader?.cancel().catch(() => {});
  }
}

/**
 * SIGNIN-SLOW: a failure on the way to the provider that another round may well not meet: a timeout (the
 * body's too), a broken connection, or a 5xx whose body is not an OAuth error object (an edge in between,
 * whatever its body: Cloudflare's 52x and 530 answer JSON too). Read along the error's causes, four deep.
 * A refusal the provider gave, a token that failed its checks, or a bug is not one.
 */
export async function passing(err: unknown): Promise<boolean> {
  let e = err;
  for (let depth = 0; depth < CAUSE_DEPTH && typeof e === 'object' && e !== null; depth++) {
    const { code, name, status, cause, error } = e as { code?: unknown; name?: unknown; status?: unknown; cause?: unknown; error?: unknown };
    if (typeof code === 'string' && PASSING_CODES.test(code)) return true;
    if (typeof name === 'string' && PASSING_NAMES.test(name)) return true;
    if (typeof status === 'number' && status >= 500 && status <= 599) {
      if (typeof error === 'string') return false;
      return !(e instanceof Response && (await oauthErrorBody(e)));
    }
    e = cause;
  }
  return false;
}

/**
 * The tokens with the time their access token expires (A14: the site forwards it only while it has time to live).
 * No expires_in, or a nonsense one, gives no expires_at: it is then never forwarded.
 */
function withExpiry(tokens: Tokens, now: number): Tokens {
  const life = tokens.expires_in;
  return typeof life === 'number' && Number.isFinite(life) && life > 0 ? { ...tokens, expires_at: now + life } : tokens;
}

export async function completeSignIn(d: Deps, { url, cookieHeader }: { url: URL; cookieHeader: string | null | undefined }): Promise<Outcome> {
  if (!d.setup.enabled || !d.key) return { kind: 'unavailable' };
  const now = d.now();
  // Back from the provider, whatever becomes of the sign-in here: what a sign-out said before no longer holds. The bare address, with nothing from the provider, changes nothing.
  const since = url.searchParams.has('code') || url.searchParams.has('error') ? sinceSignedOut(cookieHeader) : [];
  const cookies = [clearCookie(AUTH_COOKIE), ...since];
  const refuse = (reason: Refusal, extra: Record<string, unknown> = {}): Outcome => {
    log(d, 'warn', 'sign-in refused', { reason, ...extra });
    return { kind: 'refused', reason, cookies };
  };
  const error = url.searchParams.get('error');
  /**
   * SIGNIN-SLOW: one fresh sign-in instead of the refusal, back to the reader's page (by the return rules)
   * and asking again if they had, marked fresh=1 so beginSignIn seals the mark into its transaction. Never
   * for a transaction that was itself the fresh round, nor when the provider sent an error (a cancel).
   */
  const afresh = (reason: Refusal, tx: Transaction, extra: Record<string, unknown> = {}): Outcome => {
    if (tx.fresh === true || error !== null) return refuse(reason, extra);
    log(d, 'warn', 'sign-in refused', { reason, ...extra, fresh_round: true });
    const to = safeBack(tx.back);
    const params = new URLSearchParams();
    if (to !== '/') params.set('return', to);
    if (tx.again === true) params.set('again', '1');
    params.set('fresh', '1');
    return { kind: 'redirect', location: `/sign-in?${params}`, cookies };
  };
  // No current transaction (none, older than ten minutes, dated ahead, or not ours): the page, never a
  // round, exactly as before SIGNIN-SLOW. A browser that keeps no cookie of ours, or replays an old one,
  // would otherwise go round for ever; and the state below is checked before anything else.
  const tx = openTransaction(cookieHeader, d.key, now);
  if (!tx) return refuse('expired');
  const state = url.searchParams.get('state') ?? '';
  if (!sameText(state, tx.state)) return refuse('mismatch');
  if (d.consumed.has(state, now)) return afresh('used', tx);
  d.consumed.add(state, tx.at + TRANSACTION_SECONDS);
  if (error !== null) {
    return refuse(error === 'access_denied' ? 'cancelled' : 'failed', { error: oauthError(error) });
  }
  try {
    const signedIn = await d.oidc.finishSignIn(d.setup.config, url, tx);
    const session = newSession(signedIn.claims, now, d.setup.config.groupPrefix);
    // A session this sign-in replaces (signing in again) ends here, its record with it.
    const replaced = readSession(cookieHeader, d.key, now, d.tokens);
    if (replaced) d.tokens.take(replaced.sid, now);
    if (!d.tokens.put(session.sid, withExpiry(signedIn.tokens, now), session.exp, { person: session.sub, now })) {
      // No room. Nobody else's sign-in is ended for this one.
      log(d, 'error', 'sign-in refused', { reason: 'full' });
      return { kind: 'unavailable', ...(since.length > 0 && { cookies: since }) };
    }
    log(d, 'info', 'signed in', { officer: session.officer, member: session.member });
    return { kind: 'redirect', location: tx.back, cookies: [...cookies, sessionSetCookie(session, d.key, now)], session };
  } catch (err) {
    // Never the same code again (it is single-use): a passing failure starts afresh, with a new one.
    const extra = providerError(err);
    return (await passing(err)) ? afresh('failed', tx, extra) : refuse('failed', extra);
  }
}

/** Where sign-out sends the reader, with the cookies it expires. */
export interface SignedOut {
  location: string;
  cookies: string[];
}

/**
 * Sign out: our own cookies expire by name, the tokens go, and the reader goes
 * through the provider's cancel view (/flows/-/cancel/, on the end-session
 * URL's origin) and then to its end-session endpoint. The cancel view drops any
 * unfinished provider step; with one still stored, the provider answers
 * end-session with a blank page. It goes on only to a relative `next`, so that
 * carries the end-session path and query, encoded once (SIGNOUT-A).
 * With no ID token held the provider takes no return address, so the reader ends at its sign-in page, signed out
 * there; /signed-out only when the provider cannot be asked. The button there is a Sign out too (`signInPage`): it
 * always goes on to the provider.
 * Every request for the same session within a minute gets the same answer (sign-out-answers.ts), found by the
 * session's cookie or by the short one that takes its place.
 * No Clear-Site-Data at all (SIGNOUT):
 * "cookies" would clear the whole registered domain, the provider's cookies (on
 * the profile's issuer origin, server/auth-config.mjs) and the reader's text
 * size and theme; "cache" held the installed app's navigation while the browser
 * cleared, and there is nothing members-only to clear, as every such answer is
 * private, no-store (server/policy.mjs); "storage" is not needed: all the site keeps there is
 * an officer's unsent text and answers, which the page's own script drops as Sign out is pressed
 * (public/scripts/tab-copies.js). e2e/signout.spec.ts pins both.
 */
export async function signOut(d: Deps, { cookieHeader, signInPage = false }: { cookieHeader: string | null | undefined; signInPage?: boolean }): Promise<SignedOut> {
  const now = d.now();
  const gone = [clearCookie(SESSION_COOKIE), clearCookie(AUTH_COOKIE)];
  const { key, setup } = d;
  if (!key || !setup.enabled) return { cookies: gone, location: '/signed-out' };
  const leave = (location: string, mark: SignedOutMark) => ({ cookies: [...gone, signedOutSetCookie(mark, key, SAME_ANSWER_SECONDS)], location });

  const current = sessionSid(cookieHeader, key);
  const mark = readSignedOut(cookieHeader, key);
  const sid = current ?? mark?.sid;
  if (sid !== undefined) {
    let answer = d.signedOut.find(sid, now);
    const idToken = answer ? undefined : d.tokens.take(sid, now)?.id_token;
    if (idToken) {
      // Kept before anything is waited for, so that a second request at the same moment finds it.
      answer = endSession(d, setup.config, idToken);
      d.signedOut.keep(sid, answer, now);
    }
    if (answer) {
      const { location, asked } = await answer;
      // Kept from before and not asked: the button on the page that says so must not come back to that page.
      if (asked || !signInPage || current !== undefined) return leave(location, { sid, state: asked ? 'asked' : 'here' });
    }
  }
  // Back from the provider a moment ago, and not signed in since: there is nothing left to end.
  if (!signInPage && current === undefined && mark?.state === 'ended') return { cookies: gone, location: '/signed-out' };
  // No way back from there, so nothing for /signed-out to know. The cancel view alone goes on to the provider's own
  // way of signing out.
  const otherwise = signInPage ? new URL('/flows/-/cancel/', setup.config.issuer).href : '/signed-out';
  return { cookies: [...gone, clearCookie(SIGNED_OUT_COOKIE)], location: (await signInPageSignedOut(d, setup.config)) ?? otherwise };
}

const UNREACHED = 'the sign-in provider could not be reached to end its session';

/** Where the provider ends its session; our own page when it cannot be asked. Never rejects. */
async function endSession(d: Deps, config: AuthConfig, idToken: string): Promise<Answer> {
  const here = { location: '/signed-out', asked: false };
  try {
    const end = await d.oidc.endSessionUrl(config, { idToken });
    if (!end) return here;
    return { location: viaCancel(end), asked: true };
  } catch (error) {
    log(d, 'warn', UNREACHED, providerError(error));
    return here;
  }
}

/**
 * To the sign-in page, signed out there: through the cancel view to end-session, with no token and no return address.
 * Undefined when the provider names no such address or cannot be reached. Never rejects.
 */
async function signInPageSignedOut(d: Deps, config: AuthConfig): Promise<string | undefined> {
  const end = await d.oidc.endSessionUrl(config, {}).catch((error: unknown) => {
    log(d, 'warn', UNREACHED, providerError(error));
    return undefined;
  });
  return end && viaCancel(end);
}

/** The provider's cancel view, which goes on to its end-session address. */
function viaCancel(end: URL): string {
  const via = new URL('/flows/-/cancel/', end.origin);
  via.searchParams.set('next', end.pathname + end.search);
  return via.href;
}

export interface SignedOutPage {
  /** Sent to the provider to end its session too, and back from there, in the last minute. */
  ended: boolean;
  cookies: string[];
}

/**
 * What /signed-out may say, never more than is known. `arriving`: the bare address, where sign-out and the
 * provider lead; the page then shows the answer at an address of its own, so that Back, a reload or the
 * text-size form, which look the same to the server, never count as coming from the provider. `site` is the request's Sec-Fetch-Site: "none" (typed, a
 * bookmark) does not come from the provider. Any other may: WebKit says "same-origin" of a way back that was
 * redirects only, and no page of ours links here.
 */
export function signedOutPage(d: Deps, { cookieHeader, arriving, site }: { cookieHeader: string | null | undefined; arriving: boolean; site: string | null | undefined }): SignedOutPage {
  const state = d.key && readSignedOut(cookieHeader, d.key)?.state;
  if (state === 'ended') return { ended: true, cookies: [] };
  if (d.key && arriving && state === 'asked' && site !== 'none') {
    return { ended: true, cookies: [signedOutSetCookie({ state: 'ended' }, d.key, SAME_ANSWER_SECONDS)] };
  }
  return { ended: false, cookies: [] };
}

/** The real dependencies, from the server's environment. */
export function depsFromEnv(env: Record<string, string | undefined>, logLine: (line: string) => void = console.log): Deps {
  let key: Buffer | undefined;
  try {
    key = sessionKey(env);
  } catch (error) {
    logLine(logEntry({ level: 'error', msg: redactText(String(error), Infinity) }));
  }
  return { setup: authConfig(env), key, now: () => Math.floor(Date.now() / 1000), oidc: realOidc, tokens: SHARED.tokens, consumed: SHARED.consumed, signedOut: SHARED.signedOut, log: logLine };
}

const SHARED = { tokens: sharedTokenStore() as TokenStore<Tokens>, consumed: new ConsumedStates(), signedOut: new SignOutAnswers() };

let runtime: Deps | undefined;

/** The server's own dependencies, read from its environment once. */
export function runtimeDeps(): Deps {
  runtime ??= depsFromEnv(process.env);
  return runtime;
}
