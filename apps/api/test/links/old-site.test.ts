// The group's earlier site: its addresses are not linked from a newsletter (src/links/old-site.ts).
import { describe, expect, it } from 'vitest';
import { isOldSite, isOldSiteUrl } from '../../src/links/old-site.js';

describe('isOldSite', () => {
  it.each(['nwflorida.us', 'www.nwflorida.us', 'news.nwflorida.us', 'nwflorida.us.mensa.org', 'www.nwflorida.us.mensa.org', 'nwflorida.example', 'www.nwflorida.example', 'NWFlorida.US', 'nwflorida.us.', 'nwflorida.us:443'])(
    'is true for a web link to %s: one whole label is the name',
    (host) => {
      expect(isOldSite({ kind: 'web', host })).toBe(true);
    },
  );

  it.each(['nwflmensa.us', 'www.nwflmensa.us', 'us.mensa.org', 'www.us.mensa.org', 'secure.us.mensa.org', 'nwfloridanews.example', 'my-nwflorida.example', 'nwflorida-news.example', 'example.org'])('is false for %s', (host) => {
    expect(isOldSite({ kind: 'web', host })).toBe(false);
  });

  it('is false for an email address: that is no link to a page', () => {
    expect(isOldSite({ kind: 'mail', host: 'nwflorida.us' })).toBe(false);
  });
});

describe('isOldSiteUrl', () => {
  it('reads the host of an address as written', () => {
    for (const url of ['https://www.nwflorida.us/calendar.html', 'https://NWFLORIDA.example', 'https://nwflorida.us.mensa.org/news']) expect(isOldSiteUrl(url), url).toBe(true);
    for (const url of ['https://secure.us.mensa.org/nwflorida/', 'https://nwflmensa.us/', 'mailto:games@nwflorida.us', 'not an address', '']) expect(isOldSiteUrl(url), url).toBe(false);
  });
});
