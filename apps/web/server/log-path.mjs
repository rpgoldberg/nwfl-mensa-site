// @ts-check
// LOGPATH-MASK: the path a log line holds. A path is the caller's own text (a 404 can carry an
// address, a number or a name), so a line keeps only the site's own words and its ids, by the shape
// of each segment: the server never learns which Astro route matched, and the routes carry nothing
// else (their params are ids, PARAM_ROUTES). Anything else in a segment becomes "*", and a 404 also
// gives the original length.

/**
 * Every fixed segment of the site's routes (src/pages), the server's own (/healthz, /500.html, the
 * old names it renames, the machine route's two services) and the folders and files at the top of
 * public/ and Astro's build. Pinned to src/pages and public/ by log-path.test.ts.
 */
export const ROUTE_WORDS = new Set([
  '404', '500', '500.html', 'about', 'account', 'add', 'again', 'approval-rules', 'approvals', 'auth', 'autosave', 'calendar',
  'calendar.ics', 'callback', 'choices', 'documents', 'download', 'event', 'events', 'events.ics', 'figures', 'finals', 'finances', 'freeze', 'gone', 'governance',
  'healthz', 'help', 'home-screen', 'issues', 'join', 'keep', 'layout', 'member-records', 'membership', 'minutes', 'more', 'new', 'news', 'newsletter',
  'officer-area', 'officers', 'out', 'pictures', 'prefs', 'preview', 'privacy', 'proof', 'publish', 'read', 'robots.txt', 'rule', 'search',
  'series', 'sign', 'sign-in', 'sign-out', 'sign-ups', 'signed-out', 'sitemap.xml', 'take-down', 'tick', 'treasurer',
  '_astro', 'fonts', 'icons', 'licences', 'manifest.webmanifest', 'scripts',
  'nwfl.mensa.v1.LinkCheckService', 'nwfl.mensa.v1.NewsletterService',
]);

/**
 * The id each [param] route of src/pages takes, pinned to src/pages by log-path.test.ts so a new one is
 * decided on: uuid, occurrence (a UUID or <uuid>_<date>), link (a leaving link's opaque id) or year
 * (four digits, from 19 or 20). A UUID and an occurrence are kept anywhere (never masked); a link id and
 * a year only on their own route, on an answer that found it (2xx, 3xx).
 */
export const PARAM_ROUTES = Object.freeze({
  '/documents/[id].pdf': 'uuid',
  '/events/[id]': 'occurrence',
  '/events/[id].ics': 'uuid',
  '/officer-area/approvals/[id]': 'uuid',
  '/officer-area/approvals/[id]/publish': 'uuid',
  '/officer-area/approvals/[id]/take-down': 'uuid',
  '/officer-area/events/[id]': 'occurrence',
  '/officer-area/events/series/[id]': 'uuid',
  '/officer-area/issues/[id]': 'uuid',
  '/officer-area/issues/[id]/download': 'uuid',
  '/officer-area/issues/[id]/finals': 'uuid',
  '/officer-area/issues/[id]/freeze': 'uuid',
  '/officer-area/issues/[id]/layout': 'uuid',
  // COMPOSE C2: what a "From now on" choice does, before it is saved.
  '/officer-area/issues/[id]/keep': 'uuid',
  '/officer-area/issues/[id]/proof': 'uuid',
  '/officer-area/issues/[id]/proof/[job]': 'uuid',
  '/officer-area/issues/[id]/proof/[job].pdf': 'uuid',
  // NEWS-RENDER R5b-2: the sign-off page, a sign-off copy and its PDF, and the publish page.
  '/officer-area/issues/[id]/sign': 'uuid',
  '/officer-area/issues/[id]/sign/[job]': 'uuid',
  '/officer-area/issues/[id]/sign/[job].pdf': 'uuid',
  '/officer-area/issues/[id]/publish': 'uuid',
  // COMPOSE C1-2: the tick that the Treasurer's report agrees with the minutes (a post only).
  '/officer-area/issues/[id]/tick': 'uuid',
  '/officer-area/figures/[id]/treasurer': 'uuid',
  '/officer-area/figures/[id]/membership': 'uuid',
  '/officer-area/news/[id]': 'uuid',
  '/officer-area/pictures/[id]': 'uuid',
  '/officer-area/pictures/[id]/[picture]': 'uuid',
  '/officer-area/pictures/[id]/[picture]/[size]': 'uuid',
  '/officer-area/pictures/take-down/[picture]': 'uuid',
  '/officer-area/pictures/[id]/add': 'uuid',
  '/officer-area/pictures/[id]/preview': 'uuid',
  '/officer-area/news/[id]/autosave': 'uuid',
  '/officer-area/news/[id]/preview': 'uuid',
  // The newsletter's issues of one year.
  '/news/[year]': 'year',
  '/out/[id]': 'link',
  // Its size is one of four words of the site's own (PICTURE_SIZE), kept there and nowhere else.
  '/pictures/[id]/[size]': 'uuid',
  '/read/[id]': 'uuid',
});

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * A route's id: a UUID, an event occurrence (<uuid>_<date>, a calendar date's ranges: no five digits, no
 * name fits them), or a document's or event's file (<uuid>.pdf, .ics).
 */
const ID = new RegExp(`^${UUID}(?:_(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])|\\.pdf|\\.ics)?$`, 'i');
const UUIDS = new RegExp(`(${UUID})`, 'i');
/** A leaving link's id (src/lib/out.ts LINK_ID). */
const LINK_ID = /^[a-z2-7]{26}$/;
/** A year on its own route: /news/2015. */
const YEAR_PATH = /^\/news\/(?:19|20)[0-9]{2}$/;
const LINK_ROUTES = Object.entries(PARAM_ROUTES)
  .filter(([, shape]) => shape === 'link')
  .map(([route]) => route.split('/'));

/** The folders of the site's own files, kept by name on an answer that served one. */
const FILE_FOLDERS = new Set(['_astro', 'fonts', 'icons', 'licences', 'scripts']);
const FILE_NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:css|js|mjs|map|woff2?|png|svg|ico|webp|avif|jpe?g|txt)$/;

/** A picture's size, after its id. */
const PICTURE_SIZE = /^(?:512|1024|1600|1024-jpeg)$/;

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
 * A segment that is no word of ours: its ids kept, and a dot segment (sentPath), the rest masked.
 *
 * @param {string} segment decoded
 */
function idsOnly(segment) {
  if (ID.test(segment) || segment === '.' || segment === '..') return segment;
  return segment
    .split(UUIDS)
    .map((part, i) => (i % 2 === 1 ? part : part === '' ? '' : MASK))
    .join('');
}

/**
 * Whether segment `i` of a path is a link route's id position (/out/<id>).
 *
 * @param {string[]} segments
 * @param {number} i
 */
function linkPosition(segments, i) {
  return LINK_ROUTES.some((route) => route.length === segments.length && route[i] === '[id]' && route.every((word, j) => j === i || word === decoded(String(segments[j]))));
}

/**
 * The path a log line holds, from a request's pathname and the status it was answered with (none
 * for a fault or policy line). The site's words and ids are kept on every status, a 404's too; a file
 * name of ours only on an answer that served it, a link id only on one that found it. path_len, the
 * original length, is there on a 404 and whenever the path was masked or cut. `oldKey`: the old-site
 * table entry that answered the request (redirects.mjs matchOldUrl), logged in its place: the table
 * holds no names.
 *
 * @param {string} pathname
 * @param {number | undefined} status
 * @param {string} [oldKey]
 * @returns {{ path: string, path_len?: number, path_cut?: true }}
 */
export function accessPath(pathname, status, oldKey) {
  const original = logPath(pathname);
  const noRoute = status === 404;
  const served = status !== undefined && ((status >= 200 && status < 300) || status === 304);
  const found = status !== undefined && status >= 200 && status < 400;
  const segments = original.split('/');
  const masked =
    oldKey ??
    segments
      .map((raw, i) => {
        if (raw === '') return raw;
        const segment = decoded(raw);
        // Undecodable: its UUIDs as written, the rest masked.
        if (segment === undefined) return idsOnly(raw);
        if (ROUTE_WORDS.has(segment)) return segment;
        if (served && segments.length === 3 && i === 2 && FILE_FOLDERS.has(String(segments[1])) && FILE_NAME.test(segment) && !/\d{5}/.test(segment)) return segment;
        if (segments.length === 4 && i === 3 && segments[1] === 'pictures' && PICTURE_SIZE.test(segment)) return segment;
        if (found && i === 2 && YEAR_PATH.test(original)) return segment;
        if (found && LINK_ID.test(segment) && linkPosition(segments, i)) return segment;
        return idsOnly(segment);
      })
      .join('/');
  const cut = masked.length > ACCESS_PATH_MAX;
  const path = cut ? masked.slice(0, ACCESS_PATH_MAX) : masked;
  return { path, ...(noRoute || path !== original ? { path_len: original.length } : {}), ...(cut ? { path_cut: true } : {}) };
}

/**
 * What the line adds when the request's path, as it was sent, is not the one the URL resolved it to (a dot
 * segment, "/x/../news"): `sent`, masked and cut as `path` is. Nothing when the two read the same, or for a
 * target that is no path on this site.
 *
 * @param {string} target the request target as it came in
 * @param {string} pathname the path the URL read from it
 * @param {number | undefined} status
 * @returns {{ sent?: string }}
 */
export function sentPath(target, pathname, status) {
  if (!target.startsWith('/') || logPath(target) === logPath(pathname)) return {};
  const sent = accessPath(target, status).path;
  return sent === accessPath(pathname, status).path ? {} : { sent };
}
