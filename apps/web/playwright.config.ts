import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';
import {
  API_PORT,
  API_URL,
  BACKEND_PORT,
  BACKEND_URL,
  DOWN_PORT,
  DOWN_URL,
  IDP_ORIGIN,
  IDP_PORT,
  NO_ISSUES_API_PORT,
  NO_ISSUES_BACKEND_URL,
  NO_ISSUES_PORT,
  NO_ISSUES_SITE_URL,
  NO_ISSUES_TLS_PORT,
  PASSWORD_CHANGE_URL,
  PICTURES_PORT,
  PICTURES_URL,
  SILENT_API_PORT,
  SIGN_IN_OFF_PORT,
  SIGN_IN_OFF_URL,
  SITE_URL,
  TLS_CERT_FILE,
  TLS_PORT,
} from './e2e/servers';

// Made fresh for each run: the test provider's client secret and the session key.
const client = { id: 'nwfl-site-e2e', secret: randomBytes(24).toString('base64url') };
const redirects = { REDIRECT_URI: `${SITE_URL}/auth/callback`, POST_LOGOUT_REDIRECT_URI: `${SITE_URL}/signed-out` };

export default defineConfig({
  testDir: 'e2e',
  // The canary checks need the public-only build: playwright.public-only.config.ts.
  testIgnore: /(public-only|redaction|editor-real)\//,
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  // On CI two, half of the runner's four cores: said here, so that another machine does not change it.
  ...(process.env['CI'] ? { workers: 2 } : {}),
  // On CI, where the suite runs in parts (web.yml, job e2e-part): a hang ends here, with its test named and
  // the report written, before the job's own limit cuts it off.
  globalTimeout: process.env['CI'] ? 25 * 60_000 : 0,
  // A part's list of what it ran, for scripts/e2e-parts.mjs, where the workflow names a file for it.
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }], ...(process.env['PLAYWRIGHT_JSON_OUTPUT_FILE'] ? [['json'] as const] : [])] : 'list',
  // Over https, as readers arrive: the site's cookies are __Host- and Secure.
  use: { baseURL: SITE_URL, ignoreHTTPSErrors: true, trace: 'retain-on-failure' },
  // The built server, behind the same wrapper the container runs, so every
  // test sees the shipped headers, and in front of it the test TLS edge.
  // Run `npm run build` first.
  webServer: [
    {
      command: 'node e2e/idp.mjs',
      url: `${IDP_ORIGIN}/.well-known/openid-configuration`,
      env: { IDP_PORT: String(IDP_PORT), CLIENT_ID: client.id, CLIENT_SECRET: client.secret, ...redirects },
      reuseExistingServer: false,
    },
    // The stand-in API: gRPC only, so Playwright waits for its port, not a URL.
    {
      command: 'node e2e/api.mjs',
      port: API_PORT,
      // A14: it verifies a reader's token against the test provider, as the API verifies Authentik's.
      env: { API_PORT: String(API_PORT), SILENT_API_PORT: String(SILENT_API_PORT), NO_ISSUES_API_PORT: String(NO_ISSUES_API_PORT), IDP_ISSUER: IDP_ORIGIN, IDP_JWKS_URL: `${IDP_ORIGIN}/jwks` },
      reuseExistingServer: false,
    },
    {
      command: 'node server/serve.mjs',
      url: `${BACKEND_URL}/healthz`,
      env: {
        PORT: String(BACKEND_PORT),
        HOST: '127.0.0.1',
        API_URL,
        OIDC_ISSUER: IDP_ORIGIN,
        OIDC_CLIENT_ID: client.id,
        OIDC_CLIENT_SECRET: client.secret,
        OIDC_REDIRECT_URI: redirects.REDIRECT_URI,
        OIDC_POST_LOGOUT_REDIRECT_URI: redirects.POST_LOGOUT_REDIRECT_URI,
        SESSION_KEY: randomBytes(32).toString('base64'),
        SITE_PASSWORD_CHANGE_URL: PASSWORD_CHANGE_URL,
      },
      reuseExistingServer: false,
    },
    // The same site with an API that never answers: its live pages are a plain 503 after the timeout.
    {
      command: 'node server/serve.mjs',
      url: `${DOWN_URL}/healthz`,
      env: { PORT: String(DOWN_PORT), HOST: '127.0.0.1', API_URL: `http://127.0.0.1:${SILENT_API_PORT}`, API_TIMEOUT_MS: '1000' },
      reuseExistingServer: false,
    },
    // The same site and API with sign-in not set up: no OIDC, no session key.
    {
      command: 'node server/serve.mjs',
      url: `${SIGN_IN_OFF_URL}/healthz`,
      env: { PORT: String(SIGN_IN_OFF_PORT), HOST: '127.0.0.1', API_URL },
      reuseExistingServer: false,
    },
    // DARKPDF-IMAGES: the same site and API with the reader's picture sorting on (e2e/picture-looks.spec.ts).
    {
      command: 'node server/serve.mjs',
      url: `${PICTURES_URL}/healthz`,
      env: { PORT: String(PICTURES_PORT), HOST: '127.0.0.1', API_URL, READER_PICTURES: 'sort' },
      reuseExistingServer: false,
    },
    {
      command: 'node e2e/tls-proxy.mjs',
      url: `${SITE_URL}/healthz`,
      ignoreHTTPSErrors: true,
      env: { TLS_PORT: String(TLS_PORT), TLS_CERT_FILE, UPSTREAM: BACKEND_URL },
      reuseExistingServer: false,
    },
    // The same site with an API that has published no issue of the newsletter, behind its own TLS edge.
    {
      command: 'node server/serve.mjs',
      url: `${NO_ISSUES_BACKEND_URL}/healthz`,
      env: { PORT: String(NO_ISSUES_PORT), HOST: '127.0.0.1', API_URL: `http://127.0.0.1:${NO_ISSUES_API_PORT}` },
      reuseExistingServer: false,
    },
    {
      command: 'node e2e/tls-proxy.mjs',
      url: `${NO_ISSUES_SITE_URL}/healthz`,
      ignoreHTTPSErrors: true,
      env: { TLS_PORT: String(NO_ISSUES_TLS_PORT), UPSTREAM: NO_ISSUES_BACKEND_URL },
      reuseExistingServer: false,
    },
  ],
  projects: [
    // Headers and cache rules: plain HTTP, no browser needed.
    { name: 'http', testMatch: /(headers|redirects|feeds|editor-http|paths)\.spec\.ts/ },
    { name: 'chromium-desktop', testIgnore: [/(headers|redirects|feeds|editor-http|paths)\.spec\.ts/, /(public-only|redaction|editor-real)\//], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'chromium-phone', testIgnore: [/(headers|redirects|feeds|editor-http|paths)\.spec\.ts/, /(public-only|redaction|editor-real)\//], use: { ...devices['Pixel 7'] } },
    { name: 'webkit-iphone', testIgnore: [/(headers|redirects|feeds|editor-http|paths)\.spec\.ts/, /(public-only|redaction|editor-real)\//], use: { ...devices['iPhone 17'] } },
  ],
});
