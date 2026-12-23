import { describe, expect, it } from 'vitest';
import { GET as robots, prerender as robotsPrerendered } from '../../src/pages/robots.txt';
import { GET as sitemap, prerender as sitemapPrerendered } from '../../src/pages/sitemap.xml';

type Ctx = Parameters<typeof robots>[0];

const KEEP_OUT = 'User-agent: *\nAllow: /calendar.ics\nDisallow: /\nDisallow: /prefs\nDisallow: /sign-in\nDisallow: /sign-out\nDisallow: /signed-out\nDisallow: /auth/\nDisallow: /officer-area\nDisallow: /account\nDisallow: /out/\n';

describe('GET /robots.txt', () => {
  const asked = async (host: string | undefined, url = 'http://localhost/robots.txt', headers: Record<string, string> = {}) =>
    (await robots({ url: new URL(url), request: new Request(url, { headers: { ...headers, ...(host === undefined ? {} : { host }) } }) } as unknown as Ctx)) as Response;

  it('answers per host, on request, as plain text', async () => {
    expect(robotsPrerendered).toBe(false);
    const canonical = await asked('nwflmensa.us');
    expect(canonical.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await canonical.text()).toContain('Sitemap: https://nwflmensa.us/sitemap.xml');
    for (const host of ['nwflorida.us', 'canary.nwflmensa.us', 'www.nwflmensa.us']) expect(await (await asked(host)).text(), host).toBe(KEEP_OUT);
  });

  it('goes by the Host asked for, as the noindex header does, whatever the request URL or a forwarded header says', async () => {
    // Astro names the URL's host only when the edge says https; without that it is localhost.
    for (const url of ['http://localhost/robots.txt', 'https://nwflmensa.us/robots.txt', 'https://canary.nwflmensa.us/robots.txt']) {
      for (const headers of [{}, { 'x-forwarded-proto': 'http' }, { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'canary.nwflmensa.us' }]) {
        for (const host of ['nwflmensa.us', 'NWFLMensa.us']) expect(await (await asked(host, url, headers)).text(), `${host} ${url}`).toContain('Sitemap: ');
        for (const host of ['canary.nwflmensa.us', 'nwflmensa.us.evil.example', '', undefined]) expect(await (await asked(host, url, headers)).text(), `${host} ${url}`).toBe(KEEP_OUT);
      }
    }
  });
});

describe('GET /sitemap.xml', () => {
  it('is built once, as XML', async () => {
    expect(sitemapPrerendered).toBe(true);
    const res = (await sitemap({} as unknown as Ctx)) as Response;
    expect(res.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(await res.text()).toContain('<loc>https://nwflmensa.us/about</loc>');
  });
});
