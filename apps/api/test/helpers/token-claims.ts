// The claims of a sign-in's two tokens, in the form the sign-in server gives them: the access token carries every
// field of the ID token (nonce and sid with it) and adds azp, uid and scope; the ID token has no scope.
import { randomUUID } from 'node:crypto';

type Claims = Record<string, unknown>;

export function idTokenClaims(claims: Claims, clientId = 'nwfl-site'): Claims {
  return { aud: clientId, acr: 'sample-acr', amr: ['pwd'], auth_time: Math.floor(Date.now() / 1000), nonce: randomUUID(), sid: randomUUID().replaceAll('-', ''), ...claims };
}

export function accessTokenClaims(claims: Claims, clientId = 'nwfl-site'): Claims {
  return { ...idTokenClaims({}, clientId), azp: clientId, uid: randomUUID().replaceAll('-', ''), scope: 'openid profile email', ...claims };
}
