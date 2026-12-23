// @ts-check
// Answer each page at one address only: a table of ways to write each address, asked of a running
// site. Each must answer 404, or 301 to the clean address (in the end: every hop is a 301 on this
// site), or be the clean address itself. Only a GET or a HEAD is ever sent on: any other method is
// answered 404, or 403 where it may not post. Used by e2e/paths.spec.ts, and by hand:
//
//   node scripts/path-table.mjs [base URL, default http://127.0.0.1] [--wait=ms between requests, default 250]
//
// One request at a time, never faster than --wait. PATH_TABLE_COOKIE, when set, is sent as the Cookie
// header (a signed-in reader's); it is never printed.
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

/** Upper-case hex escapes of every character of `text`. @param {string} text */
const escapeAll = (text) => [...Buffer.from(text)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');

/**
 * The ways to write the address of `clean` (a path, no query), by name. None is the clean address.
 *
 * @param {string} clean
 * @returns {Record<string, string>}
 */
export function spellings(clean) {
  const cut = clean.lastIndexOf('/') + 1;
  const folder = clean.slice(0, cut);
  const last = clean.slice(cut) || 'x';
  // The character to encode: a letter whose hex holds a letter too (j to o, z), where there is one.
  const at = Math.max(last.search(/[j-oz]/), 0);
  const upper = escapeAll(last[at] ?? '');
  const lower = upper.toLowerCase();
  /** @param {string} written */
  const put = (written) => `${folder}${last.slice(0, at)}${written}${last.slice(at + 1)}`;
  const once = put(upper);
  const twice = put(upper.replaceAll('%', '%25'));
  const thrice = put(upper.replaceAll('%', '%2525'));
  const bare = clean === '/' ? '' : clean;
  const ways = {
    'a letter encoded': once,
    'a letter encoded, lower-case hex': put(lower),
    'a letter encoded twice': twice,
    'a letter encoded twice, lower-case hex': put(lower.replaceAll('%', '%25')),
    'a letter encoded three times': thrice,
    'the whole last word encoded': `${folder}${escapeAll(last)}`,
    'an encoded first slash': `/%2F${clean.slice(1)}`,
    'an encoded first slash, lower-case hex': `/%2f${clean.slice(1)}`,
    'an encoded slash at the end': `${bare}%2F`,
    'an encoded slash inside': `${folder.slice(0, -1)}/x%2F..%2F${last}`,
    'a slash encoded twice': `${bare}%252F`,
    'an encoded backslash': `/%5C${clean.slice(1)}`,
    'an encoded backslash, lower-case hex': `${bare}%5c`,
    'a backslash': `/\\${clean.slice(1)}`,
    'an encoded dot': `${bare}%2E`,
    'an encoded dot, lower-case hex': `${bare}%2ehtml`,
    'encoded dot segments': `/x/%2E%2E${clean}`,
    'half-encoded dot segments': `/x/.%2e${clean}`,
    'dot segments encoded twice': `/x/%252E%252E${clean}`,
    'dot segments': `/x/..${clean}`,
    'a single dot segment': `/.${clean}`,
    'a dot segment at the end': `${bare}/.`,
    'an encoded NUL': `${bare}%00`,
    'an encoded NUL before .html': `${bare}%00.html`,
    'an encoded line break': `${bare}%0D%0Ax`,
    'an encoded tab': `${bare}%09`,
    'an encoded space': `${bare}%20`,
    'a double slash first': `/${clean}`,
    'a triple slash first': `//${clean}`,
    'a double slash inside': `${folder}/${last}`,
    'a double slash at the end': `${bare}//`,
    'a path parameter': `${bare};x`,
    'a path parameter, encoded': `${bare}%3Bx`,
    'a path parameter before .html': `${bare};x.html`,
    'an encoded question mark': `${bare}%3Fx=1`,
    'an encoded hash': `${bare}%23x`,
    '.html': `${bare}.html`,
    '.HTML': `${bare}.HTML`,
    '.html, its dot encoded': `${bare}%2Ehtml`,
    '.html, a letter encoded': `${bare}.htm%6C`,
    '.html, encoded twice': `${bare}%252Ehtml`,
    '.html and a slash': `${bare}.html/`,
    '.html twice': `${bare}.html.html`,
    '/index.html': `${bare}/index.html`,
    '/index': `${bare}/index`,
    '/index.html, a letter encoded': `${bare}/%69ndex.html`,
    '/.html': `${bare}/.html`,
    '/index.html, a double slash': `${bare}//index.html`,
    'a letter encoded, and .html': `${once}.html`,
    'a letter encoded twice, and /index.html': `${twice}/index.html`,
    'a double slash, a letter encoded, and .html': `/${once}.html`,
    'a dot segment, and .html': `/x/..${clean}.html`,
    'in capital letters': `${folder}${last.toUpperCase()}`,
    'broken encoding': `${bare}%`,
    'broken encoding, half an escape': `${bare}%2`,
    'broken encoding, no hex': `${bare}%zz`,
    'broken encoding, half a character': `${bare}%E0%A4%A`,
    'an overlong slash': `/%C0%AF${clean.slice(1)}`,
  };
  return Object.fromEntries(Object.entries(ways).map(([way, path]) => [way, path.startsWith('/') ? path : `/${path}`]));
}

/** What is asked of any site by default: addresses every build of it has. A query goes along. */
export const TARGETS = Object.freeze([
  { name: 'home', path: '/' },
  { name: 'a public page', path: '/about' },
  { name: 'a page made on request', path: '/news' },
  { name: 'a signed-in page', path: '/account' },
  { name: 'the officer area', path: '/officer-area' },
  { name: 'an officers page', path: '/officer-area/news' },
  { name: 'an officers form', path: '/officer-area/sign-ups' },
  { name: 'a file', path: '/scripts/install.js' },
  { name: 'the calendar feed', path: '/calendar.ics' },
  { name: 'search', path: '/search', query: '?q=picnic' },
  { name: 'the machine route', path: '/nwfl.mensa.v1.LinkCheckService/ListLinksAwaitingVerdict' },
  { name: 'sign-in', path: '/sign-in' },
]);

export const METHODS = Object.freeze(['GET', 'HEAD', 'POST', 'OPTIONS']);

/**
 * @typedef {{ name: string, path: string, query?: string }} Target
 * @typedef {{ status: number, location: string | undefined }} Answer
 * @typedef {(method: string, target: string) => Promise<Answer>} Ask
 * @typedef {{ target: string, spelling: string, method: string, asked: string, verdict: 'not found' | 'refused' | 'clean address' | 'WRONG', answers: string }} Row
 */

/**
 * One request, its path sent as written.
 *
 * @param {string} base
 * @param {Record<string, string>} [headers]
 * @returns {Ask}
 */
export function asker(base, headers = {}) {
  const { protocol, hostname, port, origin } = new URL(base);
  const send = protocol === 'https:' ? https.request : http.request;
  return (method, target) =>
    new Promise((resolve, reject) => {
      const post = method === 'POST' ? { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': '0' } : {};
      const req = send({ hostname, port, method, path: target, headers: { 'User-Agent': 'path-table', ...post, ...headers } }, (res) => {
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location }));
        res.on('error', reject);
        res.resume();
      });
      req.on('error', reject);
      req.setTimeout(15_000, () => req.destroy(new Error('no answer in 15 seconds')));
      req.end();
    });
}

/**
 * @param {Ask} ask
 * @param {Target} target
 * @param {string} method
 * @param {string} asked the path as spelled, with the target's query
 * @returns {Promise<Pick<Row, 'verdict' | 'answers'>>}
 */
export async function judge(ask, target, method, asked) {
  const clean = `${target.path}${target.query ?? ''}`;
  const seen = [];
  let at = asked;
  // A spelling may take a second hop (a slash at the end is Astro's own 301); never a loop.
  for (let hop = 0; hop < 4; hop += 1) {
    const { status, location } = await ask(method, at);
    seen.push(location === undefined ? String(status) : `${status} ${location}`);
    const answers = seen.join(' > ');
    if (status === 404) return { verdict: 'not found', answers };
    if (status === 403 && method !== 'GET' && method !== 'HEAD') return { verdict: 'refused', answers };
    // Only a GET or a HEAD is sent on, and only on this site.
    if (status !== 301 || location === undefined || !/^\/(?![/\\])/.test(location) || (method !== 'GET' && method !== 'HEAD')) return { verdict: 'WRONG', answers };
    if (location === clean) return { verdict: 'clean address', answers };
    at = location;
  }
  return { verdict: 'WRONG', answers: seen.join(' > ') };
}

/**
 * The whole table.
 *
 * @param {Ask} ask
 * @param {{ targets?: readonly Target[], methods?: readonly string[], wait?: number, each?: (row: Row) => void }} [options]
 * @returns {Promise<Row[]>}
 */
export async function runTable(ask, { targets = TARGETS, methods = METHODS, wait = 0, each } = {}) {
  /** @type {Row[]} */
  const rows = [];
  const slow = /** @type {Ask} */ (async (method, path) => {
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return ask(method, path);
  });
  for (const target of targets) {
    for (const [spelling, path] of Object.entries(spellings(target.path))) {
      for (const method of methods) {
        const asked = `${path}${target.query ?? ''}`;
        const row = { target: target.name, spelling, method, asked, ...(await judge(slow, target, method, asked)) };
        rows.push(row);
        each?.(row);
      }
    }
  }
  return rows;
}

/** @param {readonly Row[]} rows */
export function counts(rows) {
  /** @type {Record<Row['verdict'], number>} */
  const out = { 'not found': 0, refused: 0, 'clean address': 0, WRONG: 0 };
  for (const row of rows) out[row.verdict] += 1;
  return out;
}

/**
 * @param {readonly string[]} args
 * @param {{ env?: Record<string, string | undefined>, log?: (line: string) => void }} [io]
 * @returns {Promise<number>} the exit code: 1 when any row is wrong
 */
export async function main(args, { env = process.env, log = console.log } = {}) {
  const base = args.find((arg) => !arg.startsWith('--')) ?? 'http://127.0.0.1';
  const wait = Number(args.find((arg) => arg.startsWith('--wait='))?.slice('--wait='.length) ?? 250);
  if (!URL.canParse(base) || !Number.isFinite(wait) || wait < 0) {
    log('usage: node scripts/path-table.mjs [base URL] [--wait=ms]');
    return 2;
  }
  const cookie = env['PATH_TABLE_COOKIE'];
  const rows = await runTable(asker(base, cookie ? { Cookie: cookie } : {}), {
    wait,
    each: (row) => {
      if (row.verdict === 'WRONG') log(`WRONG ${row.method} ${row.asked} (${row.target}: ${row.spelling}): ${row.answers}`);
    },
  });
  log(JSON.stringify({ asked: rows.length, ...counts(rows) }));
  return rows.some((row) => row.verdict === 'WRONG') ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
