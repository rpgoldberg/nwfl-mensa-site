// @ts-check
// Answer each page at one address only. A request's path is read here, once, before anything decides
// on it (siteServer.mjs), so every rule and every handler after it sees the same path. A path with
// anything left to decode, or that names no one place, is refused; any other way to write an address
// (an encoded letter, .html, /index.html) is known by the one address it stands for.

/** What a decoded segment never holds: a percent sign, a slash, a backslash or a control character. */
// eslint-disable-next-line no-control-regex
const REFUSED = /[%/\\\u0000-\u001f\u007f-\u009f]/;

/** The endings that name a page's file, not the page: .html, /index.html, /index, in any number. */
const FILE_ENDING = /(?:\.html|\/index)\/?$/i;
const FILE_ENDINGS = /(?:\.html|\/index|\/)+$/i;

/**
 * A decoded path as an address, as a browser writes it: only what a path cannot hold is encoded.
 *
 * @param {string} path
 */
function encodePath(path) {
  return encodeURI(path).replace(/[?#]/g, encodeURIComponent);
}

/** @param {string} segment as written */
function readSegment(segment) {
  try {
    const decoded = decodeURIComponent(segment);
    return decoded === '' || decoded === '.' || decoded === '..' || REFUSED.test(decoded) ? undefined : decoded;
  } catch {
    return undefined;
  }
}

/**
 * A request's path, as it was written (no query): `path`, decoded, once, and `address`, the clean
 * address it stands for, which is `written` itself when that is one. One slash at the end is kept on
 * a path that is otherwise clean (Astro answers it), and dropped from any other. undefined for a path
 * that is refused.
 *
 * @param {string} written
 * @returns {{ path: string, address: string } | undefined}
 */
export function readPath(written) {
  if (written === '/') return { path: '/', address: '/' };
  // As every address is written: printable ASCII (0x21 to 0x7e), and neither # nor ?.
  if (!written.startsWith('/') || /[^\x21-\x7e]|[#?]/.test(written)) return undefined;
  const slash = written.endsWith('/') ? '/' : '';
  /** @type {string[]} */
  const segments = [];
  for (const segment of written.slice(1, slash ? -1 : undefined).split('/')) {
    const decoded = readSegment(segment);
    if (decoded === undefined) return undefined;
    segments.push(decoded);
  }
  const page = `/${segments.join('/')}`;
  const path = page + slash;
  if (FILE_ENDING.test(path)) {
    const named = path.replace(FILE_ENDINGS, '');
    // Dots alone before the ending name no page.
    return /\/\.\.?$/.test(named) ? undefined : { path, address: encodePath(named) || '/' };
  }
  return { path, address: encodePath(path) === written ? written : encodePath(page) };
}
