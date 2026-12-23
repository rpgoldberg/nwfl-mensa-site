// On request, as the answer depends on the Host the reader asked for: read as src/lib/origin.ts and the noindex
// header (server/siteServer.mjs) read it, never from Astro.url, which names it only when the edge forwarded https.
import type { APIRoute } from 'astro';
import { CANONICAL_HOST, isCanonicalHost } from '../../server/public-hosts.mjs';
import { robotsTxt } from '../lib/seo';

export const prerender = false;

export const GET: APIRoute = ({ request }) => {
  const host = request.headers.get('host') ?? '';
  return new Response(robotsTxt(isCanonicalHost(host) ? CANONICAL_HOST : host), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
};
