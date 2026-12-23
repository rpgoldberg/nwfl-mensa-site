// @ts-check
// The REAL API for the redaction leak test (REDACT R2b), never the stand-in:
// a fresh database in the throwaway Postgres (apps/api/scripts/test-db.sh),
// migrated by the API's own migrate.sh, seeded with random canary strings that
// the redaction policy or a mark withholds from the public, then the API's
// production entrypoint (apps/api/dist/main.js; run `npm run build` in
// apps/api first). Its one token client is the test identity provider
// (SITE_OIDC_ISSUER, over https; IDP_CA_FILE is its certificate): a call
// without a token is the public's, as every call of the crawl is.
//
// A14: the members view. Each of MEMBER_SUBS (comma separated) has member
// standing (a member_account row, verified today); each of PENDING_SUBS a
// pending row (AC6 b: standing lives here, not in the token's groups); each of
// REJECTED_SUBS the rejected sign-up and the removed, never-checked row
// RejectSignup leaves (W-SIGNUP fix 1); the provider's pending account has no row. A public
// article carries a members passage, a members article and an officers
// article carry canaries of their own: the public, and the pending account,
// must see none of them, a member the first two, and /news shows nobody the
// officers article.
//
// REDACT-LOOK (0022, the editor's 11-02 decision): the public is shown members'
// names, and still has their phones, addresses and e-mails withheld. So every
// canary is marked in one of those categories, and S holds what the public must
// now be shown: a marked member's name on a page and in the PDF, and a marked
// on-behalf-of byline.
//
// A PDF on a marked item carries a canary of its own and a marked phone
// (REDACT R3c); the stack is ready only once the PDF worker (dist/worker.js,
// as its own role nwfl_worker, W-WORKER) has made its copies, so the crawl
// fetches a redacted copy, never "not ready". An issue of the newsletter, in
// the issue loader's shape, holds a public PDF and a members PDF: /news links
// the first, and the members file's id must reach no public response.
//
// LINKS L4: three approved links on that PDF, attached before the worker runs: one plain, one whose
// target holds the marked phone canary, and one (on its second page) turned off once the worker has made
// copies holding it. The worker (L3) writes into each copy the links it holds: the plain one in every
// copy, the held one only in the members copy (store.ts leaves it out of the public's), and the third in
// the first copies only; it then makes the copies served now without it. The stack then seeds the held one
// into the public's copy too, as a worker with that bug would, so only the read's own check against the marks
// (targetHolds) stands between the public and its target. The leaving page shows the
// first, is the 404 for the second, and says the third was turned off (the ledger the worker writes
// names the copies each audience was served, so the read can tell the audience's copy carried it).
//
// NEWS-RENDER R5a: the render job runs here too, as the worker's role, in this process (the deployment's
// worker asks the render sidecar; this local stack uses R0's local path): with the real Typst when
// NWFL_TYPST names it, else a stand-in that answers every proof with a made-up two-page PDF (the CI web
// job has no Typst). /fixture says which (renderer: typst or stand-in).
// NEWS-RENDER R5b-1: every final passes the PDF gate's text check in its capped child (the worker's in-pod mode,
// dist/pdf/gate-isolated.js isolatedText) before it is stored, and the API keeps the finals current every second
// (FINALS_KEEPER_MS), so a takedown's re-render shows within a few seconds.
//
// Ready when GET /fixture on STACK_PORT answers: the canaries, the ids the
// test needs and how many times each canary is stored (the positive control:
// a canary that never reached the database would pass vacuously). On SIGTERM
// or SIGINT it stops the API and the worker it started and drops its database. Loopback only; the
// superuser password is read from the environment and never printed.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import http from 'node:http';
import path from 'node:path';
import { syntheticPdf } from '../synthetic-pdf.mjs';

const url = process.env['NWFL_TEST_DATABASE_URL'];
const container = process.env['NWFL_TEST_PG_CONTAINER'];
if (!url || !container) {
  console.error('redaction stack: start the throwaway Postgres first (apps/api/scripts/test-db.sh start) and export what it prints');
  process.exit(2);
}
const pg = new URL(url);
const apiPort = Number(process.env['API_PORT'] ?? 9101);
const healthPort = Number(process.env['API_HEALTH_PORT'] ?? 9102);
const stackPort = Number(process.env['STACK_PORT'] ?? 9103);
// A14: the API's token client, and the accounts with member standing, and with pending standing.
const oidc = { issuer: process.env['SITE_OIDC_ISSUER'], jwks: process.env['SITE_OIDC_JWKS_URL'], ca: process.env['IDP_CA_FILE'] };
/** @param {string | undefined} list */
const subs = (list) => (list ?? '').split(',').filter((s) => s !== '');
const memberSubs = subs(process.env['MEMBER_SUBS']);
const pendingSubs = subs(process.env['PENDING_SUBS']);
const rejectedSubs = subs(process.env['REJECTED_SUBS']);
const API_MAIN = path.resolve(import.meta.dirname, '../../../api/dist/main.js');
// The PDF worker (W-WORKER): its own process and database role make the redacted copies.
const API_WORKER = path.resolve(import.meta.dirname, '../../../api/dist/worker.js');
// NEWS-RENDER R5a: the worker's pool and the render job, from the API's build.
const API_WORKER_POOL = path.resolve(import.meta.dirname, '../../../api/dist/pdf/worker.js');
const API_RENDER_JOB = path.resolve(import.meta.dirname, '../../../api/dist/render/render-job.js');
const API_GATE = path.resolve(import.meta.dirname, '../../../api/dist/pdf/gate-isolated.js');
const TYPST = process.env['NWFL_TYPST'];

// The roles the API's own test helpers use (apps/api/test/helpers/pg.ts); 0000_grants.sql names nwfl.
const MIGRATOR = { user: 'nwfl_migrator', password: 'migrator-pw' };
const APP = { user: 'nwfl', password: 'app-pw' };
const WORKER = { user: 'nwfl_worker', password: 'worker-pw' };
const db = `nwfl_redact_e2e_${randomBytes(4).toString('hex')}`;
// LINKS L4: the link ids of the marked item's public PDF (26 lower-case base32 characters).
const LINK_IDS = { plain: 'redactlinkplainaaaaaaaaaaa', held: 'redactlinkheldaaaaaaaaaaaa', off: 'redactlinkoffaaaaaaaaaaaaa' };

/**
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, input?: string }} [options]
 * @returns {Promise<string>}
 */
function docker(args, { env = {}, input } = {}) {
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', ...envArgs, String(container), ...args], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`docker exec ${args[0]} failed: ${stderr || error.message}`));
      else resolve(stdout);
    });
    child.stdin?.end(input ?? '');
  });
}

/** psql inside the container, as the superuser, on stdin. @param {string} database @param {string} sql */
const psql = (database, sql) =>
  docker(['psql', '-h', '127.0.0.1', '-U', decodeURIComponent(pg.username), '-d', database, '-v', 'ON_ERROR_STOP=1', '-q', '-At'], {
    env: { PGPASSWORD: decodeURIComponent(pg.password) },
    input: sql,
  });

/** A SQL string literal. @param {string} s */
const q = (s) => `'${s.replaceAll("'", "''")}'`;
/** A JSON value as a jsonb literal. @param {unknown} v */
const j = (v) => `${q(JSON.stringify(v))}::jsonb`;

const canary = (/** @type {string} */ name) => `${name}${randomBytes(6).toString('hex')}`;
// The canaries: random, so none can already be in the site's code or content.
const hex = randomBytes(6).toString('hex');
const C = {
  // An accented name, in a title marked as an address, and in the item's slug (which the API must withhold).
  accentedName: `Zoë Quillfeather${hex}`,
  slugName: `zoe-quillfeather${hex}`,
  phone: canary('phone'),
  reportPhone: canary('reportphone'),
  whole: canary('whole'),
  email: canary('email'),
  occurrenceTitle: canary('occtitle'),
  address: canary('address'),
  detail: canary('detail'),
  eventUrl: canary('eventurl'),
  seriesTitle: canary('seriestitle'),
  seriesSlug: canary('seriesslug'),
  description: canary('description'),
  venueName: canary('venuename'),
  venueUrl: canary('venueurl'),
  homeName: canary('homename'),
  // In the PDF and, so that its mark anchors (a mark found in no field hides the item), in the body.
  pdfName: canary('pdfname'),
  // A14: a members passage in a public article; a members article's body; an officers article's title and body.
  // D1 (11-03): a members article's title and summary are public (a teaser), so they are no canary: MEMBERS_TEASER.
  membersPassage: canary('memberspassage'),
  membersBody: canary('membersbody'),
  officersTitle: canary('officerstitle'),
  officersBody: canary('officersbody'),
  // PUBLISH-TRUTH P6: public minutes with a members passage, and members-only minutes, whose title the public is not
  // told either: /minutes names no members piece to the public (only /news teases, and only articles, D1).
  minutesPassage: canary('minutespassage'),
  minutesTitle: canary('minutestitle'),
  minutesBody: canary('minutesbody'),
};

// What the public is shown since 0022 (the editor, 11-02): each marked member_name. The positive control of SPEC L11.
const S = {
  // On the home page, in an announcement's body.
  name: canary('shownname'),
  // In the PDF and, so that its mark anchors, in the body.
  pdfName: canary('shownpdfname'),
  // The president's report's on-behalf-of byline. The site shows no byline: the API's answer to the public carries it.
  byline: canary('shownbyline'),
};

const ids = {
  president: randomUUID(),
  treasurer: randomUUID(),
  accented: randomUUID(),
  plain: randomUUID(),
  report: randomUUID(),
  whole: randomUUID(),
  hidden: randomUUID(),
  helpers: randomUUID(),
  bistro: randomUUID(),
  room: randomUUID(),
  home: randomUUID(),
  series: randomUUID(),
  games: randomUUID(),
  potluck: randomUUID(),
  online: randomUUID(),
  pdf: randomUUID(),
  issue: randomUUID(),
  issuePublicPdf: randomUUID(),
  issueMembersPdf: randomUUID(),
  openArticle: randomUUID(),
  membersArticle: randomUUID(),
  officersArticle: randomUUID(),
  openMinutes: randomUUID(),
  membersMinutes: randomUUID(),
  draftSet: randomUUID(),
  draftPicture: randomUUID(),
};
/** P6: what the public minutes say to everyone, beside their members passage: the crawl's sign it read /minutes. */
const MINUTES_PLAIN = 'The committee met at the library';
/** A14: what the open article says to everyone, beside its members passage. */
const ARTICLE_PLAIN = 'The lunch moves across town in March';
/** D1: what the public is shown of the members article, by title and summary with the box: the teaser's positive control. */
const MEMBERS_TEASER = { title: 'Members picnic sign-up', summary: 'Bring a dish to share.' };
/** What the PDF says besides its canaries: the crawl's sign that it read the copy. */
const PDF_PLAIN = 'Bring a folding chair';

/**
 * A PDF in Helvetica, a page for each list of lines, each page drawn by a Flate-compressed content
 * stream, with a correct cross-reference table. Built by hand: the web app carries no PDF writer.
 * @param {string[][]} pages
 */
function linesPdf(...pages) {
  const esc = (/** @type {string} */ t) => t.replace(/[\\()]/g, '\\$&');
  const stream = (/** @type {string[]} */ lines) => {
    const content = deflateSync(Buffer.from(lines.map((line, n) => `BT /F1 12 Tf 72 ${720 - 20 * n} Td (${esc(line)}) Tj ET`).join('\n'), 'latin1'));
    return Buffer.concat([Buffer.from(`<< /Length ${content.length} /Filter /FlateDecode >>\nstream\n`), content, Buffer.from('\nendstream')]);
  };
  // Objects 1 to 3: the catalog, the page tree and the font; then each page (4, 6, ...) and its content stream.
  const page = (/** @type {number} */ n) => 4 + 2 * n;
  /** @type {Buffer[]} */
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(`<< /Type /Pages /Kids [${pages.map((_, n) => `${page(n)} 0 R`).join(' ')}] /Count ${pages.length} >>`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'),
    ...pages.flatMap((lines, n) => [
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page(n) + 1} 0 R >>`),
      stream(lines),
    ]),
  ];
  const header = Buffer.from('%PDF-1.7\n');
  const parts = [header];
  /** @type {number[]} */
  const offsets = [];
  let at = header.length;
  objects.forEach((body, i) => {
    offsets.push(at);
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    parts.push(obj);
    at += obj.length;
  });
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
  parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

// Two pages: LINKS L4's turned-off link is on the second.
const PDF = linesPdf([`Receipts: call ${C.phone} by Friday.`, `Signed by ${C.pdfName} for the board.`, `${PDF_PLAIN} to the picnic.`, `Thanks to ${S.pdfName}.`], ['Directions on the back.']);
// The newsletter issue's two PDFs, as the issue loader stores them (apps/api README, "Loading a newsletter issue").
const ISSUE = { title: 'Pensa Mensa, October-November 2026', summary: 'Volume 30, Number 5', plain: 'Puzzle corner answers' };
const ISSUE_PUBLIC_PDF = linesPdf(['Pensa Mensa', `${ISSUE.plain} on page 4.`]);
const ISSUE_MEMBERS_PDF = linesPdf(['Pensa Mensa, the members edition', `${ISSUE.plain} on page 4.`]);
const PLAIN_SLUG = 'treasurer-plain-summary';

const para = (/** @type {string[]} */ ...texts) => ({ type: 'paragraph', children: texts.map((text) => ({ type: 'text', text })) });

/**
 * One published item, the way apps/api/test/helpers/content.ts publishes it: a version, ready with
 * its hash, approved with its public tree and search text, then live. Its files are attached before
 * the version is approved (an approved version's files are frozen, 0011).
 * The public tree is the body unless given: the API's approval makes it with each members passage a
 * placeholder, and a members or officers item's a single placeholder (apps/api/src/content/tree.ts).
 * An officers item never targets the newsletter (0003: officers items are not distributed).
 * @param {{ id: string, slug: string, kind: string, office: string, title: string, summary?: string, body: unknown[], publicBody?: unknown[], visibility?: 'public' | 'members' | 'officers', onBehalfOf?: string, daysAgo: number, files?: { id: string, bytes: Buffer, name: string, audience: 'public' | 'members' }[] }} i
 */
function item(i) {
  const v = randomUUID();
  const body = { blocks: i.body };
  const publicBody = { blocks: i.publicBody ?? i.body };
  return `
INSERT INTO content_item (id, slug, kind, office_id) VALUES (${q(i.id)}, ${q(i.slug)}, ${q(i.kind)}, ${q(i.office)});
INSERT INTO content_version (id, item_id, n, title, summary, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, on_behalf_of)
  VALUES (${q(v)}, ${q(i.id)}, 1, ${q(i.title)}, ${i.summary ? q(i.summary) : 'NULL'}, ${q(i.visibility ?? 'public')}, ${j(body)}, 'sub-author', ${q(i.office)}, ${i.visibility === 'officers' ? 'false' : 'true'}, ${i.onBehalfOf ? q(i.onBehalfOf) : 'NULL'});
${(i.files ?? [])
  .map(
    (f) => `INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience)
  VALUES (${q(f.id)}, ${q(v)}, ${q(`files/${f.id}`)}, ${q(f.name)}, 'application/pdf', ${f.bytes.length}, decode(${q(createHash('sha256').update(f.bytes).digest('hex'))}, 'hex'), ${q(f.audience)});`,
  )
  .join('\n')}
UPDATE content_version SET status = 'ready', content_hash = sha256(convert_to(${q(JSON.stringify(body))}, 'UTF8')), ready_at = now() WHERE id = ${q(v)};
UPDATE content_version SET status = 'cleared', approved_at = now() - interval '${i.daysAgo} days', approved_by_sub = 'sub-webmaster', approval_kind = 'normal',
  public_ast = ${j(publicBody)}, search_public = to_tsvector('english', ${q(i.title)}), search_members = to_tsvector('english', ${q(i.title)}) WHERE id = ${q(v)};
UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = ${q(v)};
UPDATE content_item SET state = 'ready' WHERE id = ${q(i.id)};
UPDATE content_item SET state = 'published', live_version_id = ${q(v)} WHERE id = ${q(i.id)};`;
}

/** A mark, through the API's own writer (0014), as an officer. @param {string} kind @param {string} subject @param {string | null} field @param {string | null} quote @param {string} category */
const mark = (kind, subject, field, quote, category) =>
  `SELECT 1 FROM redaction_mark_add(${q(kind)}, ${q(subject)}, ${field ? q(field) : 'NULL'}, ${quote ? q(quote) : 'NULL'}, ${q(category)}, 'sub-officer', ARRAY['nwfl-members', 'nwfl-officers'], '0af7651916cd43dd8448eb211c80319c');`;

/** DRAFT_PICTURE=yes: a picture set in draft with one stored picture, as the API writes them (apps/api/test/helpers/picture-sets.ts). */
function draftPictureSet() {
  const v = randomUUID();
  const copies = [['webp', 512], ['webp', 1024], ['webp', 1600], ['jpeg', 1024], ['jpeg', 2048]];
  return `
INSERT INTO content_item (id, kind, slug, office_id, state) VALUES (${q(ids.draftSet)}, 'picture_set', 'made-up-pictures', ${q(ids.president)}, 'draft');
INSERT INTO content_version (id, item_id, n, title, status, visibility, target_newsletter, target_email, created_by_sub, acting_office_id)
  VALUES (${q(v)}, ${q(ids.draftSet)}, 1, 'Made-up set', 'draft', 'public', false, false, 'sub-author', ${q(ids.president)});
UPDATE content_item SET working_version_id = ${q(v)} WHERE id = ${q(ids.draftSet)};
INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES (${q(ids.draftPicture)}, ${q(ids.draftSet)}, sha256('upload'::bytea), 1000, 'sub-author');
INSERT INTO picture_rendition (picture_id, rendition, mime_type, width, height, size_bytes, sha256) VALUES
  ${copies.map(([type, edge]) => `(${q(ids.draftPicture)}, '${type}_${edge}', 'image/${type}', ${edge}, ${Number(edge) * 0.75}, 900, sha256('${type}_${edge}'::bytea))`).join(',\n  ')};
UPDATE picture SET stored_at = now(), pipeline_version = 'made-up-1' WHERE id = ${q(ids.draftPicture)};
INSERT INTO picture_entry (version_id, picture_id, item_id, position, caption, alt_text, taken_month, people, names_in_text, child, taken_at_home, private_details, rights, audience)
  VALUES (${q(v)}, ${q(ids.draftPicture)}, ${q(ids.draftSet)}, 1, 'A made-up lunch', 'Six people around a long table', '2026-10-01', 'nobody', 'none', 'no', 'no', 'none', 'own', 'public');`;
}

const SEED = `
BEGIN;
INSERT INTO office (id, slug, title, kind, sort_order, role_alias, role_alias_verified_on) VALUES
  (${q(ids.president)}, 'president', 'President', 'elected', 1, 'president@nwflorida.us', current_date),
  (${q(ids.treasurer)}, 'treasurer', 'Treasurer', 'elected', 4, NULL, NULL);
INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES
  (${q(ids.president)}, 'Alex Sample', '2026-01-01', 'active'),
  (${q(ids.treasurer)}, 'Riley Testcase', '2026-01-01', 'active');
${item({ id: ids.accented, slug: `${C.slugName}-q3`, kind: 'treasurer_summary', office: ids.treasurer, title: `Report by ${C.accentedName}`, body: [para(`Receipts: call ${C.phone} by Friday.`), para(`Signed by ${C.pdfName}.`), para(`Thanks to ${S.pdfName}.`)], daysAgo: 2, files: [{ id: ids.pdf, bytes: PDF, name: 'receipts.pdf', audience: 'public' }] })}
${item({ id: ids.plain, slug: PLAIN_SLUG, kind: 'treasurer_summary', office: ids.treasurer, title: 'April to June', body: [para('Closing balance: $2,543.10')], daysAgo: 90 })}
${item({ id: ids.report, slug: 'president-report', kind: 'president_report', office: ids.president, title: 'A busy autumn', onBehalfOf: `${S.byline}, guest writer`, body: [para(`Rides to the picnic: call ${C.reportPhone} any evening.`)], daysAgo: 1 })}
${item({ id: ids.whole, slug: 'remembering-a-friend', kind: 'announcement', office: ids.president, title: 'Remembering a friend', body: [para(`Words by ${C.whole}`)], daysAgo: 1 })}
${item({ id: ids.hidden, slug: 'mailing-list', kind: 'announcement', office: ids.president, title: 'Mailing list', body: [para(`Write to ${C.email} to join.`)], daysAgo: 2 })}
${item({ id: ids.helpers, slug: 'helpers-wanted', kind: 'announcement', office: ids.president, title: 'Helpers wanted', body: [para('The picnic needs two more helpers.'), para(`Sign up with ${S.name}.`)], daysAgo: 3 })}
${item({
  id: ids.issue,
  slug: 'pensa-mensa-2026-10',
  kind: 'document',
  office: ids.president,
  title: ISSUE.title,
  summary: ISSUE.summary,
  body: [],
  daysAgo: 1,
  files: [
    { id: ids.issuePublicPdf, bytes: ISSUE_PUBLIC_PDF, name: 'pensa-mensa-2026-10.pdf', audience: 'public' },
    { id: ids.issueMembersPdf, bytes: ISSUE_MEMBERS_PDF, name: 'pensa-mensa-2026-10-members.pdf', audience: 'members' },
  ],
})}
${item({
  id: ids.openArticle,
  slug: 'a-new-home-for-lunch',
  kind: 'article',
  office: ids.president,
  title: 'A new home for the Wednesday lunch',
  body: [para(`${ARTICLE_PLAIN}.`), { type: 'members', children: [para(`The side gate code is ${C.membersPassage}.`)] }],
  publicBody: [para(`${ARTICLE_PLAIN}.`), { type: 'redacted' }],
  daysAgo: 2,
})}
${item({ id: ids.membersArticle, slug: 'members-picnic', kind: 'article', office: ids.president, title: MEMBERS_TEASER.title, summary: MEMBERS_TEASER.summary, visibility: 'members', body: [para(`Meet at ${C.membersBody}.`)], publicBody: [{ type: 'redacted' }], daysAgo: 3 })}
${item({ id: ids.officersArticle, slug: 'board-notes', kind: 'article', office: ids.president, title: `Board notes ${C.officersTitle}`, visibility: 'officers', body: [para(`Notes: ${C.officersBody}.`)], publicBody: [{ type: 'redacted' }], daysAgo: 4 })}
${item({
  id: ids.openMinutes,
  slug: 'minutes-autumn',
  kind: 'minutes',
  office: ids.president,
  title: 'Autumn committee meeting',
  body: [para(`${MINUTES_PLAIN}.`), { type: 'members', children: [para(`The hall key is with ${C.minutesPassage}.`)] }],
  publicBody: [para(`${MINUTES_PLAIN}.`), { type: 'redacted' }],
  daysAgo: 2,
})}
${item({ id: ids.membersMinutes, slug: 'minutes-members', kind: 'minutes', office: ids.president, title: `Members meeting ${C.minutesTitle}`, summary: `Dues and ${C.minutesTitle}`, visibility: 'members', body: [para(`Agreed: ${C.minutesBody}.`)], publicBody: [{ type: 'redacted' }], daysAgo: 3 })}
${memberSubs.map((sub) => `INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES (${q(sub)}, 'member', 'invite', 'sub-officer', now(), current_date);`).join('\n')}
${pendingSubs.map((sub) => `INSERT INTO member_account (sub, status, route) VALUES (${q(sub)}, 'pending', 'signup');`).join('\n')}
${rejectedSubs.map((sub, i) => `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES (${q(sub)}, 'Dana Sample', 'dana.sample@example.org', 'Dana', 'Sample', '${990_000_001 + i}');
INSERT INTO member_account (sub, status, route) VALUES (${q(sub)}, 'pending', 'signup');
UPDATE signup_request SET decision = 'rejected', decided_at = now(), decided_by_sub = 'sub-officer' WHERE sub = ${q(sub)};
UPDATE member_account SET status = 'removed', removed_at = now(), updated_at = now() WHERE sub = ${q(sub)};`).join('\n')}
INSERT INTO venue (id, kind, name, business_address, city, area) VALUES (${q(ids.bistro)}, 'business', 'Sample Bistro', '100 Example Way', 'Destin', 'okaloosa');
INSERT INTO venue (id, kind, name, area, url, host_office_id) VALUES (${q(ids.room)}, 'virtual', ${q(`Room ${C.venueName}`)}, 'virtual', ${q(`https://example.org/${C.venueUrl}`)}, ${q(ids.president)});
INSERT INTO venue (id, kind, name, area, host_office_id) VALUES (${q(ids.home)}, 'member_home', ${q(`The ${C.homeName} home`)}, 'okaloosa', ${q(ids.president)});
INSERT INTO event_series (id, slug, title, category, recurrence, starts_on, default_start, default_duration_minutes, area, host_office_id, description, default_venue_id, cadence_label)
  VALUES (${q(ids.series)}, ${q(C.seriesSlug)}, ${q(`Coffee with ${C.seriesTitle}`)}, 'other', 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR,SA,SU', current_date - 7, '10:00', 60, 'bay', ${q(ids.president)},
          ${q(`Ask for ${C.description} at the door.`)}, ${q(ids.room)}, 'Every day');
INSERT INTO event_occurrence (id, title, starts_at, visibility, venue_id, status, status_note, detail, url, owner_office_id) VALUES
  (${q(ids.games)}, ${q(`Games night with ${C.occurrenceTitle}`)}, date_trunc('day', now()) + interval '2 days 23 hours', 'public', ${q(ids.bistro)}, 'moved',
   ${q(`Meet at ${C.address} instead.`)}, ${q(`Bring ${C.detail} and a snack.`)}, ${q(`https://example.org/${C.eventUrl}`)}, ${q(ids.president)}),
  (${q(ids.potluck)}, 'Potluck', date_trunc('day', now()) + interval '3 days 23 hours', 'public', ${q(ids.home)}, 'scheduled', NULL, NULL, NULL, ${q(ids.president)}),
  (${q(ids.online)}, 'Online chat', date_trunc('day', now()) + interval '4 days 23 hours', 'public', ${q(ids.room)}, 'scheduled', NULL, NULL, NULL, ${q(ids.president)});
${mark('content_item', ids.accented, 'title', C.accentedName, 'member_address')}
${mark('content_item', ids.accented, 'body', C.phone, 'member_phone')}
${mark('content_item', ids.accented, 'body', C.pdfName, 'member_address')}
${mark('content_item', ids.accented, 'body', S.pdfName, 'member_name')}
-- The PDF's original, through the API's own writer (0015), which queues its copies.
SELECT pdf_original_put(${q(ids.pdf)}, decode(${q(PDF.toString('hex'))}, 'hex'), 'sub-officer', ARRAY['nwfl-members', 'nwfl-officers'], NULL);
SELECT pdf_original_put(${q(ids.issuePublicPdf)}, decode(${q(ISSUE_PUBLIC_PDF.toString('hex'))}, 'hex'), 'sub-officer', ARRAY['nwfl-members', 'nwfl-officers'], NULL);
SELECT pdf_original_put(${q(ids.issueMembersPdf)}, decode(${q(ISSUE_MEMBERS_PDF.toString('hex'))}, 'hex'), 'sub-officer', ARRAY['nwfl-members', 'nwfl-officers'], NULL);
${mark('content_item', ids.report, 'body', C.reportPhone, 'member_phone')}
${mark('content_item', ids.report, 'on_behalf_of', S.byline, 'member_name')}
${mark('content_item', ids.helpers, 'body', S.name, 'member_name')}
${mark('content_item', ids.whole, null, null, 'member_phone')}
${mark('content_item', ids.hidden, 'body', C.email, 'member_email')}
${mark('event_occurrence', ids.games, 'title', C.occurrenceTitle, 'member_address')}
${mark('event_occurrence', ids.games, 'status_note', C.address, 'member_address')}
${mark('event_occurrence', ids.games, 'detail', C.detail, 'member_phone')}
${mark('event_occurrence', ids.games, 'url', C.eventUrl, 'member_address')}
${mark('event_series', ids.series, 'title', C.seriesTitle, 'member_phone')}
${mark('event_series', ids.series, 'description', C.description, 'member_phone')}
${process.env['DRAFT_PICTURE'] === 'yes' ? draftPictureSet() : ''}
-- A tightening applies at once: the public no longer gets an item with a marked email at all.
SELECT 1 FROM redaction_propose('nwflorida', 'public', 'member_email', 'hide', 'sub-officer', ARRAY['nwfl-members', 'nwfl-officers'], '0af7651916cd43dd8448eb211c80319c');
COMMIT;
`;

/** How many times each canary is stored, anywhere in the seeded tables. */
async function stored() {
  const tables = ['content_item', 'content_version', 'venue', 'event_series', 'event_occurrence', 'redaction_mark'];
  /** @type {Record<string, number>} */
  const out = {};
  for (const [key, value] of Object.entries(C)) {
    const sql = tables.map((t) => `SELECT count(*) FROM ${t} x WHERE position(lower(${q(value)}) in lower(x::text)) > 0`).join(' UNION ALL ');
    const counts = (await psql(db, `SELECT sum(count) FROM (${sql}) s;`)).trim();
    out[key] = Number(counts);
  }
  // The PDF's text is compressed in the file: its canaries are counted in the stored original's bytes, as written.
  const original = (await psql(db, `SELECT encode(bytes, 'hex') FROM pdf_original WHERE file_id = ${q(ids.pdf)};`)).trim();
  if (Buffer.from(original, 'hex').equals(PDF)) for (const key of ['phone', 'pdfName']) out[key] = (out[key] ?? 0) + 1;
  return out;
}

/** @type {import('node:child_process').ChildProcess | undefined} */
let api;
/** @type {import('node:child_process').ChildProcess | undefined} */
let worker;
/** R5a: the render job's loop, its pool and its scratch folder. @type {{ stop(): Promise<void> } | undefined} */
let rendering;
/** @type {{ end(): Promise<void> } | undefined} */
let renderPool;
/** @type {string | undefined} */
let renderScratch;
let stopping = false;

/** SIGTERM to a child this script spawned (by its handle, never by name), then wait up to 5 s. @param {import('node:child_process').ChildProcess | undefined} child */
async function end(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
}

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  await rendering?.stop();
  await renderPool?.end().catch(() => {});
  if (renderScratch) rmSync(renderScratch, { recursive: true, force: true });
  await Promise.all([end(worker), end(api)]);
  await psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE);`).catch((error) => console.error(String(error)));
  process.exit(code);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());

async function waitReady() {
  for (let tries = 0; tries < 100; tries++) {
    if (api?.exitCode !== null) throw new Error(`the API exited (${api?.exitCode})`);
    const ok = await new Promise((resolve) => {
      http.get(`http://127.0.0.1:${healthPort}/readyz`, (res) => resolve(res.statusCode === 200)).on('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('the API never became ready');
}

try {
  await psql(
    'postgres',
    `DO $$ BEGIN CREATE ROLE ${MIGRATOR.user} LOGIN PASSWORD ${q(MIGRATOR.password)}; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
     DO $$ BEGIN CREATE ROLE ${APP.user} LOGIN PASSWORD ${q(APP.password)}; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
     DO $$ BEGIN CREATE ROLE ${WORKER.user} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 10 PASSWORD ${q(WORKER.password)};
       EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
     CREATE DATABASE ${db} OWNER ${MIGRATOR.user};`,
  );
  await docker(['sh', '/repo/scripts/migrate.sh', '/repo/migrations'], {
    env: { PGHOST: '127.0.0.1', PGUSER: MIGRATOR.user, PGPASSWORD: MIGRATOR.password, PGDATABASE: db },
  });
  // 0017 granted the worker when the role already existed; the explicit call is what fc runs after creating it.
  await docker(['psql', '-h', '127.0.0.1', '-U', MIGRATOR.user, '-d', db, '-v', 'ON_ERROR_STOP=1', '-q', '-At', '-c', 'SELECT nwfl_worker_grants()'], {
    env: { PGPASSWORD: MIGRATOR.password },
  });
  await psql(db, SEED);
  // LINKS L4: three approved links on the marked item's public PDF, as the loader (L2) writes them, before
  // the worker makes its copies: one plain, one whose target holds the withheld phone canary (which the
  // loader would refuse; the API holds it from the public all the same), and one turned off below.
  await psql(
    db,
    `INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub) VALUES
       (${q(LINK_IDS.plain)}, ${q(ids.pdf)}, 1, '{72, 500, 300, 514}', 'https://club.example/receipts', 'club.example', 'web', false, 'LINKS-E2E', sha256('e2e'::bytea), 'system:issue-loader'),
       (${q(LINK_IDS.held)}, ${q(ids.pdf)}, 1, '{72, 400, 300, 414}', ${q(`https://club.example/call/${C.phone}`)}, 'club.example', 'web', false, 'LINKS-E2E', sha256('e2e'::bytea), 'system:issue-loader'),
       (${q(LINK_IDS.off)}, ${q(ids.pdf)}, 2, '{72, 300, 300, 314}', 'https://parked.example/gone', 'parked.example', 'web', false, 'LINKS-E2E', sha256('e2e'::bytea), 'system:issue-loader');
     INSERT INTO pdf_link_status (link_id, status, reason, by_sub) SELECT id, 'active', 'attached', 'system:issue-loader' FROM pdf_link;`,
  );
  const counts = await stored();

  const dsn = new URL(url);
  dsn.username = APP.user;
  dsn.password = APP.password;
  dsn.pathname = `/${db}`;
  api = spawn(process.execPath, [API_MAIN], {
    env: {
      PATH: process.env['PATH'] ?? '',
      DATABASE_URL: dsn.toString(),
      HOST: '127.0.0.1',
      GRPC_PORT: String(apiPort),
      HEALTH_PORT: String(healthPort),
      LOG_LEVEL: 'warn',
      FINALS_KEEPER_MS: '1000',
      ...(oidc.issuer ? { SITE_OIDC_ISSUER: oidc.issuer } : {}),
      ...(oidc.jwks ? { SITE_OIDC_JWKS_URL: oidc.jwks } : {}),
      ...(oidc.ca ? { NODE_EXTRA_CA_CERTS: oidc.ca } : {}),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  api.once('exit', (code) => {
    if (!stopping) {
      console.error(`redaction stack: the API exited (${code})`);
      void stop(1);
    }
  });
  await waitReady();
  const workerDsn = new URL(dsn);
  workerDsn.username = WORKER.user;
  workerDsn.password = WORKER.password;
  worker = spawn(process.execPath, [API_WORKER], {
    env: { PATH: process.env['PATH'] ?? '', DATABASE_URL: workerDsn.toString(), LOG_LEVEL: 'warn' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  worker.once('exit', (code) => {
    if (!stopping) {
      console.error(`redaction stack: the PDF worker exited (${code})`);
      void stop(1);
    }
  });
  // NEWS-RENDER R5a: the render job, as the worker's role: the real Typst through R0's local path, or a stand-in.
  const { createWorkerPool } = await import(API_WORKER_POOL);
  const { startRenderJobs, localRender } = await import(API_RENDER_JOB);
  renderPool = createWorkerPool({ DATABASE_URL: workerDsn.toString() });
  const standIn = async () => ({ kind: 'pdf', pdf: syntheticPdf({ pages: [{ lines: ['A stand-in proof', 'Page one'], fill: [0.9, 0.95, 0.9] }, { lines: ['Page two'], fill: [0.95, 0.9, 0.9] }] }), warnings: [] });
  if (TYPST) renderScratch = mkdtempSync(path.join(tmpdir(), 'nwfl-proof-'));
  const render = TYPST && renderScratch ? localRender({ typst: TYPST, scratch: renderScratch }) : standIn;
  const { isolatedText } = await import(API_GATE);
  rendering = startRenderJobs({
    db: renderPool,
    render,
    gate: isolatedText(),
    intervalMs: 500,
    onError: (/** @type {unknown} */ error) => console.error(`redaction stack: a render run failed (${error instanceof Error ? error.name : 'unknown'})`),
  });
  // The worker makes the PDFs' copies; the crawl starts once none is queued and the public's of each public file is made.
  /** Waits until the worker has nothing queued and each public file has a ready copy. @param {string} what */
  const made = async (what) => {
    for (let tries = 0; ; tries++) {
      const ready = (/** @type {string} */ id) => `(SELECT count(*) FROM pdf_copy WHERE file_id = ${q(id)} AND status = 'ready')`;
      const state = (await psql(db, `SELECT (SELECT count(*) FROM pdf_regen) || ' ' || ${ready(ids.pdf)} || ' ' || ${ready(ids.issuePublicPdf)};`)).trim();
      const [queued, ...counts] = state.split(' ').map(Number);
      if (queued === 0 && counts.every((n) => n > 0)) return;
      if (tries >= 120) throw new Error(`the PDF's ${what} were never made (${state})`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };
  await made('copies');
  // LINKS L4: the third link turned off (LinkCheckService, L5, through 0024's pdf_link_disable) once the copies
  // holding it are made and recorded. That queues the PDF again; the worker makes the copies served now without it.
  await psql(db, `SELECT pdf_link_disable(${q(LINK_IDS.off)}, 'parked', 'svc-nwfl-linkcheck', NULL);`);
  await made('copies without the turned-off link');
  const held = (await psql(db, `SELECT count(*) FROM pdf_copy_link WHERE file_id = ${q(ids.pdf)} AND link_id = ${q(LINK_IDS.off)};`)).trim();
  if (held === '0') throw new Error('no copy of the PDF held the link turned off');
  // LINKS L4: a worker with the bug store.ts guards against: the held link in every ready copy of the PDF, the
  // public's too (no duplicate key). So the read's own check against the marks (targetHolds) is all that
  // stands between the public and the held link's target in this fixture.
  await psql(
    db,
    `INSERT INTO pdf_copy_link (file_id, input_hash, link_id)
       SELECT c.file_id, c.input_hash, ${q(LINK_IDS.held)} FROM pdf_copy c WHERE c.file_id = ${q(ids.pdf)} AND c.status = 'ready'
       ON CONFLICT DO NOTHING;`,
  );
  const missing = (
    await psql(
      db,
      `SELECT count(*) FROM pdf_copy c WHERE c.file_id = ${q(ids.pdf)} AND c.status = 'ready'
         AND NOT EXISTS (SELECT 1 FROM pdf_copy_link k WHERE k.file_id = c.file_id AND k.input_hash = c.input_hash AND k.link_id = ${q(LINK_IDS.held)});`,
    )
  ).trim();
  if (missing !== '0') throw new Error(`${missing} ready copies of the PDF do not hold the held link, so the read's own check would not be reached`);

  // The original too, so the test can show its PDF check finds the canaries in it.
  const fixture = JSON.stringify({
    // PR2a: the stack's own database, for a spec that reads its audit rows (docker exec psql, as above).
    database: db,
    canaries: C,
    shown: S,
    ids,
    plainSlug: PLAIN_SLUG,
    pdfPlain: PDF_PLAIN,
    pdfOriginal: PDF.toString('base64'),
    stored: counts,
    issue: { title: ISSUE.title, summary: ISSUE.summary, plain: ISSUE.plain, publicSha256: createHash('sha256').update(ISSUE_PUBLIC_PDF).digest('hex') },
    articlePlain: ARTICLE_PLAIN,
    minutesPlain: MINUTES_PLAIN,
    membersTeaser: MEMBERS_TEASER,
    links: LINK_IDS,
    renderer: TYPST ? 'typst' : 'stand-in',
  });
  http
    .createServer((req, res) => {
      if (req.url !== '/fixture') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(fixture);
    })
    .listen(stackPort, '127.0.0.1', () => console.log(JSON.stringify({ msg: 'redaction stack ready', db, apiPort, stackPort })));
} catch (error) {
  console.error(`redaction stack: ${error instanceof Error ? error.message : String(error)}`);
  await stop(1);
}
