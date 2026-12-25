// ============================================================================
// MLOGIN S3: the newsletter issue loader.
//
//   node dist/load/cli.js -      the bundle on stdin; DATABASE_URL (or PG*) as for the service
//
// One issue of Pensa Mensa becomes ONE public-visibility DOCUMENT item (P12)
// with two PDFs on its one version (one for members only: see FORMATS below):
//   audience public    the public original. The public is only ever given a
//                      redacted copy of it (store.ts, 0012's default policy).
//   audience members   the full issue. The public is told NOT_FOUND, exactly
//                      as for a missing file; members get a copy with the
//                      member_address marks redacted; officers the original.
// One set of marks, on the item, covers both files (0015 pdf_file_items).
//
// Rules, each enforced here (PLAN-r2 section 3):
//   - The bundle arrives on stdin and nowhere else: no path, URL or mount is
//     ever read, so no Secret, ConfigMap, image or repo holds a PDF or the
//     marks (S-4). In production mode (NODE_ENV=production, as the image
//     sets it) stdin must be a pipe or a socket, the attached stdin of a
//     Job: a file redirected into it, a terminal or a device is refused.
//   - Known fields only, as own keys. The title, summary, slug and filenames
//     are built here from the period, volume and number, so no free text,
//     and so no personal data, reaches them (the S4 contract). The title
//     names the period's two months: "October-November 2026", and for a
//     December period "December 2026-January 2027", each month's own year.
//   - Refused before the database: a public file with no marks, a marks
//     hash other than the approved one, a PDF over 10 MiB (or not a PDF),
//     and a mark category outside the personal-data categories. Marks carry
//     only their true category (S-3): nothing members-only is a mark.
//   - Refused in the database, in the same transaction, so nothing lands: a
//     public copy whose inputs (store.ts inputHash: the original's sha256,
//     the passages the public policy redacts, the image action, the engine
//     version) are not the approved ones.
//   - The marks are file marks (0020): each is anchored in the PDFs whose
//     text layer holds its quote (redaction/file-marks.ts), so the lens shows
//     the issue while the PDF engine withholds the passages. A quote in
//     neither PDF is refused (fail closed), named by its place, not its text.
//   - The writer is system:issue-loader, with no groups: pdf_original_put
//     (0015) and redaction_mark_add_file (0020) accept it for a version it wrote,
//     so no officer's claim is ever made or audited. The approval is
//     self_breakglass, its reason naming the operator's approval reference,
//     the marks hash, the public input hash and the members PDF's sha256
//     (all three approved, and checked); it goes through the
//     workflow's own ready and approval writes (content/workflow.ts), so the
//     two cannot drift (N-7).
//   - One transaction: all of it lands, or none of it. It lifts the server's
//     idle-in-transaction timeout for itself (SET LOCAL), since anchoring
//     the marks reads both PDFs while it is open.
//   - FORMATS: nwfl-issue/3 is the one that is loaded. A bundle in nwfl-issue/1
//     or /2 is "unchanged" when it is exactly what is live, and is refused in
//     every other case, so that an old one never undoes a later correction.
//       issue      one month or two, the volume and number only where printed,
//                  and a month's extras (issue.ts).
//       audience   everyone, or members: then there is no public PDF and no
//                  publicInputHash, and the item is a members item with the
//                  members file alone. The public is told nothing of it: its
//                  address, id and file answer as ones that never existed,
//                  and no list or search holds it (content/readable.ts).
//       approval.nothingToMark   the only way to load no marks, in its own
//                  fixed words, and refused where it is not true.
//       cuts, or approval.nothingCut   what was cut from the public PDF. The
//                  loader compares the two PDFs itself (files.ts): on every page
//                  the public words are the members words without exactly those
//                  cuts. approval.cutsSha256 binds the list.
//     The approval reason also says who the issue is for, what it is called and
//     who posts it, so the same files under another title are refused.
//   - Marks: each is found in the members PDF. The ones the public policy
//     withholds that the public PDF does not hold are counted by category, and
//     the counts must be the approved ones (approval.notInPublic): on a first
//     load as on a replacement, whoever approved the issue before.
//   - A PDF that an item at another address holds, live or withdrawn, is refused,
//     so an issue taken down does not come back under another month.
//   - LINKS: the bundle may carry each file's approved links (links.ts), for
//     everyone's issues only, and their hash, approval.linksSha256, checked
//     before the database; the hash names both PDFs' sha256, so links approved
//     for one issue never load with another. In the same transaction, once the
//     files are checked to be those stored originals and no link's target holds
//     one of the issue's withheld quotes, they are attached as the loader (0024
//     pdf_links_attach), before the public input hash is checked, so that check
//     covers them. The approval reason names the links hash too.
//   - Idempotent: the item by its slug, the files by sha256 and audience,
//     the marks as a set, the approval by its reason. File ids are random,
//     never derived (N10). An issue already loaded differently or under
//     another approval, an issue edited (or withdrawn) after loading, and a
//     slug held by anything the loader did not write are refused: a bundle
//     changes a loaded issue only when it names what it replaces (next).
//   - Replacing a loaded issue: approval.replaces names its state, live or
//     withdrawn, and the sha256 of each of its originals. In the one
//     transaction, with the item and its live version locked, the issue must be
//     exactly that, the loader's own, unedited, posted as the same office under
//     the same title and summary; every active mark on it must be in the bundle
//     (taking a mark off stays two officers' act, 0014), and a file that has
//     links must have some in it too (how many is not compared), nor may one
//     that was turned off come back (LR-7). Then the issue is loaded as a new
//     item, as a first load is, all marks anchored in the new files, under a
//     slug of its own until the old item has taken <slug>-replaced-<its id>,
//     withdrawn by the loader, naming the new item; it never comes back
//     (content/replaced.ts). The slugs change and the ledger is locked only once
//     the marks are anchored, the long part, so no other writer of the ledger
//     waits for that; a write to the issue itself waits for the run.
//     A mark the public policy withholds that was in the old public file must be
//     in the new one; the others gone from it are counted by category
//     (approval.goneMarks). It allows:
//       the full issue in place of one for members only;
//       the correction of an issue an officer took down: a bundle made while
//       it was live never undoes that, and one that changes neither a file
//       nor a mark is refused, since putting it back is an officer's step;
//       other PDFs in place of a live issue's.
//     What the public has is never replaced by an issue for members only while
//     it is live: an officer takes it down first. A bundle is loaded once: once
//     what it loaded was taken down or replaced it is refused, whatever is live.
//   - One run at a time for one address (an advisory lock on its slug), so of
//     two at once the second sees what the first did.
//   - It prints ids and counts only, never a quote, and a driver error by
//     its code only.
//   - Anchoring reads the stored originals as officers do
//     (pdf_original_read): while the officers' policy does not show every
//     category, the load fails and nothing is applied.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { recordAudit } from '../audit/audit.js';
import type { Caller } from '../auth/caller.js';
import { canonicalJson } from '../content/hash.js';
import { readRule } from '../approval/service.js';
import { LOADER } from '../content/replaced.js';
import { type VersionRow, addEditor, approveVersion, loadItem, loadVersion, publishVersion, readyVersion, withdrawItem } from '../content/workflow.js';
import { type Db, DatabaseSettingsError, type Env, createPool } from '../db/pool.js';
import { notKnown } from '../db/errors.js';
import { type TxClient, inTransaction } from '../db/tx.js';
import { MAX_ORIGINAL_BYTES, askedLinks, inputHash, inputsFor, storeOriginal } from '../pdf/store.js';
import { FileMarkError, addFileMarks } from '../redaction/file-marks.js';
import { policyCells } from '../redaction/lens.js';
import { cellKey, resolveAction } from '../redaction/policy.js';
import { type Cut, NO_WORDS, type WordsRead, checkFiles, countCuts, cutsSha256, parseCuts, wordsOfOriginal } from './files.js';
import { HEX64, LoadError, REFERENCE, type Stdin, known, matching, object, own, readBundleJson, wholeNumber } from './input.js';
import { type Contract, type Issue, issueContract, parseIssue, parseOlderIssue } from './issue.js';
import { type FileHashes, type IssueLinks, LINK_FILES, type Link, attachLinks, hostOf, leftOutInWords, linksSha256, parseLinks, refuseLink, refuseWithheldTargets, storedLinks, withheldQuotes, withoutOldSite } from './links.js';

export { LoadError, type Stdin, type StdinKind, stdinKind } from './input.js';
export { type Issue, issueContract } from './issue.js';

export { LOADER };
/** The personal-data categories a mark may carry (0014's list without business_venue, which is not personal data). */
export const MARK_CATEGORIES = ['member_name', 'member_address', 'member_phone', 'member_email', 'private_venue', 'officer_contact'] as const;
export type MarkCategory = (typeof MARK_CATEGORIES)[number];
/** Two 10 MiB PDFs in base64 and the marks fit well inside this. */
export const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
export const MAX_MARKS = 1000;
const MAX_CAPTIONS = 10_000;
/** The first two formats, the second with each file's approved links: no longer loaded, only found unchanged. */
export const FORMAT = 'nwfl-issue/1';
export const FORMAT_V2 = 'nwfl-issue/2';
/** The format the loader writes. Links are optional. */
export const FORMAT_V3 = 'nwfl-issue/3';
/** What a bundle in an earlier format is told, unless it is exactly what is live. */
const NO_LONGER_LOADED = `this format is no longer loaded: make the bundle in ${FORMAT_V3}`;
/** What approval.nothingToMark says, word for word, when a bundle has no marks (nwfl-issue/3): never an empty list by accident. */
export const NOTHING_TO_MARK = 'every page was read and nothing needs a mark';
/** What approval.nothingCut says, word for word, when both files have the same words, or are one PDF (nwfl-issue/3): never the members PDF by accident. */
export const NOTHING_CUT = 'the public PDF is the whole issue: nothing was cut from it';

/** How many marks, by category; a category with none is left out. */
export type MarkCounts = Partial<Record<MarkCategory, number>>;

export interface Mark {
  quote: string;
  category: MarkCategory;
}

/** The issue an nwfl-issue/3 bundle replaces (approval.replaces): its state, and its files by sha256; no `public` when it is for members only. */
export interface Replaced {
  /** withdrawn: an officer took it down, and the bundle is its correction. */
  state: 'live' | 'withdrawn';
  public?: string;
  members: string;
}

export interface Bundle {
  format: typeof FORMAT | typeof FORMAT_V2 | typeof FORMAT_V3;
  issue: Issue;
  /** Who the issue is for: everyone (nwfl-issue/1 and /2 always), or members only, with no public file and nothing said to the public. */
  audience: 'everyone' | 'members';
  /** The slug of the office the issue is posted as. */
  office: string;
  /**
   * publicInputHash: with a public PDF. linksSha256: only with links. cutsSha256: only with cuts. captions: how many lines of the cutting tool the public PDF has. nothingCut: the words of both PDFs are the same. replaces: the issue this bundle replaces, and
   * with it goneMarks, how many of its marks are gone from the public file, by category. notInPublic: how many marks the public policy withholds
   * the public file does not hold. revises (nwfl-issue/1 and /2): what such a bundle replaced, for the reason it was approved with.
   */
  approval: { reference: string; marksSha256: string; publicInputHash?: string; membersSha256: string; linksSha256?: string; cutsSha256?: string; captions?: number; nothingCut?: true; revises?: string; replaces?: Replaced; goneMarks?: MarkCounts; notInPublic?: MarkCounts };
  pdfs: { public?: Uint8Array; members: Uint8Array };
  marks: Mark[];
  /** What was cut from the public PDF, by page (nwfl-issue/3, files.ts); with nothingCut, only pages with no word. */
  cuts?: Cut[];
  /** Always in nwfl-issue/2, never in /1. */
  links?: IssueLinks;
  /** The approved links to the group's earlier site, which are not taken over; only when there are some. */
  leftOut?: IssueLinks;
  /** The whole list as approved, when some were left out: a refusal names a link by its place in it. */
  listed?: IssueLinks;
}

export interface LoadResult {
  status: 'loaded' | 'unchanged' | 'replaced';
  itemId: string;
  /** '' for an issue loaded for members only: it has no public file. */
  publicFileId: string;
  membersFileId: string;
  marks: number;
  /** The item set aside, when this run replaced a loaded issue's files. */
  replacedItemId?: string;
  /** How many marks the old public file held and the new one does not, by category: only ones the public policy shows. */
  gone?: MarkCounts;
  /** How many marks the public policy withholds the public file does not hold. */
  notInPublic?: MarkCounts;
  /** How many cuts the bundle claims, by kind: ranges of words and pictures, both compared; and pages with no word, which a person has looked at. */
  cuts?: ReturnType<typeof countCuts>;
}

/** The marks' hash, as the editor approves it at H7: SHA-256 of the canonical JSON of the marks, sorted by category, then quote. */
export function marksSha256(marks: readonly Mark[]): string {
  const sorted = marks
    .map((mark) => ({ category: mark.category, quote: mark.quote }))
    .sort((a, b) => (a.category === b.category ? (a.quote < b.quote ? -1 : a.quote > b.quote ? 1 : 0) : a.category < b.category ? -1 : 1));
  return createHash('sha256').update(canonicalJson({ v: 1, marks: sorted })).digest('hex');
}

// One character class, no groups: linear on a 14 MB string, where a grouped pattern overflows the regex stack.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function pdf(value: unknown, where: string): Uint8Array {
  if (typeof value !== 'string' || value === '' || value.length % 4 !== 0 || !BASE64.test(value)) throw new LoadError(`${where} must be a PDF in base64`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_ORIGINAL_BYTES) throw new LoadError(`${where} is larger than 10 MiB`);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new LoadError(`${where} is not a PDF`);
  return new Uint8Array(bytes);
}

function marksOf(value: unknown): Mark[] {
  if (!Array.isArray(value)) throw new LoadError('marks must be a list');
  if (value.length > MAX_MARKS) throw new LoadError(`a bundle holds at most ${MAX_MARKS} marks`);
  const seen = new Set<string>();
  return value.map((entry, n): Mark => {
    const where = `marks[${n}]`;
    const mark = object(entry, where);
    known(mark, where, ['quote', 'category']);
    const quote = own(mark, 'quote');
    // 0014: trimmed, 3 to 500 characters. The quote is never repeated in a refusal.
    if (typeof quote !== 'string' || quote !== quote.trim() || [...quote].length < 3 || [...quote].length > 500) {
      throw new LoadError(`${where}.quote must be 3 to 500 characters, with no space at either end`);
    }
    const category = own(mark, 'category');
    if (typeof category !== 'string' || !(MARK_CATEGORIES as readonly string[]).includes(category)) {
      throw new LoadError(`${where}.category must be one of ${MARK_CATEGORIES.join(', ')}`);
    }
    if (seen.has(quote)) throw new LoadError(`${where}: the same quote is marked twice`);
    seen.add(quote);
    return { quote, category: category as MarkCategory };
  });
}

/** Counts by category, 0 left out, so equal counts print alike. */
function countsOf(value: unknown, where: string): MarkCounts {
  const json = object(value, where);
  known(json, where, MARK_CATEGORIES);
  const counts: MarkCounts = {};
  for (const category of MARK_CATEGORIES) {
    const n = own(json, category);
    if (n === undefined) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_MARKS) throw new LoadError(`${where}.${category} must be a whole number from 0 to ${MAX_MARKS}`);
    if (n > 0) counts[category] = n;
  }
  return counts;
}

/** approval.replaces: the state and both files' sha256, so a bundle made for one issue never replaces it as it became since. */
function replacedOf(value: unknown): Replaced {
  const where = 'approval.replaces';
  const json = object(value, where);
  known(json, where, ['state', 'public', 'members']);
  const state = own(json, 'state');
  if (state !== 'live' && state !== 'withdrawn') throw new LoadError(`${where}.state must be live or withdrawn`);
  return {
    state,
    ...(Object.hasOwn(json, 'public') ? { public: matching(json['public'], HEX64, `${where}.public`, '64 lower-case hex digits') } : {}),
    members: matching(own(json, 'members'), HEX64, `${where}.members`, '64 lower-case hex digits'),
  };
}

/** Counts in words: "member_email 1, member_name 4", or "none". */
const inWords = (counts: MarkCounts = {}): string =>
  Object.entries(counts)
    .map(([category, n]) => `${category} ${n}`)
    .sort()
    .join(', ') || 'none';

const FILE_AUDIENCES = ['public', 'members'] as const;

/** A bundle, checked whole before anything touches the database. */
export function parseBundle(input: unknown): Bundle {
  const json = object(input, 'the bundle');
  const format = own(json, 'format');
  if (format !== FORMAT && format !== FORMAT_V2 && format !== FORMAT_V3) throw new LoadError(`the bundle's format must be ${FORMAT}, ${FORMAT_V2} or ${FORMAT_V3}`);
  const v3 = format === FORMAT_V3;
  const audience = v3 ? own(json, 'audience') : 'everyone';
  const forMembers = audience === 'members';
  // Links are approved for two files (links.ts), so an issue for members only has none.
  known(json, 'the bundle', ['format', ...(v3 ? ['audience'] : []), 'issue', 'office', 'approval', 'pdfs', 'marks', ...(v3 && !forMembers ? ['cuts'] : []), ...(format === FORMAT || forMembers ? [] : ['links'])]);
  if (audience !== 'everyone' && audience !== 'members') throw new LoadError('audience must be everyone or members');
  const linked = format === FORMAT_V2 || (v3 && Object.hasOwn(json, 'links'));

  const issue = v3 ? parseOlderIssue(own(json, 'issue')) : parseIssue(own(json, 'issue'));

  const office = matching(own(json, 'office'), /^[a-z0-9][a-z0-9-]{0,62}$/, 'office', "an office's slug");

  const approvalJson = object(own(json, 'approval'), 'approval');
  const revises = !v3 && Object.hasOwn(approvalJson, 'revises');
  const replaces = revises || (v3 && Object.hasOwn(approvalJson, 'replaces'));
  known(approvalJson, 'approval', [
    ...['reference', 'marksSha256', 'membersSha256', ...(forMembers ? [] : ['publicInputHash']), ...(linked ? ['linksSha256'] : []), ...(replaces ? ['goneMarks', 'notInPublic'] : [])],
    ...(v3 ? ['replaces', 'nothingToMark', ...(forMembers ? [] : ['nothingCut', 'cutsSha256', 'captions', 'notInPublic'])] : ['revises']),
  ]);
  const approval: Bundle['approval'] = {
    // A reply tag (PUBCOPY, ML-H7): no free text, so no name.
    reference: matching(own(approvalJson, 'reference'), REFERENCE, 'approval.reference', 'a reply tag: capital letters, digits and hyphens'),
    marksSha256: matching(own(approvalJson, 'marksSha256'), HEX64, 'approval.marksSha256', '64 lower-case hex digits'),
    ...(forMembers ? {} : { publicInputHash: matching(own(approvalJson, 'publicInputHash'), HEX64, 'approval.publicInputHash', '64 lower-case hex digits') }),
    // The members PDF has no copy hash to approve: its own sha256 binds it.
    membersSha256: matching(own(approvalJson, 'membersSha256'), HEX64, 'approval.membersSha256', '64 lower-case hex digits'),
    ...(linked ? { linksSha256: matching(own(approvalJson, 'linksSha256'), HEX64, 'approval.linksSha256', '64 lower-case hex digits') } : {}),
    ...(replaces
      ? {
          ...(revises
            ? { revises: matching(own(approvalJson, 'revises'), HEX64, 'approval.revises', '64 lower-case hex digits') }
            : { replaces: replacedOf(own(approvalJson, 'replaces')) }),
          goneMarks: countsOf(own(approvalJson, 'goneMarks'), 'approval.goneMarks'),
        }
      : {}),
    ...(replaces || v3 ? { notInPublic: Object.hasOwn(approvalJson, 'notInPublic') ? countsOf(own(approvalJson, 'notInPublic'), 'approval.notInPublic') : {} } : {}),
  };

  const pdfsJson = object(own(json, 'pdfs'), 'pdfs');
  known(pdfsJson, 'pdfs', forMembers ? ['members'] : FILE_AUDIENCES);
  const pdfs: Bundle['pdfs'] = { ...(forMembers ? {} : { public: pdf(own(pdfsJson, 'public'), 'pdfs.public') }), members: pdf(own(pdfsJson, 'members'), 'pdfs.members') };
  const members = hexSha256(pdfs.members);
  if (members !== approval.membersSha256) throw new LoadError(`the members PDF is not the approved one: its sha256 is ${members}`);
  const publicSha256 = pdfs.public === undefined ? undefined : hexSha256(pdfs.public);

  // What was cut, for the loader to compare the two PDFs with (files.ts), or the approval's word that nothing was.
  let cuts: Cut[] | undefined;
  if (v3 && !forMembers) {
    cuts = Object.hasOwn(json, 'cuts') ? parseCuts(json['cuts']) : [];
    const { ranges, pictures, painted } = countCuts(cuts);
    if (Object.hasOwn(approvalJson, 'nothingCut')) {
      if (approvalJson['nothingCut'] !== NOTHING_CUT) throw new LoadError(`approval.nothingCut must say "${NOTHING_CUT}"`);
      if (ranges + pictures + painted > 0) throw new LoadError('approval.nothingCut says nothing was cut from the public PDF, and the bundle has cuts');
      approval.nothingCut = true;
    } else if (ranges + pictures + painted === 0) throw new LoadError(`the bundle says of nothing that it was cut: name the cuts, or approval.nothingCut must say "${NOTHING_CUT}"`);
    const cutsHash = cutsSha256(cuts);
    if (cutsHash !== matching(own(approvalJson, 'cutsSha256') ?? (cuts.length === 0 ? cutsHash : undefined), HEX64, 'approval.cutsSha256', '64 lower-case hex digits')) throw new LoadError(`the cuts are not the approved ones: their sha256 is ${cutsHash}`);
    approval.cutsSha256 = cutsHash;
    approval.captions = Object.hasOwn(approvalJson, 'captions') ? wholeNumber(approvalJson['captions'], 'approval.captions', MAX_CAPTIONS, 0) : 0;
  }
  const marks = marksOf(own(json, 'marks'));
  if (v3) {
    const said = Object.hasOwn(approvalJson, 'nothingToMark');
    if (marks.length === 0 && approvalJson['nothingToMark'] !== NOTHING_TO_MARK) throw new LoadError(`the bundle has no marks: approval.nothingToMark must say "${NOTHING_TO_MARK}"`);
    if (marks.length > 0 && said) throw new LoadError(`approval.nothingToMark says there is nothing to mark, and the bundle has ${marks.length} marks`);
  } else if (marks.length === 0) throw new LoadError('the bundle has no marks: a public file is never loaded without them');
  const computed = marksSha256(marks);
  if (computed !== approval.marksSha256) throw new LoadError(`the marks are not the approved ones: their sha256 is ${computed}`);
  const bundle: Bundle = { format, issue, audience, office, approval, pdfs, marks, ...(cuts === undefined ? {} : { cuts }) };
  if (!linked) return bundle;
  const links = parseLinks(own(json, 'links'));
  // The links are approved for these two files (CONTRACT item 4): the public PDF's sha256 and the approved members one.
  const linksHash = linksSha256({ public: publicSha256 as string, members }, links);
  if (linksHash !== approval.linksSha256) throw new LoadError(`the links are not the approved ones: their sha256 is ${linksHash}`);
  return { ...bundle, ...withoutOldSite(links) };
}

/** The loader as the audit log's actor: audit.ts records a caller that holds no token as the system. */
const LOADER_CALLER: Caller = Object.freeze({ kind: 'anonymous', subject: LOADER, groups: Object.freeze([]), scopes: Object.freeze([]), audience: 'public' });
const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
const hexSha256 = (bytes: Uint8Array): string => sha256(bytes).toString('hex');
/** The bundle's files, by audience: one for an issue for members only, else both. */
const filesOf = (bundle: Bundle): Array<{ audience: (typeof FILE_AUDIENCES)[number]; bytes: Uint8Array }> =>
  FILE_AUDIENCES.flatMap((audience) => {
    const bytes = bundle.pdfs[audience];
    return bytes === undefined ? [] : [{ audience, bytes }];
  });

/** An issue's title and number in words. */
const titled = ({ title, summary }: Contract): string => `${title} (${summary === '' ? 'no volume or number' : summary})`;

/** The cuts by kind: what was compared, and the pages a person has looked at. */
function cutsInWords(cuts: readonly Cut[]): string {
  const { ranges, pictures, painted, noWords } = countCuts(cuts);
  return `ranges of words ${ranges}, pictures ${pictures}, pictures painted over ${painted}, pages with no word ${noWords}`;
}

/** The self_breakglass reason: the operator's approval reference and the hashes approved with it; in nwfl-issue/3 also what the issue is called and who posts it. */
const approvalReason = ({ format, issue, audience, office, approval, marks, cuts }: Bundle): string =>
  `Issue loader, approved as ${approval.reference}` +
  (format === FORMAT_V3 ? ` for ${audience === 'members' ? 'members only' : 'everyone'}: ${titled(issueContract(issue))}, posted as ${office}` : '') +
  (marks.length === 0 ? `: ${NOTHING_TO_MARK} (marks sha256 ${approval.marksSha256})` : `: marks sha256 ${approval.marksSha256}`) +
  (approval.publicInputHash === undefined ? '' : `, public inputHash ${approval.publicInputHash}`) +
  `, members sha256 ${approval.membersSha256}` +
  (approval.nothingCut === undefined ? '' : `, ${NOTHING_CUT}`) +
  (cuts === undefined ? '' : `, cuts sha256 ${approval.cutsSha256} (${cutsInWords(cuts)}), captions ${approval.captions}`) +
  (approval.linksSha256 === undefined ? '' : `, links sha256 ${approval.linksSha256}`) +
  (approval.replaces === undefined
    ? format === FORMAT_V3 && inWords(approval.notInPublic) !== 'none'
      ? `, marks not in public: ${inWords(approval.notInPublic)}`
      : ''
    : `, replaces the ${approval.replaces.state} issue: ${approval.replaces.public === undefined ? 'no public file' : `public sha256 ${approval.replaces.public}`}, members sha256 ${approval.replaces.members}` +
      `, marks gone from public: ${inWords(approval.goneMarks)}, marks not in public: ${inWords(approval.notInPublic)}`) +
  (approval.revises === undefined ? '' : `, revises public sha256 ${approval.revises}, marks gone from public: ${inWords(approval.goneMarks)}, added marks not in public: ${inWords(approval.notInPublic)}`);

export interface Existing {
  id: string;
  kind: string;
  state: string;
  working_version_id: string | null;
  live_version_id: string | null;
  /** The live version's writer and approval reason; null with no live version. */
  created_by_sub: string | null;
  approval_reason: string | null;
  /** Whether the loader wrote the item's first version. */
  loaded: boolean;
}

/** A repeated run: the issue as loaded must be the bundle's, unedited, file for file (by sha256), mark for mark and approval for approval, or it is refused. */
async function unchanged(client: TxClient, bundle: Bundle, slug: string, existing: Existing): Promise<LoadResult> {
  if (existing.kind !== 'document' || !existing.loaded) throw new LoadError(`${slug} already exists and was not written by the loader: it is never touched`);
  if (existing.created_by_sub !== LOADER || existing.working_version_id !== null) {
    throw new LoadError(`${slug} was edited after loading: the loader never revises an issue`);
  }
  const files = await loadedFiles(client, existing.live_version_id as string);
  const held = filesOf(bundle).map(({ audience, bytes }) => fileOf(files, audience, sha256(bytes)));
  const publicFile = bundle.pdfs.public === undefined ? undefined : held[0];
  const membersFile = held.at(-1);
  const marks = (await client.query<Mark>(`SELECT quote, category FROM redaction_mark WHERE content_item_id = $1 AND status = 'active'`, [existing.id])).rows;
  if (
    existing.state !== 'published' ||
    // Defence only: an approved version's files are frozen (0011), so a loaded issue cannot gain or lose one.
    files.length !== held.length ||
    held.includes(undefined) ||
    membersFile === undefined ||
    marksSha256(marks) !== marksSha256(bundle.marks)
  ) {
    throw new LoadError(`${slug} is already loaded, and its files, marks or state differ from the bundle's: the loader never revises an issue`);
  }
  // nwfl-issue/1 knows no links: links attached since (attach.ts) are the links command's to compare.
  if (bundle.links !== undefined && publicFile !== undefined) {
    const stored = await storedLinks(client, { public: publicFile.id, members: membersFile.id });
    const files = { public: publicFile.sha256.toString('hex'), members: membersFile.sha256.toString('hex') };
    if (linksSha256(files, stored.links) !== linksSha256(files, bundle.links)) throw new LoadError(`${slug} is already loaded with other links: the loader never revises an issue`);
  }
  if (existing.approval_reason !== approvalReason(bundle)) throw new LoadError(`${slug} is already loaded under another approval: the loader never revises an issue`);
  return { status: 'unchanged', itemId: existing.id, publicFileId: publicFile?.id ?? '', membersFileId: membersFile.id, marks: marks.length };
}

/** What a replacement brings: the quotes the replaced public file held, and the last step once the new files passed: the old item set aside and the slug handed over. */
interface Replacing {
  before: ReadonlySet<string>;
  setAside: (itemId: string) => Promise<void>;
}

/**
 * The marks as they were found in the bundle's files: every one in the members PDF, and one the public policy withholds that the
 * replaced public file held in the new one too. The others the public PDF does not hold are counted, and the counts are the approved ones.
 */
async function marksInFiles(client: TxClient, bundle: Bundle, itemId: string, ids: { public: string; members: string }, before: ReadonlySet<string>): Promise<{ gone: MarkCounts; notInPublic: MarkCounts }> {
  const found: { gone: MarkCounts; notInPublic: MarkCounts } = { gone: {}, notInPublic: {} };
  const inMembers = await anchoredIn(client, itemId, ids.members);
  const unread = bundle.marks.findIndex((mark) => !inMembers.has(mark.quote));
  if (unread >= 0) throw new LoadError(`marks[${unread}]: the quote is not in the text layer of the members PDF`);
  if (bundle.pdfs.public !== undefined) {
    const inPublic = await anchoredIn(client, itemId, ids.public);
    const policy = new Map((await policyCells(client, 'public')).map((cell) => [cellKey('public', cell.category), cell.action]));
    for (const [n, mark] of bundle.marks.entries()) {
      if (inPublic.has(mark.quote)) continue;
      const withheld = resolveAction(policy, 'public', mark.category) !== 'show';
      if (before.has(mark.quote)) {
        if (withheld) throw new LoadError(`marks[${n}]: the public policy withholds it and the live public PDF holds it, but the new one's text layer does not`);
        found.gone[mark.category] = (found.gone[mark.category] ?? 0) + 1;
      } else if (withheld) found.notInPublic[mark.category] = (found.notInPublic[mark.category] ?? 0) + 1;
    }
  }
  for (const [what, counts, counted] of [
    ['marks gone from the public file', bundle.approval.goneMarks, found.gone],
    ['marks not in the public file', bundle.approval.notInPublic, found.notInPublic],
  ] as const) {
    if (inWords(counts) !== inWords(counted)) throw new LoadError(`${what}: approved ${inWords(counts)}, found ${inWords(counted)}`);
  }
  return found;
}

/**
 * Refuses a PDF that an item at another address holds, live or withdrawn, as either of its files: an issue taken down does not come
 * back under another month. The loader's own files are also compared by their words, so saving one again makes no other PDF of it. The items this address set aside do not count. One run at a time for one PDF, so of two at once the second is refused.
 */
async function refuseHeldElsewhere(client: TxClient, bundle: Bundle, slug: string, words: WordsRead): Promise<void> {
  const files = filesOf(bundle).map(({ audience, bytes }) => ({ audience, digest: sha256(bytes) }));
  for (const digest of [...new Set([...files.map((file) => file.digest.toString('hex')), words.public ?? NO_WORDS, words.members ?? NO_WORDS])].filter((digest) => digest !== NO_WORDS).sort()) await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`issue-loader:pdf:${digest}`]);
  for (const { audience, digest } of files) {
    const { rows } = await client.query<{ slug: string }>(
      `SELECT i.slug FROM stored_file f JOIN content_version v ON v.id = f.version_id JOIN content_item i ON i.id = v.item_id
        WHERE f.sha256 = $1 AND i.slug <> $2 AND NOT starts_with(i.slug, $2 || '-replaced-') LIMIT 1`,
      [digest, slug],
    );
    if (rows[0] !== undefined) throw new LoadError(`the ${audience} PDF is already stored at another address: ${rows[0].slug}`);
  }
  // What the loader read of its own files when it stored them; one stored before it kept that is read now.
  const { rows: stored } = await client.query<{ id: string; slug: string; words: string | null }>(
    `SELECT f.id, i.slug, a.payload ->> 'words_sha256' AS words FROM content_item i JOIN content_version v ON v.item_id = i.id JOIN stored_file f ON f.version_id = v.id
       LEFT JOIN audit_event a ON a.item_id = i.id AND a.subject_id = f.id::text AND a.action = 'file_added' AND a.actor_sub = $2
      WHERE v.created_by_sub = $2 AND i.slug <> $1 AND NOT starts_with(i.slug, $1 || '-replaced-') ORDER BY i.slug, f.id`,
    [slug, LOADER],
  );
  for (const { id, slug: other, words: kept } of stored) {
    const known = kept ?? (await wordsOfOriginal((await client.query<{ bytes: Buffer }>(`SELECT pdf_original_read($1, 'officers') AS bytes`, [id])).rows[0]?.bytes ?? Buffer.alloc(0)));
    const audience = known === NO_WORDS ? undefined : FILE_AUDIENCES.find((file) => words[file] === known);
    if (audience !== undefined) throw new LoadError(`the ${audience} PDF has the same words as one already stored at another address: ${other}`);
  }
}

/** A first run (or, with `replacing`, a replacement): the item, its version, both files and their originals, the marks, the check against the approval, ready, approved, published. */
export async function loadIssue(client: TxClient, bundle: Bundle, contract: Contract, words: WordsRead, replacing?: Replacing): Promise<LoadResult> {
  const office = (await client.query<{ id: string }>(`SELECT id FROM office WHERE slug = $1`, [bundle.office])).rows[0];
  if (office === undefined) throw new LoadError(`unknown office '${bundle.office}'`);
  await refuseHeldElsewhere(client, bundle, contract.slug, words);
  const itemId = randomUUID();
  // The live issue holds the slug until `replacing` has set it aside.
  const slug = replacing === undefined ? contract.slug : `${contract.slug}-new-${itemId}`;
  await client.query(`INSERT INTO content_item (id, slug, kind, office_id) VALUES ($1, $2, 'document', $3)`, [itemId, slug, office.id]);
  // Public visibility (members, for an issue for members only: readable.ts then names it to no one else), on the website only: never the newsletter or email, so ExportEdition never picks it up.
  let version = (
    await client.query<VersionRow>(
      `INSERT INTO content_version (item_id, n, title, summary, visibility, created_by_sub, acting_office_id, target_website, target_newsletter, target_email)
       VALUES ($1, 1, $2, $3, $6, $4, $5, true, false, false) RETURNING *`,
      [itemId, contract.title, contract.summary, LOADER, office.id, bundle.audience === 'members' ? 'members' : 'public'],
    )
  ).rows[0] as VersionRow;
  await addEditor(client, version.id, LOADER);
  await client.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [itemId, version.id]);
  const common = { itemId, versionId: version.id };
  await recordAudit(client, LOADER_CALLER, { ...common, action: 'create', subjectKind: 'content_item', subjectId: itemId, toState: 'draft', actingOfficeId: office.id });

  // Both files before approval (an approved version's files are frozen, 0011). Random ids, never derived.
  const ids = { public: bundle.pdfs.public === undefined ? '' : randomUUID(), members: randomUUID() };
  for (const { audience, bytes } of filesOf(bundle)) {
    await client.query(
      `INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, $3, $4, 'application/pdf', $5, $6, $7)`,
      [ids[audience], version.id, `pdf_original/${ids[audience]}`, audience === 'public' ? `${contract.slug}.pdf` : `${contract.slug}-members.pdf`, bytes.length, sha256(bytes), audience],
    );
    await recordAudit(client, LOADER_CALLER, { ...common, action: 'file_added', subjectKind: 'stored_file', subjectId: ids[audience], payload: { audience, ...(words[audience] === undefined ? {} : { words_sha256: words[audience] }) } });
  }
  // As the issue loader, with no groups (pdf_original_put and redaction_mark_add_file, 0046): each file the bundle has.
  for (const { audience, bytes } of filesOf(bundle)) await storeOriginal(client, { fileId: ids[audience], bytes, sub: LOADER, groups: [] });
  await addFileMarks(client, { itemId, marks: bundle.marks, sub: LOADER, groups: [] }).catch((error: unknown) => {
    throw error instanceof FileMarkError ? new LoadError(error.message) : error;
  });
  // The links before the input hash, which will name them (L3); a file with none attaches nothing.
  const links = bundle.links;
  if (links !== undefined && bundle.pdfs.public !== undefined) {
    // The files the links hash names are the originals just stored (CONTRACT item 4), and no target holds a withheld quote (item 5).
    await approvedFiles(client, version.id, { public: hexSha256(bundle.pdfs.public), members: bundle.approval.membersSha256 }, `${contract.slug}'s files are not the bundle's`);
    refuseWithheldTargets(links, await withheldQuotes(client, itemId), bundle.listed);
    for (const audience of LINK_FILES) {
      if (links[audience].length > 0) {
        await attachLinks(client, { fileId: ids[audience], links: links[audience], reference: bundle.approval.reference, linksSha256: bundle.approval.linksSha256 as string, sub: LOADER });
      }
    }
  }

  const found = await marksInFiles(client, bundle, itemId, ids, replacing?.before ?? new Set());
  await replacing?.setAside(itemId);
  // What the public will be given, from the policy, the marks and the links as they now stand in this transaction.
  if (bundle.approval.publicInputHash !== undefined) {
    await checkPublicInputs(client, ids.public, bundle.approval.publicInputHash, { sha256: hexSha256(bundle.pdfs.public as Uint8Array), links: links?.public ?? [], leftOut: bundle.leftOut?.public ?? [] });
  }

  version = await readyVersion(client, { id: itemId, state: 'draft' }, version, { targets: { website: true, newsletter: false, email: false }, editionId: null, printAsIs: false });
  await recordAudit(client, LOADER_CALLER, {
    ...common,
    action: 'ready',
    subjectKind: 'content_version',
    subjectId: version.id,
    contentHash: version.content_hash,
    fromState: 'draft',
    toState: 'ready',
    actingOfficeId: office.id,
  });
  const reason = approvalReason(bundle);
  // The rule in force, recorded with the approval; the loader breaks glass under either (SOLO-APPROVE).
  const rule = await readRule(client, 'content');
  // Approve, then publish, in this one transaction: the only way 0029 lets an approver publish their own
  // break-glass approval (approved_at = published_at, both now()), and only as the loader.
  const cleared = await approveVersion(client, LOADER_CALLER, version, { kind: 'self_breakglass', reason, rule, actingOfficeId: null });
  await publishVersion(client, LOADER_CALLER, { id: itemId, live_version_id: null, state: 'ready' }, cleared, { backup: false });
  return { status: 'loaded', itemId, publicFileId: ids.public, membersFileId: ids.members, marks: bundle.marks.length, ...found, ...(bundle.cuts === undefined ? {} : { cuts: countCuts(bundle.cuts) }) };
}

/** The quotes of the item's active file marks that were found in this file when they were marked. */
async function anchoredIn(client: TxClient, itemId: string, fileId: string): Promise<Set<string>> {
  const { rows } = await client.query<{ quote: string }>(
    `SELECT m.quote FROM redaction_mark m JOIN redaction_mark_anchor a ON a.mark_id = m.id WHERE m.content_item_id = $1 AND m.status = 'active' AND a.file_id = $2`,
    [itemId, fileId],
  );
  return new Set(rows.map((row) => row.quote));
}

/** Refuses a bundle that would lose a live file's approved links, or bring back a link that was turned off. */
async function refuseLostLinks(client: TxClient, slug: string, files: { public: string; members: string }, { links, listed }: Pick<Bundle, 'links' | 'listed'>): Promise<void> {
  const live = (await storedLinks(client, files)).links;
  const off = new Set(
    (
      await client.query<{ url: string }>(
        `SELECT l.url FROM pdf_link l WHERE l.file_id = ANY($1::uuid[])
           AND (SELECT s.status FROM pdf_link_status s WHERE s.link_id = l.id ORDER BY s.at DESC, s.id DESC LIMIT 1) = 'disabled'`,
        [[files.public, files.members]],
      )
    ).rows.map((row) => row.url),
  );
  for (const audience of LINK_FILES) {
    const next = links?.[audience] ?? [];
    if (live[audience].length > 0 && next.length === 0) throw new LoadError(`${slug}'s live ${audience} file has approved links and the bundle has none for it: they would be lost`);
    if (links !== undefined) refuseLink(links, audience, (link) => off.has(link.url), 'this link was turned off on the live issue', listed);
  }
}

/** The files a bundle replaces: exactly those approval.replaces names. */
function namedFiles(files: readonly LoadedFile[], named: Replaced, slug: string): { public?: LoadedFile; members: LoadedFile } {
  const membersFile = fileOf(files, 'members', Buffer.from(named.members, 'hex'));
  if (membersFile === undefined) throw new LoadError(`approval.replaces.members is not the sha256 of ${slug}'s members original: nothing is replaced`);
  if (named.public === undefined) {
    if (files.some((file) => file.audience === 'public')) throw new LoadError(`${slug} has a public original, and approval.replaces.public does not name it: nothing is replaced`);
    return { members: membersFile };
  }
  const publicFile = fileOf(files, 'public', Buffer.from(named.public, 'hex'));
  if (publicFile === undefined) throw new LoadError(`approval.replaces.public is not the sha256 of ${slug}'s public original: nothing is replaced`);
  return { public: publicFile, members: membersFile };
}

/** A bundle that names what it replaces: the issue there is checked whole, set aside, and the issue loaded as a new item (see the header). */
async function replaceIssue(client: TxClient, bundle: Bundle, named: Replaced, contract: Contract, words: WordsRead, existing: Existing): Promise<LoadResult> {
  const { slug } = contract;
  if (existing.kind !== 'document' || !existing.loaded) throw new LoadError(`${slug} already exists and was not written by the loader: it is never touched`);
  if (existing.state === 'published' && existing.approval_reason === approvalReason(bundle)) return unchanged(client, bundle, slug, existing);
  // Loaded once, by its approval: an officer who took it down since, or a later bundle, has the last word.
  const again = await client.query(`SELECT 1 FROM content_version WHERE created_by_sub = $1 AND approval_reason = $2 LIMIT 1`, [LOADER, approvalReason(bundle)]);
  if (again.rows.length > 0) throw new LoadError(`${slug}: this bundle was loaded before, and what it loaded was taken down or replaced since: it is never loaded twice`);
  if (existing.state !== (named.state === 'live' ? 'published' : 'withdrawn')) throw new LoadError(`${slug} is ${existing.state}, and approval.replaces.state says ${named.state}: nothing is replaced`);
  if (existing.created_by_sub !== LOADER || existing.working_version_id !== null) throw new LoadError(`${slug} was edited after loading: its files are not replaced`);
  const files = await loadedFiles(client, existing.live_version_id as string);
  const old = namedFiles(files, named, slug);
  if (old.public !== undefined && bundle.audience === 'members' && existing.state === 'published') throw new LoadError(`${slug} is open to the public: only an officer takes it down`);

  const item = await loadItem(client, existing.id);
  const live = await loadVersion(client, existing.live_version_id as string);
  if (item.office_slug !== bundle.office || live.title !== contract.title || live.summary !== contract.summary) {
    throw new LoadError(`the bundle's office, months, volume or number is not ${slug}'s: only its files are replaced`);
  }
  // The item is locked, so no mark is added to it while this runs (a mark's reference to its item waits).
  const marks = (await client.query<{ field: string | null; quote: string; category: string }>(`SELECT field, quote, category FROM redaction_mark WHERE content_item_id = $1 AND status = 'active'`, [item.id])).rows;
  const kept = new Map<string, string>(bundle.marks.map((mark) => [mark.quote, mark.category]));
  const lost = marks.filter((mark) => mark.field !== 'file' || kept.get(mark.quote) !== mark.category).length;
  if (lost > 0) throw new LoadError(`${lost} of ${slug}'s active marks are not in the bundle: a mark is taken off by two officers, never by the loader`);
  if (marks.length === bundle.marks.length && filesOf(bundle).every(({ audience, bytes }) => old[audience]?.sha256.equals(sha256(bytes)) === true) && filesOf(bundle).length === files.length) {
    throw new LoadError(`the bundle changes nothing of ${slug}: its files and marks are the ones it replaces`);
  }
  // An issue for members only has no links: they are approved for two files (links.ts).
  if (old.public !== undefined) await refuseLostLinks(client, slug, { public: old.public.id, members: old.members.id }, bundle);

  const result = await loadIssue(client, bundle, contract, words, {
    before: old.public === undefined ? new Set() : await anchoredIn(client, item.id, old.public.id),
    setAside: async (itemId) => {
      // The slug first, so the withdrawal's ledger row is of the item as it stays. Its own id: never taken, however often an issue is replaced.
      await client.query(`UPDATE content_item SET slug = $2, updated_at = now() WHERE id = $1`, [item.id, `${slug}-replaced-${item.id}`]);
      await withdrawItem(client, LOADER_CALLER, item, { voidedFor: null, note: 'Replaced by a newer copy of this issue. It cannot be restored.', payload: { slug, replaced_by: itemId } });
      await client.query(`UPDATE content_item SET slug = $2 WHERE id = $1`, [itemId, slug]);
    },
  });
  return { ...result, status: 'replaced', replacedItemId: item.id };
}

/** The item at a slug, locked for the rest of the transaction, with what decides whether the loader wrote it as it stands. */
export async function findIssue(client: TxClient, slug: string): Promise<Existing | undefined> {
  return (
    await client.query<Existing>(
      `SELECT i.id, i.kind, i.state, i.working_version_id, i.live_version_id, v.created_by_sub, v.approval_reason,
         EXISTS (SELECT 1 FROM content_version f WHERE f.item_id = i.id AND f.n = 1 AND f.created_by_sub = $2) AS loaded
       FROM content_item i LEFT JOIN content_version v ON v.id = i.live_version_id WHERE i.slug = $1 FOR UPDATE OF i`,
      [slug, LOADER],
    )
  ).rows[0];
}

export interface LoadedFile {
  id: string;
  audience: string;
  sha256: Buffer;
}

/** A version's files whose originals are stored. */
export async function loadedFiles(client: TxClient, versionId: string): Promise<LoadedFile[]> {
  return (
    await client.query<LoadedFile>(
      `SELECT f.id, f.audience, f.sha256 FROM stored_file f WHERE f.version_id = $1 AND EXISTS (SELECT 1 FROM pdf_original o WHERE o.file_id = f.id)`,
      [versionId],
    )
  ).rows;
}

/** The file for this audience with these bytes' sha256, if the version holds one. */
export const fileOf = (files: readonly LoadedFile[], audience: string, digest: Buffer): LoadedFile | undefined =>
  files.find((file) => file.audience === audience && file.sha256.equals(digest));

/**
 * The version's two stored originals, by the sha256 the links hash names (CONTRACT item 4): refused,
 * with `refusal`, unless both are there and the version holds no other.
 */
export async function approvedFiles(client: TxClient, versionId: string, sha: FileHashes, refusal: string): Promise<{ public: LoadedFile; members: LoadedFile }> {
  const files = await loadedFiles(client, versionId);
  const publicFile = fileOf(files, 'public', Buffer.from(sha.public, 'hex'));
  const membersFile = fileOf(files, 'members', Buffer.from(sha.members, 'hex'));
  if (files.length !== 2 || publicFile === undefined || membersFile === undefined) throw new LoadError(`${refusal}: links are attached only to the files approved with them`);
  return { public: publicFile, members: membersFile };
}

/** The public file as approved: its sha256 (hex), the links taken over, and those to the group's earlier site that were left out. */
interface PublicAsApproved {
  sha256: string;
  links: readonly Link[];
  leftOut: readonly Link[];
}

/**
 * Refuses unless the public's copy of the file would be made from the approved inputs (store.ts inputHash), as they
 * stand in this transaction. With links left out, the approval may have been given over the inputs with them in: these
 * same inputs and exactly those links pass too.
 */
export async function checkPublicInputs(client: TxClient, fileId: string, approved: string, file: PublicAsApproved): Promise<void> {
  const inputs = await inputsFor(client, fileId, 'public');
  const computed = inputs?.kind === 'copy' ? inputs.hash.toString('hex') : 'none';
  if (computed === approved) return;
  if (inputs?.kind === 'copy' && file.leftOut.length > 0) {
    const asked = askedLinks([...file.links, ...file.leftOut].map((link) => ({ ...link, rect: [...link.rect], host: hostOf(link) })), inputs.request.quotes);
    if (inputHash(Buffer.from(file.sha256, 'hex'), { ...inputs.request, links: asked.links }, undefined, asked.urls).toString('hex') === approved) return;
  }
  throw new LoadError(`the public copy's inputs are not the approved ones: computed ${computed}`);
}

/** A bundle in an earlier format: unchanged when it is exactly what is live, and refused in every other case, with one line. */
async function asLoaded(client: TxClient, bundle: Bundle, { slug, title, summary }: Contract): Promise<LoadResult> {
  const existing = await findIssue(client, slug);
  if (existing?.live_version_id == null) throw new LoadError(NO_LONGER_LOADED);
  // The approval of these formats does not say what the issue is called or who posts it.
  const live = await loadVersion(client, existing.live_version_id);
  if (live.title !== title || live.summary !== summary || (await loadItem(client, existing.id)).office_slug !== bundle.office) throw new LoadError(NO_LONGER_LOADED);
  return unchanged(client, bundle, slug, existing).catch((error: unknown) => {
    throw error instanceof LoadError ? new LoadError(NO_LONGER_LOADED) : error;
  });
}

/** Loads the issue in one transaction, or finds it already loaded exactly so. A LoadError leaves nothing behind. */
export async function applyBundle(db: Db, bundle: Bundle): Promise<LoadResult> {
  const contract = issueContract(bundle.issue);
  // Before the transaction: reading both PDFs takes the longest, and needs nothing of the database.
  const words = bundle.format === FORMAT_V3 ? await checkFiles(bundle) : {};
  return inTransaction(db, async (client) => {
    // Reading both PDFs to anchor the marks keeps this transaction idle for seconds on a large
    // issue; the server's idle-in-transaction timeout (30 s on pg-nwfl) must not end it midway.
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    // One run at a time for one address: with nothing loaded there yet, there is no row for a second run to wait on.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`issue-loader:${contract.slug}`]);
    if (bundle.format !== FORMAT_V3) return asLoaded(client, bundle, contract);
    const { replaces } = bundle.approval;
    if (replaces !== undefined) {
      // Waits for any run (or officer) that holds the item, so what is read next is what that one left: another item may hold the slug by then.
      await client.query(`SELECT 1 FROM content_item WHERE slug = $1 FOR UPDATE`, [contract.slug]);
      const live = await findIssue(client, contract.slug);
      if (live === undefined) throw new LoadError(`${contract.slug} is not loaded: there is nothing to replace`);
      return replaceIssue(client, bundle, replaces, contract, words, live);
    }
    const existing = await findIssue(client, contract.slug);
    return existing === undefined ? loadIssue(client, bundle, contract, words) : unchanged(client, bundle, contract.slug, existing);
  });
}

/** What the result line adds: the item set aside, the marks not in the public file, and the cuts looked for. */
function details(result: LoadResult, { cuts, leftOut }: Bundle): string {
  const missing = inWords(result.notInPublic);
  return (
    (result.replacedItemId === undefined ? '' : `, in place of item ${result.replacedItemId}, marks gone from the public file: ${inWords(result.gone)}`) +
    (result.replacedItemId === undefined && missing === 'none' ? '' : `, marks not in it: ${missing}`) +
    (result.cuts === undefined || cuts === undefined ? '' : `, cuts: ${cutsInWords(cuts)}`) +
    leftOutInWords(leftOut)
  );
}

/** The command: exit 0 loaded, replaced or unchanged, 2 refused before the database, 1 refused or failed in it (nothing applied). */
export async function runLoad(argv: string[], env: Env, stdin: Stdin, say: (line: string) => void): Promise<number> {
  if (argv.length !== 1 || argv[0] !== '-') {
    say('usage: node dist/load/cli.js -   (the bundle is read from stdin only: never a path, URL or mounted file)');
    return 2;
  }
  let bundle: Bundle;
  try {
    bundle = parseBundle(await readBundleJson(env, stdin, MAX_BUNDLE_BYTES));
  } catch (error) {
    say(`load: ${(error as Error).message}`);
    return 2;
  }
  let pool: ReturnType<typeof createPool> | undefined;
  try {
    // Inside the try: refused connection settings (PGSSLMODE) end the run like any failure, never as a crash.
    pool = createPool(env);
    const result = await applyBundle(pool, bundle);
    say(`${result.status}: item ${result.itemId}, ${result.publicFileId === '' ? 'no public file' : `public file ${result.publicFileId}`}, members file ${result.membersFileId}, ${result.marks} marks${details(result, bundle)}`);
    return 0;
  } catch (error) {
    if (error instanceof LoadError) {
      say(`load refused, nothing applied: ${error.message}`);
      return 1;
    }
    const open = notKnown('load', error);
    if (open !== undefined) {
      say(open);
      return 1;
    }
    // The driver's code only: its message can echo a value it refused.
    const code = (error as { code?: unknown }).code;
    say(`load failed, nothing applied: ${error instanceof DatabaseSettingsError ? error.message : typeof code === 'string' ? code : 'error'}`);
    return 1;
  } finally {
    await pool?.end();
  }
}
