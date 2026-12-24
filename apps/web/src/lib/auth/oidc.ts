// The OIDC client (W4): a confidential client using the authorization code
// flow with PKCE S256, state and nonce, through openid-client, which checks
// the ID token's issuer, audience, expiry and nonce, and its signature against
// the provider's key set (enableNonRepudiationChecks, in discover). The tokens it
// returns stay on the server. The secret goes in the token request's body
// (client_secret_post): Basic authentication URL-encodes the client id first
// ("nwfl-site" becomes "nwfl%2Dsite"), which not every provider decodes.
import * as client from 'openid-client';
import type { AuthConfig } from '../../../server/auth-config.mjs';

/** The API's rule too (apps/api/src/auth/jwt.ts): each with its own key type, RSA, P-256 or P-384, which openid-client matches. */
const ALGORITHMS = ['RS256', 'ES256', 'ES384'];

let discovered: { key: string; config: Promise<client.Configuration> } | undefined;

/** The provider’s metadata, read once per issuer, client and timeout; read again after a failure. */
function discover(cfg: AuthConfig): Promise<client.Configuration> {
  const key = `${cfg.issuer.href} ${cfg.clientId} ${cfg.timeoutMs}`;
  if (discovered?.key !== key) {
    // SIGNIN-SLOW: openid-client takes the timeout in seconds, 30 by default; given here, it bounds
    // discovery and is kept on the Configuration for every later call (the token call among them).
    // openid-client never repeats a token call, and nor does the site: the code is single-use.
    const config = client
      .discovery(cfg.issuer, cfg.clientId, undefined, client.ClientSecretPost(cfg.clientSecret), {
        timeout: cfg.timeoutMs / 1000,
        // The key set is read at the first sign-in, within the same timeout, and kept by the library for five
        // minutes; for a key id it does not hold, a copy over a minute old is read again, once. When it cannot
        // be read, the sign-in fails.
        execute: [client.enableNonRepudiationChecks, ...(cfg.allowInsecure ? [client.allowInsecureRequests] : [])],
      })
      .catch((error: unknown) => {
        discovered = undefined;
        throw error;
      });
    discovered = { key, config };
  }
  return discovered.config;
}

/**
 * The provider has changed its key since we read about it: the ID token's algorithm is not one the held
 * metadata lists (RS256 to ES384, say), or its key is not in the held key set.
 */
function keyChanged(error: unknown): boolean {
  const { code, cause } = error as { code?: unknown; cause?: { cause?: { reason?: unknown } } };
  return code === 'OAUTH_KEY_SELECTION_FAILED' || cause?.cause?.reason === 'authorization server metadata';
}

/** The algorithm an ID token names. openid-client has read this header by now. */
const algorithmOf = (idToken: string): unknown => (JSON.parse(Buffer.from(idToken.split('.')[0] as string, 'base64url').toString()) as { alg?: unknown }).alg;

/** For tests: read the metadata afresh. */
export function forgetDiscovery(): void {
  discovered = undefined;
}

export interface Start {
  location: URL;
  state: string;
  nonce: string;
  verifier: string;
}

export async function startSignIn(cfg: AuthConfig): Promise<Start> {
  const config = await discover(cfg);
  const verifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const location = client.buildAuthorizationUrl(config, {
    redirect_uri: cfg.redirectUri,
    scope: cfg.scope,
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    nonce,
  });
  return { location, state, nonce, verifier };
}

export interface Tokens {
  access_token: string;
  id_token?: string | undefined;
  refresh_token?: string | undefined;
  expires_in?: number | undefined;
  /** When the access token expires, in seconds: set at sign-in from expires_in (flow.ts); none means never forward it (A14). */
  expires_at?: number | undefined;
}

export interface SignedIn {
  claims: Record<string, unknown>;
  tokens: Tokens;
}

/**
 * Exchange the code. The response is read as if it arrived at the configured
 * redirect URI exactly, whatever URL the server saw it on behind the proxy.
 */
export async function finishSignIn(cfg: AuthConfig, responseUrl: URL, tx: Pick<Start, 'state' | 'nonce' | 'verifier'>): Promise<SignedIn> {
  const config = await discover(cfg);
  const current = new URL(cfg.redirectUri);
  current.search = responseUrl.search;
  const response = await client
    .authorizationCodeGrant(config, current, {
      pkceCodeVerifier: tx.verifier,
      expectedState: tx.state,
      expectedNonce: tx.nonce,
      idTokenExpected: true,
    })
    .catch((error: unknown) => {
      // This sign-in fails (its code is single-use); the next one reads the metadata and the keys again.
      if (keyChanged(error)) discovered = undefined;
      throw error;
    });
  // idTokenExpected: the grant fails without an ID token, so it and its claims are there.
  if (!ALGORITHMS.includes(algorithmOf(response.id_token as string) as string)) throw new Error('unexpected ID token algorithm');
  const claims = response.claims() as client.IDToken;
  return {
    claims: { ...claims },
    tokens: { access_token: response.access_token, id_token: response.id_token, refresh_token: response.refresh_token, expires_in: response.expires_in },
  };
}

/**
 * RP-initiated logout at the provider, or undefined when it offers none. With the ID token: its hint
 * and the return address (/signed-out). SIGNOUT-NOTOKEN: with none held (the tokens live in the
 * server's memory, so after a restart a page left open still shows Sign out), the provider accepts no
 * return address, so the URL names only the client (openid-client adds client_id; Authentik reads the
 * application from the path) and the reader ends on the provider's own page for this site.
 * Released together with the provider's sign-out step for this site.
 */
export async function endSessionUrl(cfg: AuthConfig, { idToken }: { idToken?: string | undefined }): Promise<URL | undefined> {
  const config = await discover(cfg);
  if (!config.serverMetadata().end_session_endpoint) return undefined;
  if (!idToken) return client.buildEndSessionUrl(config);
  return client.buildEndSessionUrl(config, {
    post_logout_redirect_uri: cfg.postLogoutRedirectUri,
    id_token_hint: idToken,
  });
}
