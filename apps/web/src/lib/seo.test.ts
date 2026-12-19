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
      expect(robotsTxt(host), host).toBe('User-agent: *\nAllow: /calendar.ics\nDisallow: /\n');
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
