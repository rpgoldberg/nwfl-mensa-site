// /signed-out answers without asking the provider anything, so a provider that is out of reach never holds it up.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

let asked = 0;
/** Takes every request and never answers one. */
const provider = http.createServer(() => void asked++);
beforeAll(async () => {
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const env = { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'site', OIDC_CLIENT_SECRET: 'x'.repeat(32), OIDC_REDIRECT_URI: 'https://localhost:8443/auth/callback', OIDC_POST_LOGOUT_REDIRECT_URI: 'https://localhost:8443/signed-out', OIDC_TIMEOUT_MS: '1000', SESSION_KEY: Buffer.alloc(32, 7).toString('base64') };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
});
afterAll(() => {
  vi.unstubAllEnvs();
  provider.closeAllConnections();
  provider.close();
});

it('has its button at once, and the provider was asked nothing', async () => {
  const { runtimeDeps } = await import('../../src/lib/auth/flow');
  expect(runtimeDeps().setup.enabled).toBe(true);
  const { default: SignedOut } = await import('../../src/pages/signed-out.astro');
  const container = await AstroContainer.create();
  const res = await container.renderToResponse(SignedOut, { request: new Request('https://localhost:8443/signed-out?here'), locals: {} as never });
  expect(await res.text()).toContain('action="/sign-out?sign-in-page"');
  expect(asked).toBe(0);
}, 5_000);

it('its button’s press asks for the provider’s address, and with none to be had goes to the cancel view; a plain Sign out comes to our own page', async () => {
  const { POST } = await import('../../src/pages/sign-out');
  const press = async (path: string) => ((await POST({ request: new Request(`https://localhost:8443${path}`, { method: 'POST' }) } as never)) as Response).headers.get('location');
  expect(await press('/sign-out')).toBe('/signed-out');
  expect(await press('/sign-out?sign-in-page')).toBe(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/flows/-/cancel/`);
  expect(asked).toBeGreaterThan(0);
}, 10_000);
