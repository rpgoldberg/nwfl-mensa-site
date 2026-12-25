// @ts-check
// LOGVIEWS-M3: the ROUTE CLASS a request span is named by. One word from a fixed list, chosen by the
// shape of the decoded path, never the path itself: a class says which kind of page was asked for, and
// nothing a caller typed can reach it. A path that fits no class is `other`. route-class.test.ts pins
// every page in src/pages to a class that is not `other`, so a new page is decided on.

/** The site's route classes: lower-case words, no path, no id. */
export const ROUTE_CLASSES = Object.freeze([
  'home', 'about', 'account', 'asset', 'auth-callback', 'calendar-feed', 'document', 'error-page', 'event', 'events',
  'finances', 'gone', 'governance', 'help', 'home-screen', 'join', 'machine', 'minutes', 'more', 'news', 'officers',
  'old-site', 'out', 'picture', 'prefs', 'privacy', 'read', 'renamed', 'robots', 'search', 'sign-in', 'sign-out', 'signed-out',
  'sitemap',
  'officer-area', 'officer-approval-rules', 'officer-approvals', 'officer-events', 'officer-figures', 'officer-issues',
  'officer-member-records', 'officer-news', 'officer-pictures', 'officer-sign-ups',
  'other',
]);

/** The pages that answer one fixed path (and its .html form), by their class. */
const FIXED = new Map([
  ['/', 'home'],
  ['/index', 'home'],
  ['/about', 'about'],
  ['/account', 'account'],
  ['/auth/callback', 'auth-callback'],
  ['/calendar.ics', 'calendar-feed'],
  ['/events.ics', 'calendar-feed'],
  ['/404', 'error-page'],
  ['/500', 'error-page'],
  ['/events', 'events'],
  ['/finances', 'finances'],
  ['/gone', 'gone'],
  ['/governance', 'governance'],
  ['/help', 'help'],
  ['/home-screen', 'home-screen'],
  ['/join', 'join'],
  ['/minutes', 'minutes'],
  ['/more', 'more'],
  ['/news', 'news'],
  ['/officers', 'officers'],
  ['/prefs', 'prefs'],
  ['/privacy', 'privacy'],
  ['/robots.txt', 'robots'],
  ['/search', 'search'],
  ['/sign-in', 'sign-in'],
  ['/sign-out', 'sign-out'],
  ['/sign-out/again', 'sign-out'],
  ['/signed-out', 'signed-out'],
  ['/sitemap.xml', 'sitemap'],
  ['/manifest.webmanifest', 'asset'],
  ['/officer-area', 'officer-area'],
]);

/** The pages that take one id segment (src/pages/<folder>/[id]...), by shape. Order matters: .ics before the page. */
const SHAPED = /** @type {const} */ ([
  [/^\/events\/[^/]+\.ics$/, 'calendar-feed'],
  [/^\/events\/[^/]+$/, 'event'],
  [/^\/documents\/[^/]+\.pdf$/, 'document'],
  [/^\/read\/[^/]+$/, 'read'],
  [/^\/pictures\/[^/]+\/[^/]+$/, 'picture'],
  [/^\/out\/[^/]+$/, 'out'],
  // The newsletter's issues of one year.
  [/^\/news\/[0-9]{4}$/, 'news'],
  [/^\/(?:_astro|fonts|icons|licences|scripts)\//, 'asset'],
]);

/** The officer area's sections (src/pages/officer-area/<section>), each its own class, whatever lies below it. */
const OFFICER_SECTIONS = new Set(['approval-rules', 'approvals', 'events', 'figures', 'issues', 'member-records', 'news', 'pictures', 'sign-ups']);

/**
 * The route class of a decoded, normalised path (path.mjs readPath): `other` for none.
 *
 * @param {string | undefined} path
 * @returns {string}
 */
export function routeClass(path) {
  if (path === undefined || !path.startsWith('/')) return 'other';
  // A page's .html form, and a folder's trailing slash, are the same page.
  const page = path === '/' ? '/' : path.replace(/\.html$/, '').replace(/\/$/, '');
  const fixed = FIXED.get(page);
  if (fixed !== undefined) return fixed;
  for (const [shape, word] of SHAPED) if (shape.test(path)) return word;
  const section = /^\/officer-area\/([^/]+)(?:\/|$)/.exec(page)?.[1];
  if (section !== undefined && OFFICER_SECTIONS.has(section)) return `officer-${section}`;
  return 'other';
}

/** The request methods a span names; anything else is OTHER. */
export const METHOD_WORDS = Object.freeze(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'CONNECT', 'TRACE', 'OTHER']);
const METHODS = new Set(METHOD_WORDS);

/**
 * @param {string | undefined} method
 * @returns {string}
 */
export function methodWord(method) {
  return method !== undefined && METHODS.has(method) ? method : 'OTHER';
}
