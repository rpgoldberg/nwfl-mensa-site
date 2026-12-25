// ============================================================================
// LINKS: an issue's approved links, as both loaders read and store them (the
// issue loader's bundle, load.ts, and the links command's nwfl-links/1,
// attach.ts). The checker (apps/linkcheck) writes the list off-cluster and
// The editor approves it by its hash; the server never reads a link from a PDF.
//
// A list is per file: { public: [...], members: [...] }. Each link is
//   id       26 lower-case base32 characters, minted at random by the checker
//            (N10: never derived). It is the only thing a copy will carry: its
//            annotation points to https://<origin>/out/<id> (L3), never to the
//            URL.
//   page     1-based, 1 to 10000.
//   rect     [x1, y1, x2, y2] in PDF user space, finite, within +-14400 (the
//            largest page a PDF allows), x1 < x2 and y1 < y2.
//   url      an https URL in its canonical form (WHATWG href: ASCII, the host
//            in punycode and lower case, a path, no credentials, no port), or
//            mailto:<address> with no query, its domain in lower-case
//            punycode. At most 2048 characters. A host (or a mail domain) is
//            a DNS name of two labels or more, each 1 to 63 letters, digits
//            and inner hyphens, the last starting with a letter: no IP
//            literal (v4, v6, decimal, octal or hex), no dotless name such as
//            localhost, no trailing dot, no empty label (CONTRACT items 1-3).
//            The checker writes exactly these forms (the shared fixture
//            test/load/fixtures/links-contract.json pins both parts); the
//            loader keeps nothing else, and rewrites nothing.
//   kind     web (https) or mail (mailto).
//   confirm  a login-walled host the editor confirmed by hand (Facebook and the
//            like); the leaving page says so.
// The host is never taken from the bundle: it is the url's (hostOf), and the
// database checks it against the url again (0024).
//
// linksSha256, the hash the editor approves: SHA-256 of canonicalJson (content/
// hash.ts: keys sorted at every depth, arrays in order) of
//   { v: 2, sha256: { public, members }, links: { public: [...], members: [...] } }
// with both files' sha256 (lower-case hex), each list sorted by id and each
// link exactly { confirm, id, kind, page, rect, url }. The checker computes
// the same hash over the same JSON. The file hashes bind the links to the
// issue they were approved for: both loaders take them from the stored
// originals, so links approved for one issue never attach to another
// (CONTRACT item 4).
//
// A link whose URL holds one of the issue's own withheld quotes (a mark in a
// category the public policy does not show) is refused, before anything is
// attached (CONTRACT item 5; targetHolds names the forms). L3 and L4 check
// targets again when a copy is made and when a link is followed.
//
// A link to the group's earlier site (links/old-site.ts) is not taken over:
// once the whole list is found to be the approved one, both loaders leave it
// out (withoutOldSite), load the rest and count it ("left out: old site 2").
// ============================================================================
import { createHash } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { canonicalJson } from '../content/hash.js';
import type { Db } from '../db/pool.js';
import { isOldSite } from '../links/old-site.js';
import { TENANT, cellKey, resolveAction } from '../redaction/policy.js';
import { policyCells } from '../redaction/lens.js';
import { type Json, LoadError, known, object, own, wholeNumber } from './input.js';

export const MAX_LINKS_PER_FILE = 500;
export const MAX_URL_LENGTH = 2048;
export const MAX_PAGE = 10_000;
/** PDF's largest page, in points (ISO 32000 Annex C); a rect is never farther from the origin. */
export const MAX_COORDINATE = 14_400;
export const LINK_ID = /^[a-z2-7]{26}$/;

export type LinkKind = 'web' | 'mail';
export type Rect = readonly [number, number, number, number];

export interface Link {
  id: string;
  page: number;
  rect: Rect;
  url: string;
  kind: LinkKind;
  confirm: boolean;
}

export interface IssueLinks {
  public: Link[];
  members: Link[];
}

export const LINK_FILES = ['public', 'members'] as const;

type Query = Pick<Db, 'query'>;

/** Printable ASCII, no space: what a canonical href or a plain mailto holds. */
const PRINTABLE = /^[!-~]+$/;
/**
 * A host as both loaders and the database keep it (0024 pdf_link_host): two labels or more, each 1 to
 * 63 lower-case letters, digits and inner hyphens, the last starting with a letter, so never an IP
 * literal in any form, a dotless name, a trailing dot or an empty label. At most 253 characters.
 */
export const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
 * mailto:local@domain: one address, no query or fragment, the domain a HOST; no # or % in the local part, which a mail client would read as a fragment or an escape,
 * and no '/' first, which a URL parser reads as an authority (mailto://) or a path it normalises (mailto:/a/../b) (CONTRACT item 10).
 */
const MAILTO = /^mailto:[A-Za-z0-9.!$&'*+=^_`{|}~-][A-Za-z0-9.!$&'*+/=^_`{|}~-]*@([^@]+)$/;

/** A coordinate in hundredths of a point, as a copy's key and the engine take it (0025's CHECK rounds the same way). */
export const hundredths = (n: number): number => Math.round(n * 100);
/** A rect to hundredths of a point. */
export const roundRect = (rect: Rect): Rect => rect.map((n) => hundredths(n) / 100) as unknown as Rect;
/** Whether a rect is at least a hundredth of a point wide and high once rounded (LINKS L3 fix 1, N4): a thinner one is no link. */
export const wideEnough = (rect: Rect): boolean => hundredths(rect[2]) - hundredths(rect[0]) >= 1 && hundredths(rect[3]) - hundredths(rect[1]) >= 1;

function rectOf(value: unknown, where: string): Rect {
  const bad = (): LoadError =>
    new LoadError(`${where} must be [x1, y1, x2, y2]: four finite numbers within ${MAX_COORDINATE} of 0, with x1 < x2 and y1 < y2, at least a hundredth of a point apart once rounded`);
  if (!Array.isArray(value) || value.length !== 4) throw bad();
  if (!value.every((n): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_COORDINATE)) throw bad();
  const [x1, y1, x2, y2] = value as [number, number, number, number];
  if (!(x1 < x2 && y1 < y2) || !wideEnough([x1, y1, x2, y2])) throw bad();
  return [x1, y1, x2, y2];
}

function webUrl(url: string, where: string): string {
  const bad = (): LoadError => new LoadError(`${where} must be an https URL in its canonical form, with no credentials or port`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw bad();
  }
  if (parsed.href !== url || parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') throw bad();
  if (!HOST.test(parsed.hostname)) throw new LoadError(`${where} must name a host by its DNS name, in lower case: no IP address, dotless name, trailing dot or empty label`);
  return url;
}

function urlOf(value: unknown, kind: LinkKind, where: string): string {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || !PRINTABLE.test(value)) {
    throw new LoadError(`${where} must be at most ${MAX_URL_LENGTH} printable ASCII characters`);
  }
  if (kind === 'web') return webUrl(value, where);
  const domain = MAILTO.exec(value)?.[1];
  if (domain === undefined || !HOST.test(domain)) throw new LoadError(`${where} must be mailto: and one address, with no query, at a DNS name in lower case`);
  return value;
}

function linkOf(value: unknown, where: string): Link {
  const json = object(value, where);
  known(json, where, ['id', 'page', 'rect', 'url', 'kind', 'confirm']);
  const id = own(json, 'id');
  if (typeof id !== 'string' || !LINK_ID.test(id)) throw new LoadError(`${where}.id must be 26 lower-case base32 characters`);
  const page = wholeNumber(own(json, 'page'), `${where}.page`, MAX_PAGE);
  const rect = rectOf(own(json, 'rect'), `${where}.rect`);
  const kind = own(json, 'kind');
  if (kind !== 'web' && kind !== 'mail') throw new LoadError(`${where}.kind must be web or mail`);
  const url = urlOf(own(json, 'url'), kind, `${where}.url`);
  const confirm = own(json, 'confirm');
  if (typeof confirm !== 'boolean') throw new LoadError(`${where}.confirm must be true or false`);
  return { id, page, rect, url, kind, confirm };
}

/** The approved links of both files, checked whole: every id once across both. */
export function parseLinks(value: unknown, where = 'links'): IssueLinks {
  const json: Json = object(value, where);
  known(json, where, LINK_FILES);
  const seen = new Set<string>();
  const list = (file: (typeof LINK_FILES)[number]): Link[] => {
    const entries = own(json, file);
    if (!Array.isArray(entries)) throw new LoadError(`${where}.${file} must be a list`);
    if (entries.length > MAX_LINKS_PER_FILE) throw new LoadError(`${where}.${file} holds at most ${MAX_LINKS_PER_FILE} links`);
    return entries.map((entry, n) => {
      const link = linkOf(entry, `${where}.${file}[${n}]`);
      if (seen.has(link.id)) throw new LoadError(`${where}.${file}[${n}]: the id is used twice`);
      seen.add(link.id);
      return link;
    });
  };
  return { public: list('public'), members: list('members') };
}

/** The host the leaving page names: a web link's, in ASCII (punycode); a mail link's domain, in lower case. */
export function hostOf(link: Pick<Link, 'url' | 'kind'>): string {
  return link.kind === 'web' ? new URL(link.url).hostname : (link.url.slice(link.url.lastIndexOf('@') + 1)).toLowerCase();
}

const leadsToOldSite = (link: Link): boolean => isOldSite({ kind: link.kind, host: hostOf(link) });

/** The links a loader takes over, and those to the group's earlier site, which it leaves out; no leftOut, and no whole list as approved (listed), when there is none. */
export function withoutOldSite(links: IssueLinks): { links: IssueLinks; leftOut?: IssueLinks; listed?: IssueLinks } {
  const pick = (old: boolean): IssueLinks => ({ public: links.public.filter((link) => leadsToOldSite(link) === old), members: links.members.filter((link) => leadsToOldSite(link) === old) });
  const leftOut = pick(true);
  return { links: pick(false), ...(hasLinks(leftOut) ? { leftOut, listed: links } : {}) };
}

/** What a loader's one line says of the links it left out: how many, never which. */
export const leftOutInWords = (leftOut: IssueLinks | undefined): string => (leftOut === undefined ? '' : `, left out: old site ${leftOut.public.length + leftOut.members.length}`);

const canonicalLink = (link: Link) => ({ confirm: link.confirm, id: link.id, kind: link.kind, page: link.page, rect: [...link.rect], url: link.url });
// Ids are unique across both lists (parseLinks; pdf_link's key), so no two compare equal.
const byId = (list: readonly Link[]) => [...list].sort((a, b) => (a.id < b.id ? -1 : 1)).map(canonicalLink);

/** Both files' sha256, lower-case hex: what the links hash binds the links to. */
export interface FileHashes {
  public: string;
  members: string;
}

/** The links' hash, as the editor approves it (see the header): over the links and the two files they were approved for. */
export function linksSha256(files: FileHashes, links: IssueLinks): string {
  return createHash('sha256')
    .update(canonicalJson({ v: 2, sha256: { public: files.public, members: files.members }, links: { public: byId(links.public), members: byId(links.members) } }))
    .digest('hex');
}

/** Every %XX escape decoded, as UTF-8 where it is (a stray % is kept as it is). */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => Buffer.from(run.replace(/%/g, ''), 'hex').toString('utf8'));
}

/** Every %uXXXX escape (JavaScript's old escape()) decoded, one UTF-16 unit each. */
const percentUDecoded = (text: string): string => text.replace(/%u([0-9A-Fa-f]{4})/g, (_escape, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** Every HTML numeric character reference (&#64; &#x40; &#00064;, the ; optional and any leading zeros, as browsers take them) decoded; one past Unicode is kept. */
const entitiesDecoded = (text: string): string =>
  text.replace(/&#(?:[xX]0*([0-9A-Fa-f]{1,6})|0*([0-9]{1,7}));?/g, (reference, hex: string | undefined, decimal: string | undefined) => {
    const point = hex === undefined ? Number(decimal) : parseInt(hex, 16);
    return point <= 0x10ffff ? String.fromCodePoint(point) : reference;
  });

/** Every xn-- label, wherever it stands (a host, a redirect in a query, a path), from punycode; domainToUnicode keeps one that does not decode as it is. */
const punycodeDecoded = (text: string): string => text.replace(/(?<![a-z0-9-])xn--[a-z0-9-]+/gi, (label) => domainToUnicode(label));

/** Every decoding a reader, a browser or a redirector applies to a URL, each on its own. */
const DECODERS: ReadonlyArray<(text: string) => string> = [percentDecoded, percentUDecoded, entitiesDecoded, punycodeDecoded];
/** All of them in turn, as one pass. */
const decodedOnce = (text: string): string => DECODERS.reduce((form, decode) => decode(form), text);

/** How many decoding passes a URL may need; one still yielding new forms after them is held (it hides what it holds). */
export const MAX_DECODE_PASSES = 8;
/** How many forms a URL may decode to; one with more is held (a plain link has a handful, and the bound keeps the search small). */
export const MAX_FORMS = 256;
/** The shortest base64 run looked for: a quote of four bytes or fewer is not looked for in base64, where noise would match its few characters. */
const MIN_BASE64 = 6;

/** The separators a URL (or a reader) puts between the words of a quote: any space, punctuation, symbol or format character (soft hyphen, zero-width space). */
const SEPARATORS = /[\s\p{P}\p{S}\p{Z}\p{Cf}]+/gu;
const spaced = (text: string): string => text.replace(SEPARATORS, ' ').trim();
const joined = (text: string): string => text.replace(SEPARATORS, '');
const folded = (text: string): string => text.normalize('NFKC').toLowerCase();

/** encodeURIComponent's form, or the text as it is when it holds a lone surrogate (which has none). */
function percentEncoded(text: string): string {
  try {
    return encodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * A quote's base64 and base64url forms at each of the three byte alignments it can take inside a
 * longer payload: only the characters that encode its bytes alone (the stable middle), so they are
 * found wherever the quote sits. The quote is taken as written and as a URL carries it before it is
 * encoded: percent-encoded (encodeURIComponent), and with '+' for its spaces (fix 1, N2).
 */
function base64Forms(quote: string): string[] {
  const out = new Set<string>();
  // Each as written and as a URL carries it before it is base64-encoded (fix 1, N2): percent-encoded, and with '+' for its spaces.
  const written = [quote, quote.normalize('NFC'), folded(quote)];
  const carried = written.flatMap((form) => [form, percentEncoded(form), percentEncoded(form).replace(/%20/g, '+'), form.replace(/ /g, '+')]);
  for (const variant of new Set(carried)) {
    const bytes = Buffer.from(variant, 'utf8');
    for (let skip = 0; skip < 3; skip++) {
      const encoded = Buffer.concat([Buffer.alloc(skip), bytes]).toString('base64');
      const middle = encoded.slice(Math.ceil((4 * skip) / 3), Math.floor((4 * (skip + bytes.length)) / 3));
      if (middle.length >= MIN_BASE64) out.add(middle).add(middle.replace(/\+/g, '-').replace(/\//g, '_'));
    }
  }
  return [...out];
}

/**
 * Every form a URL decodes to (CONTRACT items 9 and 11): the URL as written, then on each pass the
 * output of each decoder on its own (%XX escapes as UTF-8, %uXXXX escapes, HTML numeric references,
 * every xn-- label from punycode) and of all four in turn, applied to every form the last pass
 * found, so no decoder hides what another reveals. Undefined (held) when a pass past
 * MAX_DECODE_PASSES still finds a new form, or when there are more than maxForms.
 */
export function decodedForms(url: string, maxForms = MAX_FORMS): string[] | undefined {
  const forms = new Set([url]);
  for (let found = [url], pass = 0; ; pass++) {
    const next = [...new Set(found.flatMap((form) => [...DECODERS, decodedOnce].map((decode) => decode(form))))].filter((form) => !forms.has(form));
    if (next.length === 0) return [...forms];
    if (pass === MAX_DECODE_PASSES || forms.size + next.length > maxForms) return undefined;
    for (const form of next) forms.add(form);
    found = next;
  }
}

/**
 * Whether a URL holds any of the quotes, in any form a reader or a server could decode it to
 * (CONTRACT items 5, 9 and 11): its forms are decodedForms', and one held there is held, whatever
 * it holds. Each form is NFKC-folded and lower-cased, then also taken with the separators turned into
 * spaces and with them taken out, against the quote treated the same way, so "Quillon Brask" is
 * found in quillon.brask, quillonbrask and quillon$brask. Each form as decoded (its case kept) is
 * also searched for the quote's base64 and base64url, at every alignment (base64Forms).
 */
export function targetHolds(url: string, quotes: readonly string[]): boolean {
  if (quotes.length === 0) return false;
  const forms = decodedForms(url);
  if (forms === undefined) return true;
  const haystacks = forms.map(folded).flatMap((form) => [form, spaced(form), joined(form)]);
  return quotes.some((quote) => {
    const needle = folded(quote);
    const needles = [needle, spaced(needle), joined(needle)].filter((form) => form !== '');
    if (haystacks.some((haystack) => needles.some((form) => haystack.includes(form)))) return true;
    const encoded = base64Forms(quote);
    return forms.some((form) => encoded.some((run) => form.includes(run)));
  });
}

/** Refuses the first link that is `bad`, by its place in the list as approved (`listed`, when links were left out): never its URL. */
export function refuseLink(links: IssueLinks, file: keyof IssueLinks, bad: (link: Link) => boolean, why: string, listed: IssueLinks = links): void {
  const found = links[file].find(bad);
  if (found !== undefined) throw new LoadError(`links.${file}[${listed[file].indexOf(found)}]: ${why}`);
}

/** Refuses the first link whose URL holds one of the quotes, by its place: never its URL or the quote. */
export function refuseWithheldTargets(links: IssueLinks, quotes: readonly string[], listed: IssueLinks = links): void {
  for (const file of LINK_FILES) {
    refuseLink(links, file, (link) => targetHolds(link.url, quotes), 'its target holds a passage the public policy withholds', listed);
  }
}

/** The quotes of an item's active marks whose category the public policy does not show, as they stand in this transaction. */
export async function withheldQuotes(db: Query, itemId: string): Promise<string[]> {
  const [cells, marks] = await Promise.all([
    policyCells(db, 'public'),
    db.query<{ quote: string; category: string }>(`SELECT quote, category FROM redaction_mark WHERE tenant_id = $1 AND content_item_id = $2 AND status = 'active' AND quote IS NOT NULL`, [TENANT, itemId]),
  ]);
  const policy = new Map(cells.map((cell) => [cellKey('public', cell.category), cell.action]));
  return marks.rows.filter((mark) => resolveAction(policy, 'public', mark.category) !== 'show').map((mark) => mark.quote);
}


/** Attaches one file's links through pdf_links_attach (0024), as the loader; the database checks the rest. */
export async function attachLinks(db: Query, input: { fileId: string; links: readonly Link[]; reference: string; linksSha256: string; sub: string }): Promise<number> {
  const rows = input.links.map((link) => ({ ...canonicalLink(link), host: hostOf(link) }));
  const result = await db.query<{ n: number }>(`SELECT pdf_links_attach($1, $2::jsonb, $3, $4, $5, NULL) AS n`, [
    input.fileId,
    JSON.stringify(rows),
    input.reference,
    Buffer.from(input.linksSha256, 'hex'),
    input.sub,
  ]);
  return (result.rows[0] as { n: number }).n;
}

export interface StoredLinks {
  links: IssueLinks;
  /** Each distinct approval the stored links were attached under: reference and links sha256 (hex). */
  approvals: Array<{ reference: string; linksSha256: string }>;
}

/** The links attached to an issue's two files, in any status, less any to the earlier site: what was approved, never what is active now. */
export async function storedLinks(db: Query, files: { public: string; members: string }): Promise<StoredLinks> {
  const { rows } = await db.query<{ file_id: string; id: string; page: number; rect: number[]; url: string; kind: LinkKind; confirm: boolean; approval_reference: string; links_sha256: Buffer }>(
    `SELECT file_id, id, page, rect, url, kind, confirm, approval_reference, links_sha256 FROM pdf_link WHERE file_id = ANY($1::uuid[]) ORDER BY id`,
    [[files.public, files.members]],
  );
  const of = (fileId: string): Link[] =>
    rows.filter((row) => row.file_id === fileId).map((row) => ({ id: row.id, page: row.page, rect: row.rect as unknown as Rect, url: row.url, kind: row.kind, confirm: row.confirm }));
  const approvals = new Map(rows.map((row) => [`${row.approval_reference}:${row.links_sha256.toString('hex')}`, { reference: row.approval_reference, linksSha256: row.links_sha256.toString('hex') }]));
  return { links: withoutOldSite({ public: of(files.public), members: of(files.members) }).links, approvals: [...approvals.values()] };
}

/** Whether there is any link on either file. */
export const hasLinks = (links: IssueLinks): boolean => links.public.length + links.members.length > 0;
