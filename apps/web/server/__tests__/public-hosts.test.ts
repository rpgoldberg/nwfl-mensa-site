import { describe, expect, it } from 'vitest';
import { CANONICAL_HOST, DEFAULT_SITE, PUBLIC_HOSTS, SITE, profileSite, siteFor } from '../public-hosts.mjs';

describe('SITE, the fallback origin (S2)', () => {
  it('is the SITE_ORIGIN profile when one is set and valid', () => {
    expect(siteFor({ SITE_ORIGIN: 'https://canary.nwflmensa.us' })).toBe('https://canary.nwflmensa.us');
    expect(siteFor({ SITE_ORIGIN: 'https://nwflmensa.us' })).toBe('https://nwflmensa.us');
    expect(profileSite({ SITE_ORIGIN: 'https://canary.nwflmensa.us' })).toBe('https://canary.nwflmensa.us');
  });

  it('is https://nwflmensa.us otherwise', () => {
    expect(DEFAULT_SITE).toBe('https://nwflmensa.us');
    for (const SITE_ORIGIN of [undefined, '', 'https://nwflorida.us/', 'https://evil.example', '__proto__', 'https://canary.nwflmensa.us/']) {
      expect(siteFor({ SITE_ORIGIN }), String(SITE_ORIGIN)).toBe('https://nwflmensa.us');
      expect(profileSite({ SITE_ORIGIN }), String(SITE_ORIGIN)).toBeUndefined();
    }
  });

  it("is the site's own address, one it answers to, and the earlier addresses are still answered: they redirect", () => {
    expect(new URL(DEFAULT_SITE).host).toBe(CANONICAL_HOST);
    const hosts = PUBLIC_HOSTS.map(({ hostname }) => hostname);
    for (const host of [CANONICAL_HOST, 'nwflorida.us', 'www.nwflorida.us']) expect(hosts).toContain(host);
  });

  it('is read from the environment once, at load', () => {
    expect(SITE).toBe(siteFor(process.env));
  });
});
