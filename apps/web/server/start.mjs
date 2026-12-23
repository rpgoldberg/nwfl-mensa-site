// @ts-check
// Boot: load Astro's standalone handler without its own server, read the
// prerendered pages, put the site policy in front of both, listen, and drain
// on SIGTERM or SIGINT.
import { readFile, readdir } from 'node:fs/promises';
import { accountLinks } from './account-links.mjs';
import { authConfig } from './auth-config.mjs';
import { readBuildInfo } from './build-info.mjs';
import { maxConnections } from './connection-limit.mjs';
import { machineRouteFromEnv } from './machine-route.mjs';
import { compileRedirects } from './redirects.mjs';
import { sessionKey } from './session.mjs';
import { stamped } from './log.mjs';
import { createSiteServer } from './siteServer.mjs';
import { logTraceExport, logTraceExportCounts, startTelemetry } from './telemetry.mjs';

/** @typedef {Record<string, string | undefined>} Env */
/** @typedef {import('./siteServer.mjs').Handler} Handler */
/** @typedef {{ once(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown, exit(code: number): void }} Proc */

/**
 * @param {Env} env
 * @returns {{ port: number, host: string }}
 */
export function listenOptions(env) {
  const raw = env['PORT'] ?? '8080';
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || port > 65535) throw new Error(`PORT must be a port number, got "${raw}"`);
  return { port, host: env['HOST'] ?? '0.0.0.0' };
}

/**
 * Every .html file Astro prerendered into `clientDir`, by the paths it answers:
 * `about.html` is /about and /about.html, `index.html` is / and /index.html.
 *
 * @param {URL} clientDir
 * @returns {Promise<Map<string, string>>}
 */
export async function loadPrerendered(clientDir) {
  /** @type {Map<string, string>} */
  const pages = new Map();
  /** @type {string[]} */
  let files;
  try {
    files = await readdir(clientDir, { recursive: true });
  } catch {
    return pages;
  }
  for (const file of files.filter((f) => f.endsWith('.html'))) {
    const html = await readFile(new URL(file, clientDir), 'utf8');
    const path = `/${file}`;
    const clean = path.replace(/(?:\/index)?\.html$/, '') || '/';
    pages.set(clean, html);
    pages.set(path, html);
  }
  return pages;
}

/**
 * @param {{
 *   env: Env,
 *   loadHandler: () => Promise<{ handler: Handler }>,
 *   proc: Proc,
 *   clientDir?: URL,
 *   oldSite?: URL,
 *   buildInfo?: URL,
 *   log?: (line: string) => void,
 *   graceMs?: number,
 * }} opts
 */
export async function start({ env, loadHandler, proc, clientDir, oldSite, buildInfo, log = stamped(console.log), graceMs = 10_000 }) {
  // Astro's entry starts its own server on import unless told not to.
  env['ASTRO_NODE_AUTOSTART'] = 'disabled';
  const { handler } = await loadHandler();
  const { port, host } = listenOptions(env);
  const max = maxConnections(env);
  const pages = clientDir ? await loadPrerendered(clientDir) : new Map();
  const redirects = oldSite ? compileRedirects(JSON.parse(await readFile(oldSite, 'utf8'))) : undefined;
  // Sign-in (W4): forms may lead to a validly set-up issuer (sign-out ends its
  // session there), and prerendered pages read the session with the key. In
  // production that issuer is on the SITE_ORIGIN profile's issuer origin (S2,
  // auth-config.mjs). A public-only build has neither, whatever its
  // environment says.
  const { publicOnly } = buildInfo ? await readBuildInfo(buildInfo) : { publicOnly: false };
  const auth = publicOnly ? undefined : authConfig(env);
  // S2: why, once at start (the reason names settings, never a value given), so a rollout sees it at once.
  if (auth && !auth.enabled) log(JSON.stringify({ level: 'warn', msg: 'sign-in is off', reason: auth.reason }));
  // PASSKEY-NOTE: an account page link refused is not shown; why, once, naming the setting only.
  if (!publicOnly) for (const reason of accountLinks(env).refused) log(JSON.stringify({ level: 'warn', msg: 'account link refused', reason }));
  /** @type {Buffer | undefined} */
  let key;
  if (publicOnly) {
    if (Object.keys(env).some((name) => (name.startsWith('OIDC_') || name === 'SESSION_KEY') && env[name])) {
      log(JSON.stringify({ level: 'error', msg: 'a public-only build has no sign-in: OIDC_* and SESSION_KEY are ignored' }));
    }
  } else {
    try {
      key = sessionKey(env);
    } catch (error) {
      log(JSON.stringify({ level: 'error', msg: String(error) }));
    }
  }
  // Sessions and their tokens live in this process (W5a moves them to a shared
  // store): until then the site runs as one replica.
  log(JSON.stringify({ level: 'info', msg: publicOnly ? 'session_store: none (public-only build)' : 'session_store: memory (single replica)' }));
  // MACHINE-ROUTE: the machine clients' Connect route, with an API to forward to; never in a public-only build.
  const machine = publicOnly ? undefined : machineRouteFromEnv(env);
  // LOGVIEWS-M3: each request's span, exported only when the traces endpoint is set; once, where to or why not.
  const telemetry = await startTelemetry({ env });
  logTraceExport(telemetry, log);
  const server = createSiteServer(handler, {
    telemetry,
    connections: { max, shares: env['NODE_ENV'] === 'production' },
    pages,
    ...(machine ? { machine } : {}),
    ...(redirects ? { redirects } : {}),
    sessionKey: key,
    formAction: auth?.enabled ? [auth.config.issuer.origin] : [],
  });
  await new Promise((resolve) => server.listen(port, host, () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  log(JSON.stringify({ level: 'info', msg: 'listening', host, port: address.port }));

  for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT'])) {
    proc.once(signal, () => {
      // Once the last request has closed, its span is flushed (bounded, telemetry.mjs) and the counts logged.
      server.close(() => {
        void telemetry.shutdown().then(() => {
          logTraceExportCounts(telemetry, log);
          proc.exit(0);
        });
      });
      // Keep-alive sockets would hold close() open; the mesh drains first anyway.
      server.closeIdleConnections();
      setTimeout(() => proc.exit(0), graceMs).unref();
    });
  }
  return server;
}
