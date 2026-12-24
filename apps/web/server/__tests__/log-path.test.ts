// LOGPATH-MASK: a logged path holds only the site's own words and ids, never what a caller typed. A
// request that matched a route keeps its fixed words and its UUIDs (diagnostic ids); a 404 keeps its
// first segment only if that is one of the site's words, its UUIDs, and the original length.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { routeOf } from '../../e2e/routes';
import { PARAM_ROUTES, ROUTE_WORDS, accessPath, sentPath } from '../log-path.mjs';

const U = '3f2b6c1e-8d4a-4b7f-9c2e-5a1d0e7b9f64';
const AT = '@';
const LINK = 'abcdefghijklmnopqrstuvwxyz'.slice(0, 20) + '234567';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

describe('accessPath: the path an access line holds', () => {
  const rows: [string, number | undefined, { path: string; path_len?: number; path_cut?: true }][] = [
    // A route's words and its ids, as they were.
    [`/news/${U}`, 200, { path: `/news/${U}` }],
    // A year of the newsletter, on an answer that found it, and nowhere else.
    ['/news/2015', 200, { path: '/news/2015' }],
    ['/news/2015', 404, { path: '/news/*', path_len: 10 }],
    ['/news/4321', 200, { path: '/news/*', path_len: 10 }],
    ['/read/2015', 200, { path: '/read/*', path_len: 10 }],
    [`/officer-area/approvals/${U}/publish`, 303, { path: `/officer-area/approvals/${U}/publish` }],
    [`/officer-area/events/${U}_2026-12-15`, 200, { path: `/officer-area/events/${U}_2026-12-15` }],
    [`/events/${U}.ics`, 200, { path: `/events/${U}.ics` }],
    ['/', 200, { path: '/' }],
    ['/officer-area/approval-rules', 403, { path: '/officer-area/approval-rules' }],
    // The site's own files, on an answer that served one.
    ['/_astro/Base.DvQfCHGV.css', 200, { path: '/_astro/Base.DvQfCHGV.css' }],
    ['/scripts/editor.js', 304, { path: '/scripts/editor.js' }],
    // A link's opaque id on the leaving page, on an answer that found it (2xx, 3xx).
    [`/out/${LINK}`, 200, { path: `/out/${LINK}` }],
    [`/out/${LINK}`, 303, { path: `/out/${LINK}` }],
    [`/out/${LINK}`, 404, { path: '/out/*', path_len: 31 }],
    [`/out/${LINK}`, undefined, { path: '/out/*', path_len: 31 }],
    [`/read/${LINK}`, 200, { path: '/read/*', path_len: 32 }],
    [`/out/${LINK}x`, 200, { path: '/out/*', path_len: 32 }],
    [`/out/${LINK.toUpperCase()}`, 200, { path: '/out/*', path_len: 31 }],
    // A picture's size after its id, one of four words, and nowhere else.
    [`/pictures/${U}/1024`, 200, { path: `/pictures/${U}/1024` }],
    [`/pictures/${U}/1024-jpeg`, 503, { path: `/pictures/${U}/1024-jpeg` }],
    [`/pictures/${U}/2048`, 404, { path: `/pictures/${U}/*`, path_len: 51 }],
    [`/news/${U}/1024`, 404, { path: `/news/${U}/*`, path_len: 47 }],
    // A UUID in capitals is a UUID.
    [`/news/${U.toUpperCase()}`, 200, { path: `/news/${U.toUpperCase()}` }],
    // An occurrence is a UUID and a calendar date; anything else after the UUID is masked.
    [`/officer-area/events/${U}_robin-fakename`, 200, { path: `/officer-area/events/${U}*`, path_len: 72 }],
    [`/officer-area/events/${U}_0001-23-45`, 200, { path: `/officer-area/events/${U}*`, path_len: 68 }],
    [`/officer-area/events/${U}_2026-12-15x`, 200, { path: `/officer-area/events/${U}*`, path_len: 69 }],
    // What a caller typed, on a 404: the site's words and ids kept wherever they are, the rest masked, and the length.
    ['/members/jane.fakename@example.com', 404, { path: '/*/*', path_len: 34 }],
    [`/officer-area/news/${U}/autosave`, 404, { path: `/officer-area/news/${U}/autosave`, path_len: 64 }],
    ['/robin/news/fakename', 404, { path: '/*/news/*', path_len: 20 }],
    ['/news/jane.fakename%40example.com', 404, { path: '/news/*', path_len: 33 }],
    ['/000012345', 404, { path: '/*', path_len: 10 }],
    ['/Robin%20Fakename', 404, { path: '/*', path_len: 17 }],
    [`/news/${'a'.repeat(600)}`, 404, { path: '/news/*', path_len: 606 }],
    ['/news', 404, { path: '/news', path_len: 5 }],
    [`/officer-area/news/${U}`, 404, { path: `/officer-area/news/${U}`, path_len: 55 }],
    [`/documents/${U}.pdf`, 404, { path: `/documents/${U}.pdf`, path_len: 51 }],
    ['/_astro/Base.DvQfCHGV.css', 404, { path: '/_astro/*', path_len: 25 }],
    // ...and on any other status.
    ['/news/JANE.FAKENAME%40EXAMPLE.COM', 200, { path: '/news/*', path_len: 33 }],
    ['/news/Jane.Fakename@Example.COM', 403, { path: '/news/*', path_len: 31 }],
    [`/news/${U}123456789`, 200, { path: `/news/${U}*`, path_len: 51 }],
    [`/news/123456789${U}`, 404, { path: `/news/*${U}`, path_len: 51 }],
    [`/news/${U}%40example.com`, 200, { path: `/news/${U}*`, path_len: 56 }],
    ['/newsletter/robin-fakename', 301, { path: '/newsletter/*', path_len: 26 }],
    ['/index.php', 410, { path: '/*', path_len: 10 }],
    ['/officer-area/news/..%2f..%2fadmin', 400, { path: '/officer-area/news/*', path_len: 34 }],
    ['//ok/news', 200, { path: '//*/news', path_len: 9 }],
    ['/_astro/x.123456789.css', 200, { path: '/_astro/*', path_len: 23 }],
    ['/scripts/jane.fakename@example.com', 200, { path: '/scripts/*', path_len: 34 }],
    ['/scripts/robin.fakename.js', 403, { path: '/scripts/*', path_len: 26 }],
    ['/scripts/robin.fakename', 200, { path: '/scripts/*', path_len: 23 }],
    ['/icons/Robin.Fakename.html', 200, { path: '/icons/*', path_len: 26 }],
    ['/_astro/sub/Base.DvQfCHGV.css', 200, { path: '/_astro/*/*', path_len: 29 }],
    // A file name only of the site's own shape, only in the site's file folders, only on 2xx or 304.
    // (The @ is spliced in: an address-shaped file name in this file would trip made-up-people.)
    [`/_astro/jane${AT}fakename.css`, 200, { path: '/_astro/*', path_len: 25 }],
    ['/_astro/jane%2540example.css', 200, { path: '/_astro/*', path_len: 28 }],
    ['/news/Base.DvQfCHGV.css', 200, { path: '/news/*', path_len: 23 }],
    ['/_astro/Base.DvQfCHGV.css', 301, { path: '/_astro/*', path_len: 25 }],
    ['/_astro/Base.DvQfCHGV.css', 302, { path: '/_astro/*', path_len: 25 }],
    ['/_astro/x.12345.css', 200, { path: '/_astro/*', path_len: 19 }],
    ['/_astro/x.1234.css', 200, { path: '/_astro/x.1234.css' }],
    // Read as the router reads it: percent-decoded.
    [`/%6Eews/${U}`, 200, { path: `/news/${U}`, path_len: 44 }],
    ['/news/%E0%A4%A', 200, { path: '/news/*', path_len: 14 }],
    [`/news/${U}%E0%A4`, 200, { path: `/news/${U}*`, path_len: 48 }],
    // The query, and one percent-encoded into the path, cut as before.
    ['/calendar.ics?token=abc123456', 200, { path: '/calendar.ics' }],
    ['/calendar.ics%3Ftoken=abc123456', 200, { path: '/calendar.ics' }],
    // With no status (a fault or policy line): the words and ids only, no file names.
    ['/members/jane.fakename@example.com', undefined, { path: '/*/*', path_len: 34 }],
    ['/_astro/Base.DvQfCHGV.css', undefined, { path: '/_astro/*', path_len: 25 }],
    ['/auth/callback', undefined, { path: '/auth/callback' }],
    // NEWS-RENDER R5a: a proof's page and its PDF keep their words and both ids.
    [`/officer-area/issues/${U}/proof/${U}.pdf`, 200, { path: `/officer-area/issues/${U}/proof/${U}.pdf` }],
    [`/officer-area/issues/${U}/proof/jane.fakename`, 404, { path: `/officer-area/issues/${U}/proof/*`, path_len: 77 }],
  ];
  const OLD = '/2014-awards';

  it.each(rows)('%s (%s)', (pathname, status, expected) => {
    expect(accessPath(pathname, status)).toEqual(expected);
  });

  // SHOULD 2: an old-site URL the table answered is logged as its table key (the table holds no names).
  it('logs an old URL the table answered by its table key, with the original length', () => {
    expect(accessPath('/mobile/2014-Awards.html', 301, OLD)).toEqual({ path: OLD, path_len: 24 });
    expect(accessPath(OLD, 301, OLD)).toEqual({ path: OLD });
    expect(accessPath('/2014-awards.html', 301, undefined)).toEqual({ path: '/*', path_len: 17 });
  });

  it('cuts a kept path longer than 512 characters, says it did, and gives the original length', () => {
    const long = `/news${`/${U}`.repeat(20)}`;
    expect(long.length).toBeGreaterThan(512);
    expect(accessPath(long, 200)).toEqual({ path: long.slice(0, 512), path_cut: true, path_len: long.length });
  });
});

describe('sentPath: the path as it was asked for, where the URL reads it as another', () => {
  it.each<[string, string, number, object]>([
    // [as sent, as the URL resolves it, the status, what the line adds]
    ['/x/../officer-area', '/officer-area', 404, { sent: '/*/../officer-area' }],
    ['/news/./x/%2E%2e/more?code=SECRET', '/news/more', 200, { sent: '/news/./*/../more' }],
    [`/jane.fakename%40example.com/../news/${U}#SECRET`, `/news/${U}`, 200, { sent: `/*/../news/${U}` }],
    ['/news/..', '/', 200, { sent: '/news/..' }],
    // Nothing to add: the same path, or one that is masked to the same.
    ['/news?q=1', '/news', 200, {}],
    ['/a\\b', '/a%5Cb', 400, {}],
    ['//ok/news', '//ok/news', 404, {}],
    // No path on this site: the line for that says no more (siteServer.mjs).
    ['*', '', 400, {}],
    ['http://example.org/robin.fakename', '', 400, {}],
  ])('%s', (target, pathname, status, expected) => {
    expect(sentPath(target, pathname, status)).toEqual(expected);
  });

  it('cuts it as the path itself is cut', () => {
    const { sent } = sentPath(`/x/..${'/news'.repeat(200)}`, '/news'.repeat(200), 404);
    expect(sent).toBe(`/*/..${'/news'.repeat(200)}`.slice(0, 512));
  });
});

describe('the corpus: every access line LOGSHAPE-1130 captured', () => {
  const corpus = JSON.parse(readFileSync(new URL('./fixtures/access-paths.json', import.meta.url), 'utf8')) as { lines: [string, string, number][] };
  const routes = new Set(
    readdirSync('src/pages', { recursive: true })
      .map(String)
      .filter((f) => /\.(astro|ts)$/.test(f))
      .map(routeOf),
  );
  const masked = corpus.lines.map(([, path, status]) => ({ before: path, status, after: accessPath(path, status) }));

  it('keeps no email, name or run of five or more digits outside a UUID, on any status', () => {
    expect(corpus.lines.length).toBeGreaterThan(150);
    for (const { before, after } of masked) {
      const text = JSON.stringify(after);
      expect(text, before).not.toMatch(/@|%40|%20|fakename|robin/i);
      expect(text.replace(UUID, ''), before).not.toMatch(/\d{5}/);
    }
  });

  it('logs every 2xx and 3xx line on a route of words and UUIDs byte for byte as before', () => {
    const kept = masked.filter(({ before, status }) => status >= 200 && status < 400 && routes.has(before.replace(UUID, '[id]')));
    expect(kept.length).toBeGreaterThan(100);
    for (const { before, after } of kept) expect(JSON.stringify(after), before).toBe(JSON.stringify({ path: before }));
  });

  it('logs the site’s own files it served, and an event occurrence, as before', () => {
    const files = masked.filter(({ before, status }) => status === 200 && /^\/(_astro|scripts|icons)\/|_\d{4}-\d{2}-\d{2}$/.test(before));
    expect(files.length).toBeGreaterThan(10);
    for (const { before, after } of files) expect(after, before).toEqual({ path: before });
  });
});

describe('ROUTE_WORDS: the words a logged path may keep', () => {
  it('holds every fixed segment of every page and endpoint, and every folder and file at the top of public/', () => {
    const fromPages = readdirSync('src/pages', { recursive: true })
      .map(String)
      .filter((f) => /\.(astro|ts)$/.test(f))
      .flatMap((f) => routeOf(f).split('/'))
      .filter((s) => s !== '' && !s.includes('['));
    const fromPublic = readdirSync('public');
    for (const word of [...fromPages, ...fromPublic, '_astro']) expect(ROUTE_WORDS.has(word), word).toBe(true);
  });

  // SHOULD 3: a route with a [param] says what its id looks like, so a new one is decided on, not masked unseen.
  it('declares the id shape of every [param] route in src/pages, and of nothing else', () => {
    const params = readdirSync('src/pages', { recursive: true })
      .map(String)
      .filter((f) => /\.(astro|ts)$/.test(f))
      .map(routeOf)
      .filter((r) => r.includes('['));
    expect(params.length).toBeGreaterThan(10);
    expect(Object.keys(PARAM_ROUTES).sort()).toEqual([...new Set(params)].sort());
    for (const shape of Object.values(PARAM_ROUTES)) expect(['uuid', 'occurrence', 'link', 'year']).toContain(shape);
  });

  it('holds no word that is an address, a run of five digits or a space', () => {
    for (const word of ROUTE_WORDS) expect(word).toMatch(/^[a-z0-9_][a-z0-9._-]*$/i);
    for (const word of ROUTE_WORDS) expect(word).not.toMatch(/\d{5}/);
  });
});
