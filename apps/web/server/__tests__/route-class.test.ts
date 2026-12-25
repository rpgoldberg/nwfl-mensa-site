// LOGVIEWS-M3: a request span is named by the site's ROUTE CLASS, one word from a fixed list, never a
// path: the class says which kind of page was asked for, and nothing a caller typed can reach it.
import { readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { routeOf } from '../../e2e/routes';
import { METHOD_WORDS, ROUTE_CLASSES, methodWord, routeClass } from '../route-class.mjs';

const U = '3f2b6c1e-8d4a-4b7f-9c2e-5a1d0e7b9f64';
const AT = '@';

describe('ROUTE_CLASSES', () => {
  it('is a fixed list of lower-case words, never a path, with `other` for anything unmatched', () => {
    expect(ROUTE_CLASSES.length).toBeGreaterThan(20);
    for (const word of ROUTE_CLASSES) expect(word).toMatch(/^[a-z][a-z-]{0,31}$/);
    expect(new Set(ROUTE_CLASSES).size).toBe(ROUTE_CLASSES.length);
    expect(ROUTE_CLASSES).toContain('other');
    expect(Object.isFrozen(ROUTE_CLASSES)).toBe(true);
  });

  it('gives every page in src/pages a class of its own kind, never `other` (a new page is decided on)', () => {
    const files = readdirSync('src/pages', { recursive: true })
      .map(String)
      .filter((f) => /\.(astro|ts)$/.test(f));
    expect(files.length).toBeGreaterThan(50);
    for (const file of files) {
      const path = routeOf(file).replaceAll('[id]', U).replaceAll('[job]', U).replaceAll('[year]', '2015');
      expect(routeClass(path), file).not.toBe('other');
    }
  });
});

describe('routeClass', () => {
  const rows: [string, string][] = [
    ['/', 'home'],
    ['/index.html', 'home'],
    ['/about', 'about'],
    ['/about.html', 'about'],
    ['/news', 'news'],
    ['/news/2015', 'news'],
    ['/news/20150', 'other'],
    ['/news/jane', 'other'],
    [`/news/${U}`, 'other'],
    ['/events', 'events'],
    [`/events/${U}_2026-12-15`, 'event'],
    [`/events/${U}.ics`, 'calendar-feed'],
    ['/calendar.ics', 'calendar-feed'],
    ['/events.ics', 'calendar-feed'],
    [`/documents/${U}.pdf`, 'document'],
    [`/pictures/${U}/1024`, 'picture'],
    ['/pictures', 'other'],
    [`/read/${U}`, 'read'],
    ['/out/abcdefghijklmnopqrstuvwxyz', 'out'],
    ['/sign-in', 'sign-in'],
    ['/sign-out', 'sign-out'],
    ['/sign-out/again', 'sign-out'],
    ['/signed-out', 'signed-out'],
    ['/auth/callback', 'auth-callback'],
    ['/account', 'account'],
    ['/prefs', 'prefs'],
    ['/404', 'error-page'],
    ['/500.html', 'error-page'],
    ['/gone', 'gone'],
    ['/robots.txt', 'robots'],
    ['/sitemap.xml', 'sitemap'],
    ['/_astro/Base.DvQfCHGV.css', 'asset'],
    ['/fonts/x.woff2', 'asset'],
    ['/manifest.webmanifest', 'asset'],
    ['/officer-area', 'officer-area'],
    ['/officer-area/', 'officer-area'],
    [`/officer-area/issues/${U}/proof/${U}.pdf`, 'officer-issues'],
    ['/officer-area/approval-rules', 'officer-approval-rules'],
    ['/officer-area/events/new', 'officer-events'],
    ['/officer-area/member-records', 'officer-member-records'],
    // What a caller typed is never a class: an unknown path, an address, a query, an unknown officer section.
    [`/members/jane.fakename${AT}example.com`, 'other'],
    ['/news?x=1', 'other'],
    ['/officer-area/payroll', 'other'],
    ['/events/a/b', 'other'],
    ['', 'other'],
    ['/ABOUT', 'other'],
  ];

  it.each(rows)('%s -> %s', (path, word) => {
    expect(routeClass(path)).toBe(word);
    expect(ROUTE_CLASSES).toContain(word);
  });

  it('is `other` for no path at all', () => {
    expect(routeClass(undefined)).toBe('other');
  });
});

describe('methodWord', () => {
  it('keeps a standard method and turns anything else into OTHER', () => {
    for (const m of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'CONNECT', 'TRACE']) expect(methodWord(m)).toBe(m);
    expect(methodWord('get')).toBe('OTHER');
    expect(methodWord(`PROPFIND${AT}x`)).toBe('OTHER');
    expect(methodWord(undefined)).toBe('OTHER');
    expect(METHOD_WORDS).toContain('OTHER');
  });
});
