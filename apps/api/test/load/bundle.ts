// Synthetic issue bundles for the loader's tests (MLOGIN S3). Every person,
// phone, address and email here is made up; no real newsletter is used.
import { createHash } from 'node:crypto';
import { type LoadResult, type Mark, marksSha256 } from '../../src/load/load.js';
import { readPages } from '../../src/load/files.js';
import { type IssueLinks, type Link, hostOf, linksSha256, targetHolds } from '../../src/load/links.js';
import { linkLabel, roundRect } from '../../src/pdf/link-annots.js';
import { inputHash } from '../../src/pdf/store.js';
import { linesPdf } from '../pdf/fixtures.js';

export const NAME = 'Quillon Brask';
export const PHONE = '850-555-0142';
export const ADDRESS = '12 Example Lane';
export const EMAIL = 'q.brask@example.org';
export const KEPT = 'Everyone is welcome.';
export const MEMBERS_ONLY = 'Members note: the board meets in Destin.';

export const MARKS: Mark[] = [
  { quote: NAME, category: 'member_name' },
  { quote: PHONE, category: 'member_phone' },
  { quote: ADDRESS, category: 'member_address' },
  { quote: EMAIL, category: 'member_email' },
];

const LINES = [`Game night host: ${NAME}`, `Rides: call ${PHONE} by Friday.`, `Potluck at ${ADDRESS} on Sunday.`, `Write to ${EMAIL} to join.`, KEPT];

export const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();

/** The public PDF of an issue: the lines above, plus a label so each issue's bytes differ. */
export const publicPdf = (label: string): Promise<Uint8Array> => linesPdf([`Pensa Mensa ${label}`, ...LINES]);
/** The full (members) PDF: the same, plus a members-only line. */
export const membersPdf = (label: string): Promise<Uint8Array> => linesPdf([`Pensa Mensa ${label}`, ...LINES, MEMBERS_ONLY]);

/**
 * The categories the public redacts under the default policy (0012, then 0022: the public sees
 * member names and pictures; contacts, home venues and officer contacts stay redacted).
 */
const PUBLIC_REDACTS: ReadonlySet<string> = new Set(['member_address', 'member_phone', 'member_email', 'private_venue', 'officer_contact']);

/** The categories members redact under the default policy (0012): home addresses (BOXLABEL: their boxes say "Private"). */
const MEMBERS_REDACT: ReadonlySet<string> = new Set(['member_address']);

/**
 * The public copy's input hash under the default policy: the marks of the categories the public redacts, which of
 * them members withhold too (BOXLABEL), pictures shown, and (LINKS L3, store.ts inputsFor) the public file's links
 * whose targets hold none of those, at the origin.
 */
export const publicInputHash = (pdf: Uint8Array, marks: readonly Mark[], links: readonly Link[] = []): string => {
  const redacted = marks.filter((mark) => PUBLIC_REDACTS.has(mark.category));
  const quotes = redacted.map((mark) => mark.quote);
  const passing = links.filter((link) => !targetHolds(link.url, quotes));
  const request = {
    quotes,
    membersWithhold: redacted.map((mark) => MEMBERS_REDACT.has(mark.category)),
    redactsAny: true,
    image: 'show' as const,
    links: passing.map((link) => ({ id: link.id, page: link.page, rect: roundRect(link.rect), label: linkLabel(hostOf(link)) })),
  };
  return inputHash(sha256(pdf), request, undefined, Object.fromEntries(passing.map((link) => [link.id, link.url]))).toString('hex');
};

/** A link id as the checker mints it (26 lower-case base32 characters); here from a counter, so tests repeat. */
export const linkId = (n: number): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let out = '';
  for (let rest = n; out.length < 26; rest = Math.floor(rest / 32)) out = alphabet[rest % 32] + out;
  return out;
};

/** A link on page 1 of the synthetic issue; example.org and its kin are reserved names, never a real site. */
export const webLink = (n: number, url = `https://example.org/games/${n}`, confirm = false): Link => ({ id: linkId(n), page: 1, rect: [72, 700 - 20 * n, 300, 714 - 20 * n], url, kind: 'web', confirm });
export const mailLink = (n: number, url = 'mailto:games@example.org'): Link => ({ id: linkId(n), page: 1, rect: [72, 700 - 20 * n, 300, 714 - 20 * n], url, kind: 'mail', confirm: false });

/** The approved links of the synthetic issue: two on the public file, three on the members file. */
export const LINKS: IssueLinks = {
  public: [webLink(1), mailLink(2)],
  members: [webLink(3), mailLink(4), webLink(5, 'https://social.example.net/groups/nwfl', true)],
};

/** The links as JSON, as the checker writes them into a bundle. */
export const linksJson = (links: IssueLinks): Record<string, unknown> => JSON.parse(JSON.stringify(links)) as Record<string, unknown>;

export interface BundleOptions {
  /** nwfl-issue/2 carries links and approval.linksSha256. */
  format?: 'nwfl-issue/1' | 'nwfl-issue/2';
  links?: IssueLinks;
  linksSha256?: string;
  period?: string;
  volume?: number;
  number?: number;
  office?: string;
  reference?: string;
  marks?: Mark[];
  publicPdf?: Uint8Array;
  membersPdf?: Uint8Array;
  /** Overrides the approved hashes (by default they are the bundle's own). */
  marksSha256?: string;
  publicInputHash?: string;
  membersSha256?: string;
  /** The sha256 of the live public original the bundle replaces. */
  revises?: string;
  /** With revises: the marks gone from the public file, and the added ones not in it, by category. */
  goneMarks?: unknown;
  notInPublic?: unknown;
}

/** A bundle as the loader reads it from stdin (JSON, PDFs in base64), approved for its own marks and public copy. */
export async function bundleJson(options: BundleOptions = {}): Promise<Record<string, unknown>> {
  const period = options.period ?? '2026-10';
  const pub = options.publicPdf ?? (await publicPdf(period));
  const members = options.membersPdf ?? (await membersPdf(period));
  const marks = options.marks ?? MARKS;
  const v2 = options.format === 'nwfl-issue/2';
  const links = options.links ?? LINKS;
  return {
    format: options.format ?? 'nwfl-issue/1',
    issue: { period, volume: options.volume ?? 30, number: options.number ?? 5 },
    office: options.office ?? 'editor',
    approval: {
      reference: options.reference ?? 'PUBCOPY',
      marksSha256: options.marksSha256 ?? marksSha256(marks),
      publicInputHash: options.publicInputHash ?? publicInputHash(pub, marks, v2 ? links.public : []),
      membersSha256: options.membersSha256 ?? sha256(members).toString('hex'),
      ...(v2 ? { linksSha256: options.linksSha256 ?? linksSha256({ public: sha256(pub).toString('hex'), members: sha256(members).toString('hex') }, links) } : {}),
      ...(options.revises === undefined ? {} : { revises: options.revises }),
      ...(options.goneMarks === undefined ? {} : { goneMarks: options.goneMarks }),
      ...(options.notInPublic === undefined ? {} : { notInPublic: options.notInPublic }),
    },
    pdfs: { public: Buffer.from(pub).toString('base64'), members: Buffer.from(members).toString('base64') },
    marks: marks.map((mark) => ({ ...mark })),
    ...(v2 ? { links: linksJson(links) } : {}),
  };
}

export interface LinksBundleOptions {
  slug?: string;
  publicSha256: string;
  membersSha256: string;
  links?: IssueLinks;
  reference?: string;
  linksSha256?: string;
  publicInputHash: string;
}

/** A links bundle (nwfl-links/1) for an issue already loaded, approved for its own links on its own two files. */
export function linksBundleJson(options: LinksBundleOptions): Record<string, unknown> {
  const links = options.links ?? LINKS;
  return {
    format: 'nwfl-links/1',
    issue: options.slug ?? 'pensa-mensa-2026-10',
    sha256: { public: options.publicSha256, members: options.membersSha256 },
    links: linksJson(links),
    approval: {
      reference: options.reference ?? 'LINKS',
      linksSha256: options.linksSha256 ?? linksSha256({ public: options.publicSha256, members: options.membersSha256 }, links),
      publicInputHash: options.publicInputHash,
    },
  };
}

/** stdin as the loader sees it: its kind and its chunks. */
export function stdinOf(text: string | Buffer, kind: 'pipe' | 'socket' | 'file' | 'device' | 'other' = 'pipe') {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  return {
    kind,
    chunks: (function* () {
      // Two chunks, so a split read is exercised.
      yield bytes.subarray(0, Math.floor(bytes.length / 2));
      yield bytes.subarray(Math.floor(bytes.length / 2));
    })(),
  };
}

/** The same options as an nwfl-issue/3 bundle: the two-month issue, with links only where they are given; `revises` names the live public file it replaces, with `membersPdf` or `oldMembers` beside it. */
export async function issueJson(options: Omit<BundleOptions, 'format'> & { oldMembers?: Uint8Array; cutLines?: string[]; cuts?: CutJson[] | null } = {}): Promise<Record<string, unknown>> {
  const { revises, oldMembers, period = '2026-10', volume = 30, number = 5, reference = 'PUBCOPY', ...rest } = options;
  const members = oldMembers ?? options.membersPdf ?? (await membersPdf(period));
  return v3Json({ ...rest, period, months: 2, volume, number, reference, ...(revises === undefined ? {} : { replaces: { state: 'live', public: revises, members: sha256(members).toString('hex') } }) });
}

/** What a repeated run reports of a loaded issue. */
export const repeated = ({ itemId, publicFileId, membersFileId, marks }: LoadResult) => ({ status: 'unchanged', itemId, publicFileId, membersFileId, marks });

/** One of a bundle's cuts, as the cutting tool writes it. */
export type CutJson = { page: number; start: number; words: number } | { page: number; picture: number; painted?: number[][] } | { page: number; noWords: true };

/** approval.cutsSha256, worked out here on its own (README), so the loader's own way is checked against it. */
export function cutsHash(cuts: readonly CutJson[]): string {
  const kind = (cut: CutJson): number => ('words' in cut ? 0 : 'picture' in cut ? 1 : 2);
  const start = (cut: CutJson): number => ('words' in cut ? cut.start : 'picture' in cut ? cut.picture : 0);
  const sorted = [...cuts].sort((a, b) => a.page - b.page || kind(a) - kind(b) || start(a) - start(b));
  const text = sorted.map((cut) => ('words' in cut ? `{"page":${cut.page},"start":${cut.start},"words":${cut.words}}` : 'picture' in cut ? `{"page":${cut.page},${cut.painted === undefined ? '' : `"painted":${JSON.stringify(cut.painted)},`}"picture":${cut.picture}}` : `{"noWords":true,"page":${cut.page}}`));
  return createHash('sha256').update(`{"cuts":[${text.join(',')}],"v":1}`).digest('hex');
}

/** The claim that these words, as they stand in the PDF, were cut from it; undefined when they are on none of its pages. */
export async function claimOf(pdf: Uint8Array, text: string, onPage?: number): Promise<CutJson | undefined> {
  const wanted = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const [index, { words }] of (await readPages(pdf)).entries()) {
    if (onPage !== undefined && onPage !== index + 1) continue;
    const start = words.findIndex((_word, i) => wanted.every((word, k) => words[i + k]?.text === word));
    if (start >= 0) return { page: index + 1, start, words: wanted.length };
  }
  return undefined;
}
/** The claims that these lines were cut, those of them the PDF has; by default the members-only line. */
export async function linesCut(pdf: Uint8Array, lines: readonly string[] = [MEMBERS_ONLY]): Promise<CutJson[]> {
  const cuts = await Promise.all(lines.map((line) => claimOf(pdf, line).catch(() => undefined)));
  return cuts.flatMap((cut) => cut ?? []);
}

/** The same PDF in other bytes: its text and pages are the ones it had. */
export const resaved = (pdf: Uint8Array): Uint8Array => new Uint8Array([...pdf, 0x0a]);

/** What an nwfl-issue/3 bundle says; the approval is its own unless a field here says otherwise. */
export interface V3Options {
  period?: string;
  /** How many months the issue covers; default 1. */
  months?: unknown;
  extra?: unknown;
  /** Default everyone; with members, the bundle has no public PDF and no publicInputHash. */
  audience?: 'everyone' | 'members';
  volume?: number;
  number?: number;
  office?: string;
  reference?: string;
  marks?: Mark[];
  /** approval.nothingToMark. */
  nothingToMark?: unknown;
  /** approval.nothingCut. */
  nothingCut?: unknown;
  /** What was cut from the public PDF, by default `cutLines` (the members-only line), unless nothingCut is given. Null: none, and no hash. */
  cutLines?: string[];
  cuts?: CutJson[] | null;
  cutsSha256?: string;
  captions?: unknown;
  /** approval.replaces: the state and the files, by sha256, of the issue the bundle replaces; goneMarks is {} with it unless given. */
  replaces?: unknown;
  goneMarks?: unknown;
  notInPublic?: unknown;
  publicPdf?: Uint8Array;
  membersPdf?: Uint8Array;
  links?: IssueLinks;
  marksSha256?: string;
  publicInputHash?: string;
  membersSha256?: string;
}

/** An nwfl-issue/3 bundle, as the loader reads it from stdin. */
export async function v3Json(options: V3Options = {}): Promise<Record<string, unknown>> {
  const period = options.period ?? '2015-03';
  const members = options.membersPdf ?? (await membersPdf(period));
  const forMembers = options.audience === 'members';
  const pub = options.publicPdf ?? (await publicPdf(period));
  const marks = options.marks ?? MARKS;
  const { links } = options;
  const membersSha = sha256(members).toString('hex');
  const cuts = options.cuts === undefined ? (forMembers || options.nothingCut !== undefined ? null : await linesCut(members, options.cutLines)) : options.cuts;
  return {
    format: 'nwfl-issue/3',
    audience: options.audience ?? 'everyone',
    issue: {
      period,
      months: options.months ?? 1,
      ...(options.volume === undefined ? {} : { volume: options.volume }),
      ...(options.number === undefined ? {} : { number: options.number }),
      ...(options.extra === undefined ? {} : { extra: options.extra }),
    },
    office: options.office ?? 'editor',
    approval: {
      reference: options.reference ?? 'ARCHIVE',
      marksSha256: options.marksSha256 ?? marksSha256(marks),
      ...(forMembers ? {} : { publicInputHash: options.publicInputHash ?? publicInputHash(pub, marks, links?.public ?? []) }),
      membersSha256: options.membersSha256 ?? membersSha,
      ...(options.nothingToMark === undefined ? {} : { nothingToMark: options.nothingToMark }),
      ...(options.nothingCut === undefined ? {} : { nothingCut: options.nothingCut }),
      ...(options.captions === undefined ? {} : { captions: options.captions }),
      ...(cuts === null ? {} : { cutsSha256: options.cutsSha256 ?? cutsHash(cuts) }),
      ...(options.replaces === undefined ? {} : { replaces: options.replaces }),
      ...(options.replaces === undefined && options.goneMarks === undefined ? {} : { goneMarks: options.goneMarks ?? {} }),
      ...(options.notInPublic === undefined ? {} : { notInPublic: options.notInPublic }),
      ...(links === undefined ? {} : { linksSha256: linksSha256({ public: sha256(pub).toString('hex'), members: membersSha }, links) }),
    },
    pdfs: { ...(forMembers ? {} : { public: Buffer.from(pub).toString('base64') }), members: Buffer.from(members).toString('base64') },
    marks: marks.map((mark) => ({ ...mark })),
    ...(cuts === null ? {} : { cuts }),
    ...(links === undefined ? {} : { links: linksJson(links) }),
  };
}
