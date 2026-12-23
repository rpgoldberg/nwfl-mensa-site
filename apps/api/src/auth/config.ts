// ============================================================================
// The token clients the service accepts, from the environment. A client is on
// only when its issuer is set; with none set, every token is refused and the
// service is public-only.
//
//   SITE_OIDC_ISSUER       the nwfl-site provider's issuer (https)
//   SITE_OIDC_AUDIENCE     default nwfl-site (the provider's client id)
//   SITE_OIDC_JWKS_URL     default <issuer>jwks/ (Authentik's layout)
//   AGENT_OIDC_ISSUER, AGENT_OIDC_AUDIENCE (nwfl-agent), AGENT_OIDC_JWKS_URL,
//   AGENT_SCOPE (newsletter.read), AGENT_SUBJECT (svc-nwfl-newsletter)
//   VERIFIER_OIDC_ISSUER, VERIFIER_OIDC_AUDIENCE (nwfl-verifier),
//   VERIFIER_OIDC_JWKS_URL, VERIFIER_SCOPE (membership.verify),
//   VERIFIER_SUBJECT (svc-nwfl-verifier)
//   LINKCHECK_OIDC_ISSUER, LINKCHECK_OIDC_AUDIENCE (nwfl-linkcheck),
//   LINKCHECK_OIDC_JWKS_URL, LINKCHECK_SCOPE (links.check),
//   LINKCHECK_SUBJECT (svc-nwfl-linkcheck): the link checker (L-ITEM)
//   Every client's audience must differ from every other's, or the service
//   refuses to start: one token must never be valid for two clients.
//   An audience, scope or subject of a configured client that is set but
//   empty or blank (nothing in it that a reader sees: spaces, zero-width
//   and other hidden characters) also refuses to start, by name: it would
//   switch that check off, not fall back to the default.
//   WEB_CLIENT_IDS, EDGE_CLIENT_IDS, VERIFIER_CLIENT_IDS
//                          who may call (caller-names.ts): the mesh names of
//                          the site, the edge (cloudflared) and the membership
//                          verifier, comma-separated. No default: one missing
//                          or empty refuses to start. Each is a full name,
//                          <service account>.<namespace>.serviceaccount.identity.linkerd.<trust domain>:
//                          the edge's in the nwfl-edge namespace, the others
//                          not; none the API's own; none in two of them; all
//                          of one trust domain
//   CALLER_NAMES           on or off (default on). off: callers are not
//                          checked by name and the three above are not read,
//                          for a run with no mesh. NODE_ENV=production
//                          refuses to start with off
//   SITE_GROUP_PREFIX      the chapter's Authentik group prefix (default
//                          nwfl-; e.g. mensa-nwfl-): <prefix>officers is read
//                          as the internal nwfl-officers (groups.ts). A bad
//                          one refuses to start
//   OFFICER_VERIFY         on or off (default off; unset or empty is off):
//                          on, an officer power needs member standing too
//                          (OFFICER-VERIFY, caller.ts), with every other rule
//                          of OFFICER-VERIFY; off, the site is as before. Any
//                          other value refuses to start
//   CHAPTER_GROUP_NAME     read only when OFFICER_VERIFY is on, and then
//                          needed: the chapter's own local group, exactly as
//                          the membership records name it (e.g. Northwest
//                          Florida Mensa; membership/local-groups.ts). Unset,
//                          blank or any other name then refuses to start.
//                          Off, it is ignored, whatever it says
//
// The scope and subject defaults follow the plan's names; the real values come
// from the Authentik blueprint (I4) and are set here when they differ.
// ============================================================================
import { type JWTVerifyGetKey, createRemoteJWKSet } from 'jose';
import { LOCAL_GROUPS, NO_GROUP } from '../membership/local-groups.js';
import type { CallerCheck, CallerNames } from './caller-names.js';
import { type ClientKind, type TokenVerifier, rejectAllTokens } from './caller.js';
import { parseGroupPrefix } from './groups.js';
import { type ClientConfig, createJwtVerifier } from './jwt.js';
import { seenText } from '../platform/seen.js';

type Env = Record<string, string | undefined>;

export interface ClientSpec {
  kind: ClientKind;
  issuer: string;
  audience: string;
  jwksUrl: string;
  scope?: string;
  subject?: string;
}

export interface AuthConfig {
  clients: ClientSpec[];
  /** Who may call, by mesh name (caller-names.ts); 'unchecked' only outside production, by CALLER_NAMES=off. */
  callers: CallerCheck;
  /** SITE_GROUP_PREFIX (groups.ts). */
  groupPrefix: string;
  /** OFFICER_VERIFY: on, with the chapter's own local group (CHAPTER_GROUP_NAME); null when off. */
  officerVerify: OfficerVerify | null;
}

/**
 * OFFICER-VERIFY switched on (OFFICER_VERIFY=on): an officer power needs member standing too (caller.ts
 * establish), and every other rule of the unit applies. It carries the chapter's own local group, which
 * tells a chapter member from a guest when a standing is read, so the switch is never on without it.
 * Off is null everywhere: then nothing of OFFICER-VERIFY applies and no chapter group is in use.
 */
export interface OfficerVerify {
  readonly chapterGroup: string;
}

const DEFAULTS: Record<ClientKind, { prefix: string; audience: string; scope?: string; subject?: string }> = {
  site: { prefix: 'SITE', audience: 'nwfl-site' },
  agent: { prefix: 'AGENT', audience: 'nwfl-agent', scope: 'newsletter.read', subject: 'svc-nwfl-newsletter' },
  verifier: { prefix: 'VERIFIER', audience: 'nwfl-verifier', scope: 'membership.verify', subject: 'svc-nwfl-verifier' },
  linkcheck: { prefix: 'LINKCHECK', audience: 'nwfl-linkcheck', scope: 'links.check', subject: 'svc-nwfl-linkcheck' },
};

function https(name: string, value: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (url?.protocol !== 'https:') throw new Error(`${name} must be an https URL`);
  return value;
}

/** A client's audience, scope or subject: the variable's value, or the default when it is unset. Set but empty or blank refuses to start. */
function claim(env: Env, name: string, fallback: string): string {
  const value = env[name];
  if (value === undefined) return fallback;
  // Blank as a reviewer's note is blank (platform/seen.ts): nothing in it that a reader sees.
  if (seenText(value) === null) throw new Error(`${name} must not be empty (unset it for the default)`);
  return value;
}

// The Linkerd name of a service account: <sa>.<namespace>.serviceaccount.identity.linkerd.<trust domain>.
const LABEL = '[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?';
const MESH_NAME = new RegExp(`^(${LABEL})\\.(${LABEL})\\.serviceaccount\\.identity\\.linkerd\\.(${LABEL}(?:\\.${LABEL})*)$`);
const EDGE_NAMESPACE = 'nwfl-edge';
const API_ACCOUNT = 'nwfl-api';
const CALLER_VARIABLES = { web: 'WEB_CLIENT_IDS', tunnel: 'EDGE_CLIENT_IDS', verifier: 'VERIFIER_CLIENT_IDS' } as const;

/** CALLER_NAMES and the three lists of names (header above). */
function callersOf(env: Env): CallerCheck {
  const mode = env['CALLER_NAMES'];
  if (mode === 'off') {
    if (env['NODE_ENV'] === 'production') throw new Error('CALLER_NAMES must not be off in production');
    return 'unchecked';
  }
  if (mode !== undefined && mode !== 'on') throw new Error('CALLER_NAMES must be on or off (unset is on)');
  const domains = new Set<string>();
  const seen = new Set<string>();
  const read = (workload: keyof CallerNames): string[] => {
    const variable = CALLER_VARIABLES[workload];
    const names = (env[variable] ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
    if (names.length === 0) throw new Error(`${variable} must name at least one caller (it has no default; outside production CALLER_NAMES=off runs without)`);
    for (const name of names) {
      const [, account, namespace, domain] = MESH_NAME.exec(name) ?? [];
      const edge = workload === 'tunnel';
      if (domain === undefined || account === API_ACCOUNT || (namespace === EDGE_NAMESPACE) !== edge || (edge && account === 'nwfl-web')) {
        throw new Error(`${variable}: ${name} is not such a caller (<service account>.${edge ? EDGE_NAMESPACE : '<namespace>'}.serviceaccount.identity.linkerd.<trust domain>)`);
      }
      if (seen.has(name)) throw new Error(`${variable}: ${name} is named twice`);
      seen.add(name);
      domains.add(domain);
    }
    return names;
  };
  const names: CallerNames = { web: read('web'), tunnel: read('tunnel'), verifier: read('verifier') };
  // Every workload that calls is in this service's own mesh.
  if (domains.size !== 1) throw new Error(`${Object.values(CALLER_VARIABLES).join(', ')} must all be of one trust domain`);
  return names;
}

export function readAuthConfig(env: Env): AuthConfig {
  const clients: ClientSpec[] = [];
  for (const kind of ['site', 'agent', 'verifier', 'linkcheck'] as const) {
    const { prefix, audience, scope, subject } = DEFAULTS[kind];
    const issuer = env[`${prefix}_OIDC_ISSUER`];
    if (issuer === undefined || issuer === '') continue;
    https(`${prefix}_OIDC_ISSUER`, issuer);
    const jwksUrl = https(`${prefix}_OIDC_JWKS_URL`, env[`${prefix}_OIDC_JWKS_URL`] ?? `${issuer.replace(/\/?$/, '/')}jwks/`);
    clients.push({
      kind,
      issuer,
      audience: claim(env, `${prefix}_OIDC_AUDIENCE`, audience),
      jwksUrl,
      ...(scope !== undefined ? { scope: claim(env, `${prefix}_SCOPE`, scope) } : {}),
      ...(subject !== undefined ? { subject: claim(env, `${prefix}_SUBJECT`, subject) } : {}),
    });
  }
  if (new Set(clients.map((client) => client.audience)).size !== clients.length) {
    throw new Error('the clients audiences must differ: one token must never be valid for two clients');
  }
  const callers = callersOf(env);
  // OFFICER-VERIFY: switched off, CHAPTER_GROUP_NAME is not read at all (fix round 1: off is as before).
  const officerVerify = officerVerifyOf(env['OFFICER_VERIFY']) ? { chapterGroup: chapterGroupOf(env['CHAPTER_GROUP_NAME']) } : null;
  return { clients, callers, groupPrefix: parseGroupPrefix(env['SITE_GROUP_PREFIX']), officerVerify };
}

/**
 * CHAPTER_GROUP_NAME, with OFFICER_VERIFY on: the chapter's own local group, trimmed, which must be one of
 * the known local groups (and not "No group assigned"): a typo would make every member a guest, and none
 * would leave no officer a chapter member.
 */
function chapterGroupOf(value: string | undefined): string {
  const name = value?.trim() ?? '';
  if (name === '') throw new Error('CHAPTER_GROUP_NAME must be set when OFFICER_VERIFY is on');
  if (!LOCAL_GROUPS.has(name) || name === NO_GROUP) throw new Error('CHAPTER_GROUP_NAME must be one of the local group names (membership/local-groups.ts), e.g. Northwest Florida Mensa');
  return name;
}

/**
 * OFFICER_VERIFY, read once at startup: on, or off (unset and empty are off, the default, so the change
 * rolls dark). Any other value refuses to start: a typo must never leave an operator believing it is on.
 */
function officerVerifyOf(value: string | undefined): boolean {
  if (value === undefined || value === '' || value === 'off') return false;
  if (value === 'on') return true;
  throw new Error('OFFICER_VERIFY must be on or off (unset is off)');
}

/** How long after a read an unknown key id cannot cause another one, so tokens with made-up ids never keep us asking. */
const KEY_SET_COOLDOWN_MS = 30_000;

/** A remote, cached key set per client (otherwise jose's defaults: 5 s timeout, 10 min cache). */
export function toClientConfigs(specs: ClientSpec[], keySet: (url: URL) => JWTVerifyGetKey = (url) => createRemoteJWKSet(url, { cooldownDuration: KEY_SET_COOLDOWN_MS })): ClientConfig[] {
  return specs.map(({ jwksUrl, ...client }) => ({ ...client, jwks: keySet(new URL(jwksUrl)) }));
}

/** The verifier for a configuration: jose against each client's JWKS, or, with no client, refuse every token. */
export function verifierFrom(config: AuthConfig, keySet?: (url: URL) => JWTVerifyGetKey): TokenVerifier {
  return config.clients.length === 0 ? rejectAllTokens : createJwtVerifier(toClientConfigs(config.clients, keySet));
}
