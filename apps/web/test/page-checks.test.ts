// No page without its layout and accessibility checks: every page under src/pages/ stands in exactly one place, the
// pages every spec walks (e2e/pages.ts) or one of the lists of e2e/page-checks.ts. A new page fails here until it is
// placed, and so does a place whose page is gone.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NO_PAGE, OPENED, REAL_STACK, addressOf, misplaced } from '../e2e/page-checks';
import { ALL_PAGES } from '../e2e/pages';
import { patternOf, routeOf } from '../e2e/routes';

const PAGES = 'src/pages';
const files = readdirSync(PAGES, { recursive: true }).map(String).filter((f) => f.endsWith('.astro'));
const pages = files.map(routeOf);
const places = { ALL_PAGES, OPENED: Object.keys(OPENED), REAL_STACK: Object.keys(REAL_STACK), NO_PAGE: Object.keys(NO_PAGE) };

describe('every page has its checks (e2e/page-checks.ts)', () => {
  it('places every page under src/pages/ exactly once, and nothing that is no page', () => {
    expect(pages.length).toBeGreaterThan(60);
    expect(misplaced(pages, places)).toEqual([]);
  });

  it('sees a new page, one that is gone, and one placed twice', () => {
    expect(misplaced([...pages, '/made-up'], places)).toEqual(['/made-up: in no list']);
    expect(misplaced(pages.filter((p) => p !== '/account'), places)).toEqual(['/account: in OPENED, but no page']);
    expect(misplaced(pages, { ...places, NO_PAGE: [...places.NO_PAGE, '/news'] })).toEqual(['/news: in ALL_PAGES, NO_PAGE']);
  });

  it('gives each page it opens an address of that very page', () => {
    for (const route of Object.keys(OPENED)) {
      const at = addressOf(route).replace('<set>', 'a').replace('<picture>', 'b');
      expect(at, route).toMatch(/^\/[^<>]*$/);
      if (route !== '/404') expect(patternOf(at), route).toBe(route);
    }
  });

  it('names, for a page of the real stack, a spec that opens it and runs axe and the width check there', () => {
    for (const [route, { spec, opens }] of Object.entries(REAL_STACK)) {
      const file = `e2e/editor-real/${spec}.spec.ts`;
      expect(existsSync(file), file).toBe(true);
      const source = readFileSync(file, 'utf8');
      expect(source, `${route} in ${file}`).toContain(opens);
      // At its usual size, and at the largest text on a phone (e2e/words.ts), axe with both.
      expect(source, file).toMatch(/new AxeBuilder\(/);
      expect(source, file).toMatch(/expect\.soft\(await largestText\(/);
    }
  });

  it('has the one spec that opens every page of OPENED, whatever is in it', () => {
    const source = readFileSync('e2e/every-page.spec.ts', 'utf8');
    expect(source).toMatch(/Object\.entries\(OPENED\)/);
    expect(source).not.toMatch(/\.skip\(|\.only\(|\.fixme\(/);
    // Nobody is left out for want of a person: each one named in the list has a test.
    expect(source).toMatch(/new Set\(Object\.values\(OPENED\)\.map\(\(\{ as \}\) => as\)\)/);
  });

  it('takes for no page only what sends a reader who opens it on to another', () => {
    for (const route of Object.keys(NO_PAGE)) {
      const source = readFileSync(`${PAGES}/${files.find((f) => routeOf(f) === route)}`, 'utf8');
      expect(source, route).toMatch(/if \(gate === 'ok' && Astro\.request\.method !== 'POST'\) return Astro\.redirect\(/);
    }
  });
});
