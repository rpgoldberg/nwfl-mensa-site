// @ts-check
// Who a request is counted against, and what one visitor may hold of the server at once.
//
// The visitor is the address Cloudflare, the site's edge, names in CF-Connecting-IP. That header counts only
// when the mesh says the tunnel itself sent the request: linkerd writes l5d-client-id for a caller it has
// verified and removes any copy a caller sends. Every other request, and one without exactly one address, is
// the unnamed visitor: they share one small share, so that none goes uncounted.
//
// An address is held in memory for the count alone, for ten seconds after its last request at most. It is
// written nowhere, in no form.
import { isIP } from 'node:net';

/** The request header in which the site's edge (Cloudflare) names the visitor's address. */
export const VISITOR_HEADER = 'cf-connecting-ip';
/** The visitor every request is counted against that does not name one address in the edge's header. */
export const UNNAMED_VISITOR = 'unnamed';
/** The tunnel's mesh identity, whatever the mesh's own domain is. */
const TUNNEL = /^cloudflared\.nwfl-edge\.serviceaccount\.identity\.linkerd\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

/** The eight parts of an IPv6 address node has checked, as numbers; a dotted IPv4 ending is its last two. @param {string} address */
function parts(address) {
  const [head = '', tail] = address.split('::');
  /** @param {string} text */
  const partsOf = (text) =>
    (text === '' ? [] : text.split(':')).flatMap((part) => {
      if (!part.includes('.')) return [parseInt(part, 16)];
      const [a = 0, b = 0, c = 0, d = 0] = part.split('.').map(Number);
      return [a * 256 + b, c * 256 + d];
    });
  const before = partsOf(head);
  const after = tail === undefined ? [] : partsOf(tail);
  return [...before, ...Array(8 - before.length - after.length).fill(0), ...after];
}

/** An IPv6 visitor: an IPv4-mapped address (::ffff:a.b.c.d) as its IPv4 address, any other by its /64. @param {string} address */
function ipv6Key(address) {
  const p = parts(address);
  if (p.slice(0, 5).every((part) => part === 0) && p[5] === 0xffff) return [p[6] >> 8, p[6] & 255, p[7] >> 8, p[7] & 255].join('.');
  return p
    .slice(0, 4)
    .map((part) => part.toString(16))
    .join(':');
}

/**
 * The one address in the header, an IPv6 address by its /64; anything else, the unnamed visitor.
 *
 * @param {string | undefined} header
 */
export function addressKey(header) {
  const value = header?.trim() ?? '';
  const version = isIP(value);
  if (version === 4) return value;
  // node takes a zone (fe80::1%eth0), which no address from the edge has.
  return version === 6 && !value.includes('%') ? ipv6Key(value) : UNNAMED_VISITOR;
}

/** @param {import('node:http').IncomingHttpHeaders} headers */
export function visitorOf(headers) {
  // Two copies of a header reach here joined by a comma, which neither rule takes.
  return TUNNEL.test(String(headers['l5d-client-id'])) ? addressKey(String(headers[VISITOR_HEADER])) : UNNAMED_VISITOR;
}

const MB = 1024 * 1024;
/** How long new requests are counted together. */
const WINDOW_MS = 10_000;
/** The most addresses held at once: past it, one with nothing in progress goes. */
const MOST_ADDRESSES = 5_000;

/**
 * active: requests in progress. forms: those of them that send a body. bytes: large answers not
 * yet taken, each at its whole size (connection-limit.mjs). files: those of them that are
 * no PDF. pictures: those that are event pictures, one of the largest size (src/lib/picture-room.ts has the total). requests: new ones in
 * ten seconds. A page is about 15 files, so a family, an office or a phone network behind one address can open
 * at least six pages at the same moment.
 */
export const NAMED_SHARE = Object.freeze({ active: 120, forms: 10, bytes: 24 * MB, files: 12 * MB, pictures: 4 * MB, requests: 400 });
export const UNNAMED_SHARE = Object.freeze({ active: 16, forms: 4, bytes: 10 * MB, files: 6 * MB, pictures: 4 * MB, requests: 100 });

/** @typedef {'files' | 'pictures'} Part a part of the share of bytes, with a limit of its own */
/** @typedef {{ bytes(n: number, part?: Part): boolean, done(): void }} Place bytes: whether the visitor may have n more, in that part; done: the request is over. */

/** Each visitor's count, in this process's memory. */
export function visitorShares({ most = MOST_ADDRESSES } = {}) {
  /** @type {Map<string, { active: number, forms: number, bytes: number, files: number, pictures: number, requests: number }>} */
  const visitors = new Map();
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  const sweep = () => {
    for (const [key, v] of visitors) {
      if (v.active === 0) visitors.delete(key);
      else v.requests = 0;
    }
    timer = visitors.size > 0 ? setTimeout(sweep, WINDOW_MS).unref() : undefined;
  };
  const makeRoom = () => {
    for (const [key, v] of visitors) {
      if (v.active > 0) continue;
      visitors.delete(key);
      return;
    }
  };
  return {
    /** A place for one more request of this visitor, or undefined past the share. @param {string} key @param {boolean} [form] @returns {Place | undefined} */
    take(key, form = false) {
      const share = key === UNNAMED_VISITOR ? UNNAMED_SHARE : NAMED_SHARE;
      let visitor = visitors.get(key);
      if (visitor === undefined) {
        if (visitors.size >= most) makeRoom();
        visitor = { active: 0, forms: 0, bytes: 0, files: 0, pictures: 0, requests: 0 };
        visitors.set(key, visitor);
        timer ??= setTimeout(sweep, WINDOW_MS).unref();
      }
      if (visitor.requests >= share.requests || visitor.active >= share.active || (form && visitor.forms >= share.forms)) return undefined;
      const v = visitor;
      v.requests++;
      v.active++;
      if (form) v.forms++;
      let mine = 0;
      const parts = { files: 0, pictures: 0 };
      let over = false;
      return {
        bytes(n, part) {
          if (v.bytes + n > share.bytes || (part && v[part] + n > share[part])) return false;
          v.bytes += n;
          mine += n;
          if (part) {
            v[part] += n;
            parts[part] += n;
          }
          return true;
        },
        done() {
          if (over) return;
          over = true;
          v.active--;
          if (form) v.forms--;
          v.bytes -= mine;
          v.files -= parts.files;
          v.pictures -= parts.pictures;
        },
      };
    },
    size: () => visitors.size,
  };
}
