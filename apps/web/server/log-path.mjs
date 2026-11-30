// @ts-check
// LOGPATH-MASK: the path a log line holds. A path is the caller's own text (a 404 can carry an
// address, a number or a name), so a line keeps only the site's own words and its ids, by the shape
// of each segment: the server never learns which Astro route matched, and the routes carry nothing
// else (their params are UUIDs). Anything else in a segment becomes "*". A 404 matched no route, so it
// keeps its first segment only if that is one of our words, plus its ids and the original length.

/**
 * Every fixed segment of the site's routes (src/pages), the server's own (/healthz, /500.html, the
 * old names it renames, the machine route's two services) and the folders and files at the top of
 * public/ and Astro's build. Pinned to src/pages and public/ by log-path.test.ts.
 */
export const ROUTE_WORDS = new Set([
  '404', '500', '500.html', 'about', 'account', 'approval-rules', 'approvals', 'auth', 'autosave', 'calendar',
  'calendar.ics', 'callback', 'documents', 'event', 'events', 'events.ics', 'finances', 'gone', 'governance',
  'healthz', 'help', 'home-screen', 'join', 'member-records', 'minutes', 'more', 'new', 'news', 'newsletter',
  'officer-area', 'officers', 'out', 'prefs', 'preview', 'privacy', 'publish', 'read', 'robots.txt', 'search',
  'series', 'sign-in', 'sign-out', 'sign-ups', 'signed-out', 'sitemap.xml', 'take-down',
  '_astro', 'fonts', 'icons', 'licences', 'manifest.webmanifest', 'scripts',
  'nwfl.mensa.v1.LinkCheckService', 'nwfl.mensa.v1.NewsletterService',
]);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A route's id: a UUID, an event occurrence (<uuid>_<date>), or a document's or event's file (<uuid>.pdf, .ics). */
const ID = new RegExp(`^${UUID}(?:_\\d{4}-\\d{2}-\\d{2}|\\.pdf|\\.ics)?$`, 'i');
const UUIDS = new RegExp(`(${UUID})`, 'i');

/** The folders of the site's own files, kept by name on an answer that served one. */
const FILE_FOLDERS = new Set(['_astro', 'fonts', 'icons', 'licences', 'scripts']);
const FILE_NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:css|js|mjs|map|woff2?|png|svg|ico|webp|avif|jpe?g|txt)$/;

const MASK = '*';
/** The longest path a line holds (SIGNIN-SLOW); a longer one is cut, and the line says so. */
export const ACCESS_PATH_MAX = 512;

/**
 * LG-N3: a URL's pathname, cut at a query or fragment, or one percent-encoded into it (%3F, %23),
 * which the pathname keeps and decoding would turn back into one.
 *
 * @param {string} pathname
 * @returns {string}
 */
function logPath(pathname) {
  return pathname.replace(/[?#][\s\S]*$|%(3f|23)[\s\S]*$/i, '');
}

/** @param {string} segment */
function decoded(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/**
 * A segment that is no word of ours: its ids kept, the rest masked.
 *
 * @param {string} segment decoded
 */
function idsOnly(segment) {
  if (ID.test(segment)) return segment;
  return segment
    .split(UUIDS)
    .map((part, i) => (i % 2 === 1 ? part : part === '' ? '' : MASK))
    .join('');
}

/**
 * The path a log line holds, from a request's pathname and the status it was answered with (none
 * for a fault or policy line). path_len, the original length, is there on a 404 and whenever the
 * path was masked or cut.
 *
 * @param {string} pathname
 * @param {number | undefined} status
 * @returns {{ path: string, path_len?: number, path_cut?: true }}
 */
export function accessPath(pathname, status) {
  const original = logPath(pathname);
  const noRoute = status === 404;
  const served = status !== undefined && ((status >= 200 && status < 300) || status === 304);
  const segments = original.split('/');
  const masked = segments
    .map((raw, i) => {
      if (raw === '') return raw;
      const segment = decoded(raw);
      if (segment === undefined) return MASK;
      if (ROUTE_WORDS.has(segment) && !(noRoute && i > 1)) return segment;
      if (served && segments.length === 3 && i === 2 && FILE_FOLDERS.has(String(segments[1])) && FILE_NAME.test(segment) && !/\d{5}/.test(segment)) return segment;
      return idsOnly(segment);
    })
    .join('/');
  const cut = masked.length > ACCESS_PATH_MAX;
  const path = cut ? masked.slice(0, ACCESS_PATH_MAX) : masked;
  return { path, ...(noRoute || path !== original ? { path_len: original.length } : {}), ...(cut ? { path_cut: true } : {}) };
}
