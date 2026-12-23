// robots.txt and sitemap.xml (R16). Only the canonical host is indexed; any
// other (www before Cloudflare redirects it, the canary, a local run) asks
// search engines to stay out, so no copy of the site competes with it. The
// calendar feed stays fetchable (Google Calendar refuses a feed robots.txt
// blocks); the feed itself carries X-Robots-Tag: noindex. A line the edge adds above these can allow what
// they disallow, so every answer on another host carries that header too (server/siteServer.mjs, HOST-NOINDEX).
import { CANONICAL_HOST } from '../../server/public-hosts.mjs';
import { MORE_PAGES, PRIVACY } from './site';

export { CANONICAL_HOST };

/**
 * ROBOTS-SIGNIN: never for a crawler, on any host. Each is named, "Disallow: /" or not: the edge puts "Allow: /"
 * above our lines, and between the two a crawler may choose Allow (RFC 9309), so it followed Sign in.
 */
const KEEP_OUT = [
  'Disallow: /prefs',
  'Disallow: /sign-in',
  'Disallow: /sign-out',
  'Disallow: /signed-out',
  'Disallow: /auth/',
  'Disallow: /officer-area',
  'Disallow: /account',
  // LINKS L4: the leaving page, one per link, never for a search engine.
  'Disallow: /out/',
];

export function robotsTxt(host: string): string {
  if (host !== CANONICAL_HOST) return ['User-agent: *', 'Allow: /calendar.ics', 'Disallow: /', ...KEEP_OUT, ''].join('\n');
  return ['User-agent: *', ...KEEP_OUT, '', `Sitemap: https://${CANONICAL_HOST}/sitemap.xml`, ''].join('\n');
}

/** Home, the sections, the public help pages and the privacy page, as absolute https URLs. Never the error page. */
export function sitemapXml(): string {
  const urls = ['/', ...MORE_PAGES.map((p) => p.path), PRIVACY.path].map((path) => `  <url><loc>https://${CANONICAL_HOST}${path}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...urls, '</urlset>', ''].join('\n');
}
