// @ts-check
// The signed-in session (W4, R10), sealed into a host-only cookie with
// AES-256-GCM under a key from config (SESSION_KEY, never in the repo). The
// cookie holds who the person is and their (internal nwfl-) roles only; their tokens stay
// on the server (server/token-store.mjs), and the session is valid only while
// that record is there. A sealed value also carries the sign-in transaction
// (state, nonce, PKCE verifier) for ten minutes.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readCookie } from './cookies.mjs';
import { DEFAULT_SITE_GROUP_PREFIX, ENROLEE_GROUPS, groupsClaim, internalGroups } from './groups.mjs';
import { cleanName } from './names.mjs';
import { SESSION_COOKIE } from './policy.mjs';

export { SESSION_COOKIE };
export const AUTH_COOKIE = '__Host-nwfl-auth';
/** For a minute after sign-out: what it did, so that every request gets the same answer and /signed-out says what is known. */
export const SIGNED_OUT_COOKIE = '__Host-nwfl-signed-out';
export const TRANSACTION_SECONDS = 600;

/** PASSKEY-NOTE: an officer's session lasts 8 hours from sign-in (so does any other power holder's); a member's 14 days, renewed on use. */
export const OFFICER_SECONDS = 8 * 3600;
export const MEMBER_SECONDS = 14 * 86400;
const MAX_GROUPS = 20;
const MAX_NAME = 80;
/** A clock a little behind ours still opens a fresh transaction. */
const SKEW_SECONDS = 60;

/**
 * The key, from SESSION_KEY: 32 bytes, base64. There is no default.
 *
 * @param {Record<string, string | undefined>} env
 * @returns {Buffer | undefined}
 */
export function sessionKey(env) {
  const raw = env['SESSION_KEY'];
  if (raw === undefined || raw === '') return undefined;
  const key = /^[A-Za-z0-9+/]+={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (key.length !== 32) throw new Error('SESSION_KEY must be 32 bytes, base64 (openssl rand -base64 32)');
  return key;
}

/**
 * @param {unknown} value
 * @param {Buffer} key
 * @param {string} purpose bound in as additional data, so one sealed value never passes for another
 */
export function sealValue(value, key, purpose) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return `v1.${Buffer.concat([iv, body, cipher.getAuthTag()]).toString('base64url')}`;
}

/**
 * @param {string | undefined} sealed
 * @param {Buffer} key
 * @param {string} purpose
 * @returns {any}
 */
export function openValue(sealed, key, purpose) {
  if (!sealed?.startsWith('v1.')) return undefined;
  const bytes = Buffer.from(sealed.slice(3), 'base64url');
  if (bytes.length < 12 + 16 + 1) return undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const text = Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString('utf8');
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * `enrolee` (AC6 b, D4): the claim holds an nwfl enrolee group (groups.mjs ENROLEE_GROUPS); the
 * site sends the token to the API for the members view only then. `member` is the members group alone.
 *
 * `givenName` (PROFILE-ID): the ID token's given_name, to prefill the sign-up's first name; empty
 * without one, and absent from a session made before it was kept.
 *
 * @typedef {{ sid: string, sub: string, name: string, givenName?: string, groups: string[], member: boolean,
 *   enrolee: boolean, officer: boolean, iat: number, exp: number, sliding: boolean }} Session
 */

/** A name from the sign-in, cleaned by the rule for a name (names.mjs), at most 80 characters. @param {unknown} value */
function displayName(value) {
  return typeof value === 'string' ? [...cleanName(value)].slice(0, MAX_NAME).join('') : '';
}

/** An officer: the nwfl-officers group. @param {readonly string[]} groups internal names */
const officerOf = (groups) => groups.includes('nwfl-officers');

const SHORT = new Set(['nwfl-officers', 'nwfl-admin', 'nwfl-webmaster', 'nwfl-membership-approvers', 'nwfl-office-membership']);
/**
 * Whether a session lasts an officer's 8 hours, or a member's: an officer, the Admin, the Webmaster, an approver
 * and the Membership Officer (who reads the rejected sign-ups), in the officers group or not. Sign-in (newSession) and every read (readSession) decide it the same way.
 *
 * @param {readonly string[]} groups internal names
 */
const shortOf = (groups) => groups.some((group) => SHORT.has(group));

/**
 * A session from the ID token's claims: officers (shortOf) 8 hours, members 14 days
 * renewed on use. Only the groups under the chapter's prefix are kept, by
 * their internal nwfl- names (groups.mjs), at most 20.
 *
 * @param {Record<string, unknown>} claims
 * @param {number} now seconds
 * @param {string} [groupPrefix] SITE_GROUP_PREFIX (auth-config.mjs); default nwfl-
 * @returns {Session}
 */
export function newSession(claims, now, groupPrefix = DEFAULT_SITE_GROUP_PREFIX) {
  // A claim that is not a list of strings throws, so the sign-in is refused (flow.ts), as the API refuses
  // the token. At most 20 are kept, after the rename; the API keeps all, so the web is the stricter side.
  const groups = internalGroups(groupsClaim(claims['groups']), groupPrefix).slice(0, MAX_GROUPS);
  const short = shortOf(groups);
  const lifetime = short ? OFFICER_SECONDS : MEMBER_SECONDS;
  return {
    sid: randomBytes(18).toString('base64url'),
    sub: String(claims['sub']),
    name: displayName(claims['name']) || displayName(claims['preferred_username']) || 'Member',
    givenName: displayName(claims['given_name']),
    groups,
    member: groups.includes('nwfl-members'),
    enrolee: groups.some((g) => ENROLEE_GROUPS.includes(g)),
    officer: officerOf(groups),
    iat: now,
    exp: now + lifetime,
    sliding: !short,
  };
}

/**
 * A member session past half its life gets a fresh expiry; an officer's never.
 *
 * @param {Session} session
 * @param {number} now
 * @returns {Session | undefined}
 */
export function renewIfDue(session, now) {
  if (!session.sliding || session.exp - now > MEMBER_SECONDS / 2) return undefined;
  return { ...session, exp: now + MEMBER_SECONDS };
}

/** @param {string} name @param {string} value @param {number} maxAge */
const hostOnly = (name, value, maxAge) => `${name}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax; HttpOnly; Secure`;

/** @param {string} name */
export const clearCookie = (name) => hostOnly(name, '', 0);

/**
 * @param {Session} session
 * @param {Buffer} key
 * @param {number} now
 */
export function sessionSetCookie(session, key, now) {
  return hostOnly(SESSION_COOKIE, sealValue(session, key, SESSION_COOKIE), Math.max(0, session.exp - now));
}

/**
 * The id in the session cookie, held here or not: only sign-out asks, and no page
 * reads anything by it.
 *
 * @param {string | null | undefined} cookieHeader
 * @param {Buffer} key
 * @returns {string | undefined}
 */
export function sessionSid(cookieHeader, key) {
  return openValue(readCookie(cookieHeader, SESSION_COOKIE), key, SESSION_COOKIE)?.sid;
}

/**
 * What the short cookie says. sid: the session signed out, for the same answer to every request. state:
 * 'asked', the reader was sent to the provider to end its session too; 'ended', and came back from there;
 * 'here', signed out of this site only.
 *
 * @typedef {{ sid?: string | undefined, state: 'asked' | 'ended' | 'here' }} SignedOutMark
 */

/** @param {string | null | undefined} cookieHeader @param {Buffer} key @returns {SignedOutMark | undefined} */
export function readSignedOut(cookieHeader, key) {
  return openValue(readCookie(cookieHeader, SIGNED_OUT_COOKIE), key, SIGNED_OUT_COOKIE);
}

/** @param {SignedOutMark} mark @param {Buffer} key @param {number} maxAge seconds */
export function signedOutSetCookie(mark, key, maxAge) {
  return hostOnly(SIGNED_OUT_COOKIE, sealValue(mark, key, SIGNED_OUT_COOKIE), maxAge);
}

/**
 * PASSKEY-NOTE: within today's limits, whatever the cookie says: never more than its role's lifetime
 * left, and an officer's no longer than 8 hours from sign-in. A session sealed under longer limits
 * (or by any build with the key) ends no later than these allow.
 *
 * @param {Session} session
 * @param {number} now
 */
function withinLimits(session, now) {
  if (typeof session.exp !== 'number' || typeof session.iat !== 'number' || !Array.isArray(session.groups)) return false;
  const short = shortOf(session.groups);
  if (session.exp - now > (short ? OFFICER_SECONDS : MEMBER_SECONDS)) return false;
  return session.exp > now && (!short || now < session.iat + OFFICER_SECONDS);
}

/**
 * @param {string | null | undefined} cookieHeader
 * @param {Buffer | undefined} key
 * @param {number} now
 * @param {{ has(sid: string, now: number): boolean }} store the server's records: a session without one is over (signed out)
 * @returns {Session | undefined}
 */
export function readSession(cookieHeader, key, now, store) {
  if (!key) return undefined;
  /** @type {Session | undefined} */
  const session = openValue(readCookie(cookieHeader, SESSION_COOKIE), key, SESSION_COOKIE);
  return session && withinLimits(session, now) && store.has(session.sid, now) ? session : undefined;
}

/**
 * @typedef {{ state: string, nonce: string, verifier: string, back: string, fresh?: true, again?: true }} Transaction
 * fresh: the sign-in a refused callback started in its place (SIGNIN-SLOW): its own refusal shows the page.
 * again: "Sign in again" (A14), kept so a fresh round asks again too.
 */

/**
 * @param {Transaction} tx
 * @param {Buffer} key
 * @param {number} now
 */
export function sealTransaction(tx, key, now) {
  return sealValue({ ...tx, at: now }, key, AUTH_COOKIE);
}

/**
 * @param {Transaction} tx
 * @param {Buffer} key
 * @param {number} now
 */
export function transactionSetCookie(tx, key, now) {
  return hostOnly(AUTH_COOKIE, sealTransaction(tx, key, now), TRANSACTION_SECONDS);
}

/**
 * The transaction this browser started, if it is less than ten minutes old.
 *
 * @param {string | null | undefined} cookieHeader
 * @param {Buffer} key
 * @param {number} now
 * @returns {(Transaction & { at: number }) | undefined}
 */
export function openTransaction(cookieHeader, key, now) {
  /** @type {(Transaction & { at: number }) | undefined} */
  const tx = openValue(readCookie(cookieHeader, AUTH_COOKIE), key, AUTH_COOKIE);
  if (!tx || typeof tx.at !== 'number') return undefined;
  return now - tx.at < TRANSACTION_SECONDS && tx.at - now <= SKEW_SECONDS ? tx : undefined;
}
