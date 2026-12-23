// The stand-in sign-in server (e2e/idp.mjs) gives the two tokens of a sign-in in the form the real one does: the
// access token names our client (aud and azp) and carries the asked scope, and nonce and sid with it; the ID token
// carries the nonce and no scope. The API tells the two apart by azp and scope (apps/api/src/auth/jwt.ts), so a
// stand-in of another form would let a site pass here that the API refuses.
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';

const CLIENT = { id: 'sample-client', secret: 'made-up-secret' };
const REDIRECT = 'http://127.0.0.1:9/callback';
let child: ChildProcess;
let issuer: string;

/** A free port of the system's: the provider's issuer holds its port, so it must be known first. */
async function freePort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

beforeAll(async () => {
  const port = await freePort();
  issuer = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['e2e/idp.mjs'], {
    env: { PATH: process.env['PATH'], IDP_PORT: String(port), CLIENT_ID: CLIENT.id, CLIENT_SECRET: CLIENT.secret, REDIRECT_URI: REDIRECT, POST_LOGOUT_REDIRECT_URI: 'http://127.0.0.1:9/' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  for await (const line of createInterface({ input: child.stdout as NodeJS.ReadableStream })) if (line.includes('listening')) break;
}, 30_000);

// Only the stand-in this test started, by its own handle.
afterAll(() => void child.kill());

/** A whole sign-in as `login`, as a browser and the site make it. */
async function signIn(login: string, scope: string, nonce: string): Promise<{ access_token: string; id_token: string }> {
  const verifier = randomBytes(32).toString('base64url');
  const jar = new Map<string, string>();
  const go = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const res = await fetch(new URL(url, issuer), { ...init, redirect: 'manual', headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...(init.headers as Record<string, string> | undefined) } });
    for (const cookie of res.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie) as unknown as [string, string, string];
      jar.set(name, value);
    }
    return res;
  };
  const ask = new URLSearchParams({
    client_id: CLIENT.id, redirect_uri: REDIRECT, response_type: 'code', scope, nonce, state: 'sample',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  const form = (await go(`/auth?${ask}`)).headers.get('location') as string;
  let next = (await go(form, { method: 'POST', body: new URLSearchParams({ login, password: 'any' }) })).headers.get('location') as string;
  while (!next.startsWith(REDIRECT)) next = (await go(next)).headers.get('location') as string;
  const answer = await go('/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code: String(new URL(next).searchParams.get('code')), redirect_uri: REDIRECT, client_id: CLIENT.id, client_secret: CLIENT.secret, code_verifier: verifier }),
  });
  return (await answer.json()) as { access_token: string; id_token: string };
}

it('gives an access token with azp, uid, scope, nonce and sid, and an ID token with no scope', async () => {
  const nonce = randomBytes(16).toString('hex');
  const tokens = await signIn('member', 'openid profile email', nonce);
  const text = expect.any(String) as string;
  const access = decodeJwt(tokens.access_token);
  expect(access).toMatchObject({ iss: issuer, aud: CLIENT.id, azp: CLIENT.id, scope: 'openid profile email', nonce, uid: text, sid: text, groups: ['nwfl-members'] });
  const id = decodeJwt(tokens.id_token);
  expect(id).toMatchObject({ iss: issuer, aud: CLIENT.id, nonce, sub: access.sub });
  expect(id).not.toHaveProperty('scope');
});
