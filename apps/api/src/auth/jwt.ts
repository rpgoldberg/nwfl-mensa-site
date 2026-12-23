// ============================================================================
// Bearer-token verification (A3), with jose against each client's JWKS.
//
// Four clients, each configured with its own issuer, audience and key set
// (Authentik gives every provider its own issuer and JWKS unless the issuer
// mode is global; selection works either way):
//
//   site      nwfl-site: a user's token forwarded by the BFF. Groups count;
//             its name and email claims are read for the sign-up only.
//   agent     nwfl-agent: the newsletter agent's client-credentials token.
//             Needs its scope and its service-account subject. No groups.
//   verifier  nwfl-verifier: the membership verifier, likewise.
//   linkcheck nwfl-linkcheck: the link checker (L-ITEM), likewise.
//
// A token is matched to exactly one client by its (unverified) issuer and
// audience, then verified for real against that client only: signature by a
// key in that client's set, an allowed algorithm (RS256, ES256, ES384; never
// none or HMAC), the issuer, the audience, a subject, an issue time and an
// expiry. The algorithm belongs to the key: jose picks a key only when its type
// and curve, and its own "alg" if it has one, fit the token's header (RSA for
// RS256, P-256 for ES256, P-384 for ES384; jwt-algorithms.test.ts). A
// token's lifetime (exp - iat), and its age, is at most MAX_LIFETIME_SECONDS
// for its kind: 1 h for a site token and for the link checker's (its provider
// issues 1 h tokens), 15 minutes for the verifier's (it asks for 10), 24 h for
// the agent's. A token naming two of our
// audiences is refused, so one token never works for two clients.
// Each kind takes ACCESS tokens only, by a mark only they carry: a site token's
// azp is our own client id and its scope holds "openid"; a machine client's
// scope holds the client's own (config.ts). An ID token has no scope. A claim
// both kinds of token carry (nonce, sid) says nothing, and is not read.
// A site token's subject is a lowercase UUID, as Authentik's user_uuid sub mode
// emits it (NA1); any other subject is refused, never normalised.
// The reason a token fails is never returned to the caller (auth/caller.ts).
//
// THE CHAPTER CLAIM CONTRACT (CF-ISO-0). One deployment serves one chapter
// (TENANT, config.ts, checked at startup against the tenant row), and a site
// token belongs to that chapter only by its (issuer, audience), both from
// config: SITE_OIDC_ISSUER and SITE_OIDC_AUDIENCE (auth/config.ts). Each
// chapter has its own Authentik provider, so its own issuer and client id,
// even where providers share a signing key. A token from any other issuer, for
// any other audience, or naming any audience besides ours (aud must be ours
// alone, as a string or a list of one) is refused, whatever groups it carries.
// Only then do its groups count, and only those under the chapter's
// SITE_GROUP_PREFIX, renamed to the internal names (auth/groups.ts). No claim
// in the token chooses the chapter.
// ============================================================================
import { type JWTPayload, type JWTVerifyGetKey, decodeJwt, jwtVerify } from 'jose';
import type { ClientKind, TokenVerifier, VerifiedToken } from './caller.js';

export type { ClientKind } from './caller.js';

export interface ClientConfig {
  kind: ClientKind;
  issuer: string;
  audience: string;
  jwks: JWTVerifyGetKey;
  /** A scope the token must carry: needed for a machine client (agent, verifier, linkcheck), and not read for the site. */
  scope?: string;
  /** The subject the token must have (the service account of a machine client). */
  subject?: string;
}

export const ALGORITHMS = ['RS256', 'ES256', 'ES384'];
const CLOCK_TOLERANCE_SECONDS = 30;
export const MAX_LIFETIME_SECONDS: Record<ClientKind, number> = { site: 3600, agent: 86_400, verifier: 900, linkcheck: 3600 };
const SITE_SUBJECT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class TokenRefused extends Error {
  override name = 'TokenRefused';
}

const audiences = (payload: JWTPayload): string[] => (Array.isArray(payload.aud) ? payload.aud : payload.aud === undefined ? [] : [payload.aud]);

/** The scope every sign-in access token carries, and no ID token. */
const SITE_SCOPE = 'openid';

export function createJwtVerifier(clients: ClientConfig[]): TokenVerifier {
  for (const client of clients) if (client.kind !== 'site' && client.scope === undefined) throw new Error(`the ${client.kind} client needs a scope: it is what marks its access tokens`);
  const ours = new Set(clients.map((client) => client.audience));
  return {
    verify: async (token: string): Promise<VerifiedToken> => {
      const claimed = decodeJwt(token);
      const named = audiences(claimed).filter((aud) => ours.has(aud));
      if (named.length !== 1) throw new TokenRefused('token must name exactly one of our audiences');
      const client = clients.find((candidate) => candidate.issuer === claimed.iss && candidate.audience === named[0]);
      if (client === undefined) throw new TokenRefused('no client for this issuer and audience');

      const { payload } = await jwtVerify(token, client.jwks, {
        issuer: client.issuer,
        audience: client.audience,
        algorithms: ALGORITHMS,
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['exp', 'sub', 'iat'],
        // Requires iat, refuses one in the future, and bounds the age since it.
        maxTokenAge: MAX_LIFETIME_SECONDS[client.kind],
      });
      if ((payload.exp as number) - (payload.iat as number) > MAX_LIFETIME_SECONDS[client.kind]) throw new TokenRefused('token lifetime is too long');
      // The chapter contract: jose accepts a list holding our audience among others; a site token names ours alone.
      if (client.kind === 'site' && audiences(payload).some((aud) => aud !== client.audience)) throw new TokenRefused('site token names another audience');
      // jose checks only that sub is present: a list holding one UUID would pass the pattern as text.
      if (client.kind === 'site' && (typeof payload.sub !== 'string' || !SITE_SUBJECT.test(payload.sub))) throw new TokenRefused('site subject is not a UUID');
      const subject = payload.sub as string;
      if (client.subject !== undefined && subject !== client.subject) throw new TokenRefused('unexpected subject');
      const scopes = typeof payload['scope'] === 'string' ? payload['scope'].split(' ').filter((scope) => scope !== '') : [];
      if (!scopes.includes(client.kind === 'site' ? SITE_SCOPE : (client.scope as string))) throw new TokenRefused('missing scope');
      if (client.kind === 'site' && payload['azp'] !== client.audience) throw new TokenRefused('site token issued to another client');

      let groups: string[] = [];
      if (client.kind === 'site' && payload['groups'] !== undefined) {
        const claim = payload['groups'];
        if (!Array.isArray(claim) || !claim.every((group) => typeof group === 'string')) throw new TokenRefused('malformed groups claim');
        groups = claim;
      }
      // The name and email the member typed into their own account, for the sign-up row.
      const profile = client.kind === 'site' ? { name: payload['name'], email: payload['email'] } : {};
      return {
        client: client.kind,
        subject,
        groups,
        scopes,
        ...(typeof profile.name === 'string' ? { name: profile.name } : {}),
        ...(typeof profile.email === 'string' ? { email: profile.email } : {}),
      };
    },
  };
}
