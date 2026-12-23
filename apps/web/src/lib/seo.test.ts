import { describe, expect, it } from 'vitest';
import { CANONICAL_HOST, robotsTxt, sitemapXml } from './seo';

describe('robots.txt', () => {
  it('lets search engines index the canonical host, apart from sign-in, the reader controls and the leaving page (LINKS L4)', () => {
    expect(CANONICAL_HOST).toBe('nwflmensa.us');
    expect(robotsTxt('nwflmensa.us')).toBe(
      ['User-agent: *', 'Disallow: /prefs', 'Disallow: /sign-in', 'Disallow: /sign-out', 'Disallow: /signed-out', 'Disallow: /auth/', 'Disallow: /officer-area', 'Disallow: /account', 'Disallow: /out/', '', 'Sitemap: https://nwflmensa.us/sitemap.xml', ''].join('\n'),
    );
  });

  it('keeps every other host, the canary included, out of search engines, but lets Google Calendar fetch the feed', () => {
    for (const host of ['canary.nwflmensa.us', 'www.nwflmensa.us', 'nwflorida.us', 'www.nwflorida.us', 'canary.nwflorida.us', 'localhost']) {
      expect(robotsTxt(host), host).toBe('User-agent: *\nAllow: /calendar.ics\nDisallow: /\nDisallow: /prefs\nDisallow: /sign-in\nDisallow: /sign-out\nDisallow: /signed-out\nDisallow: /auth/\nDisallow: /officer-area\nDisallow: /account\nDisallow: /out/\n');
    }
  });

  it('does not block the feed on the canonical host', () => {
    const lines = robotsTxt('nwflmensa.us').split('\n');
    expect(lines).not.toContain('Disallow: /');
    expect(lines).not.toContain('Disallow: /calendar.ics');
    expect(lines.filter((l) => l.startsWith('Disallow:')).every((l) => !'/calendar.ics'.startsWith(l.slice('Disallow: '.length)))).toBe(true);
  });
});

describe('sitemap.xml', () => {
  const xml = sitemapXml();
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);

  it('is a sitemap of absolute https URLs on the canonical host', () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
    for (const url of urls) expect(url).toMatch(/^https:\/\/nwflmensa\.us\//);
  });

  it('lists the nine sections, Search, Help, the home-screen how-to and Privacy, and nothing behind sign-in', () => {
    expect(urls).toEqual(
      ['/', '/about', '/join', '/officers', '/governance', '/news', '/minutes', '/events', '/finances', '/search', '/help', '/home-screen', '/privacy'].map((p) => `https://nwflmensa.us${p}`),
    );
  });

  it('never lists the error page (LAUNCH-FIX-1)', () => {
    expect(urls).not.toContain('https://nwflmensa.us/500');
  });
});

// ROBOTS-SIGNIN: the edge puts "Allow: /" above our lines, and a crawler takes the longest rule that matches, Allow on a tie:
// "Disallow: /" alone then keeps nobody out, and crawlers followed Sign in. Each such path is named, on every host.
describe('robots.txt under a line that allows everything', () => {
  /** Whether a crawler may fetch the path: the longest matching rule, Allow on a tie (RFC 9309 2.2.2). */
  const mayFetch = (robots: string, path: string): boolean => {
    let best = { length: -1, allow: true };
    for (const [, verb, rule] of robots.matchAll(/^(Allow|Disallow): (\S+)$/gm)) {
      if (!path.startsWith(rule!)) continue;
      const allow = verb === 'Allow';
      if (rule!.length > best.length || (rule!.length === best.length && allow)) best = { length: rule!.length, allow };
    }
    return best.allow;
  };
  it.each([CANONICAL_HOST, 'canary.nwflmensa.us', 'www.nwflmensa.us', 'localhost'])('keeps crawlers from signing in on %s', (host) => {
    const robots = `User-agent: *\nAllow: /\n\n${robotsTxt(host)}`;
    for (const path of ['/sign-in', '/sign-in?return=%2F', '/sign-out', '/signed-out', '/auth/callback', '/account', '/officer-area/news', '/prefs', '/out/abc']) expect(mayFetch(robots, path), path).toBe(false);
    expect(mayFetch(robots, '/calendar.ics')).toBe(true);
  });
  it('still asks for the whole site to be left alone on any other host', () => {
    expect(mayFetch(robotsTxt('canary.nwflmensa.us'), '/news')).toBe(false);
    expect(mayFetch(robotsTxt(CANONICAL_HOST), '/news')).toBe(true);
  });
});
