// The hosts this site answers to, in one place: Astro's security.allowedDomains
// (astro.config.mjs) trusts them to set the request's origin, and publicOrigin
// (src/lib/origin.ts) trusts only them when a page builds an absolute URL.

import { siteProfile } from './auth-config.mjs';

/** @typedef {{ hostname: string, protocol: 'http' | 'https' }} PublicHost */

/**
 * The site's own address, the one search engines may list (src/lib/seo.ts, siteServer.mjs). The old domain,
 * nwflorida.us, is to redirect here.
 */
export const CANONICAL_HOST = 'nwflmensa.us';

/**
 * Whether a Host header asks for the site at its own address.
 *
 * @param {string | undefined} host
 */
export const isCanonicalHost = (host) => host?.toLowerCase() === CANONICAL_HOST;

/** The fallback with no SITE_ORIGIN profile: for addresses only. In production sign-in needs SITE_ORIGIN itself (auth-config.mjs). */
export const DEFAULT_SITE = `https://${CANONICAL_HOST}`;

/**
 * S2: SITE_ORIGIN, when it names one of the sign-in profiles (server/auth-config.mjs).
 *
 * @param {Record<string, string | undefined>} env
 * @returns {string | undefined}
 */
export function profileSite(env) {
  const origin = env['SITE_ORIGIN'];
  return siteProfile(origin) ? origin : undefined;
}

/**
 * The configured site, where every other Host falls back to: the SITE_ORIGIN profile, else DEFAULT_SITE.
 *
 * @param {Record<string, string | undefined>} env
 */
export const siteFor = (env) => profileSite(env) ?? DEFAULT_SITE;

/** The configured site for this process (Astro's `site` at build; the server's fallback at run time). */
export const SITE = siteFor(process.env);

/** @type {readonly PublicHost[]} */
export const PUBLIC_HOSTS = [
  { hostname: 'nwflorida.us', protocol: 'https' },
  { hostname: 'www.nwflorida.us', protocol: 'https' },
  { hostname: 'canary.nwflorida.us', protocol: 'https' },
  // The site's own domain; the ones above are the earlier site's, which are to redirect here.
  { hostname: 'nwflmensa.us', protocol: 'https' },
  { hostname: 'www.nwflmensa.us', protocol: 'https' },
  { hostname: 'canary.nwflmensa.us', protocol: 'https' },
];

/**
 * Local runs: `npm start` in Chromium over http://localhost (which keeps Secure
 * cookies on loopback), and the e2e suite through its TLS edge.
 *
 * @type {readonly PublicHost[]}
 */
export const LOCAL_HOSTS = [
  { hostname: 'localhost', protocol: 'http' },
  { hostname: 'localhost', protocol: 'https' },
];
