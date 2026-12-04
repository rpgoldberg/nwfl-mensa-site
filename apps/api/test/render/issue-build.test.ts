// ============================================================================
// NEWS-RENDER R1 on a live Postgres with the real Typst: a synthetic edition
// built through the audience lens (render/issue-input.ts on PR2a's export
// view) and rendered, members and public. Acceptance items 6, 9, 14 and 20,
// and the plan review's B1, S1, S2, S9 and S10:
//
//   B1   a member_address mark in a piece (its text and a picture's alt) and
//        in an event is absent from the MEMBERS copy too, and the PDF gate's
//        text check (pdf/gate.ts checkCopy) runs on both copies;
//   S1   the public issue.json, as built and as the template reads it, holds
//        no members canary;
//   S2   that check reads the decompressed whole file: shown to find a
//        canary placed only in the Info, the XMP, an outline title, a /Alt,
//        an /ActualText or an annotation's /Contents;
//   S9   no EXIF, GPS or XMP from an upload in any picture stream; the
//        public image cell (show, blur, hide) changes the public render;
//   S10  no calendar glyph outside its cell, at the 9 pt floor.
//
// Every name, place and value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { Code } from '@connectrpc/connect';
import jpeg from 'jpeg-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/auth/caller.js';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { MarkField, MarkSubjectKind, RedactionAction, RedactionAudience, RedactionCategory, RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { MEMBERS_EVENT_TITLE } from '../../src/newsletter/content-json.js';
import { checkCopy } from '../../src/pdf/gate.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { loadCoverage } from '../../src/render/fonts.js';
import { type BuiltIssue, buildIssueRender } from '../../src/render/issue-input.js';
import { prepareIssue } from '../../src/render/prepare.js';
import { type Api, OFFICER, insertId, startApi } from '../helpers/api.js';
import { publishItem } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { HAVE_TYPST, type Glyphs, inspect, realRender, scratchDir, squeeze } from './inspect.js';

// The canaries: what each copy must not hold (and, for the members passages, what the members copy must).
const C = {
  address: 'Bramblewood Court 4471',
  eventAddress: 'Tidewater Row 88',
  inline: 'MembersInlineQuill',
  block: 'MembersBlockHeron',
  piece: 'MembersPieceLantern',
  eventTitle: 'MembersSupperOtter',
  exif: 'GpsExifCanary7731',
  xmp: 'XmpCreatorCanary5521',
  // FIX-R1-1 S-1: marks on a piece title, on a members piece's summary (an address and a phone) and on an event title.
  titleAddress: 'Wren Hollow 4402',
  summaryAddress: 'Cypress Knoll 3356',
  summaryPhone: '850-555-0142',
  eventTitleAddress: 'Mulberry Yard 6021',
} as const;
const MEMBERS_ONLY = [C.inline, C.block, C.piece, C.eventTitle];
const WITHHELD_FROM_MEMBERS = [C.address, C.eventAddress, C.titleAddress, C.summaryAddress, C.eventTitleAddress];
/** member_phone: redacted for the public, shown to members (0012); the members copy does not print a summary. */
const WITHHELD_FROM_PUBLIC = [...WITHHELD_FROM_MEMBERS, C.summaryPhone];
const FROM_UPLOADS = [C.exif, C.xmp];
/** D1's floor: no text under 9 pt (item 9). Fixed here, not read from the theme, so lowering the theme's floor fails. */
const FLOOR = 9;
const LONG_VENUE = 'Supercalifragilisticexpialidociousannex';
const BODY_TEXT = 'The made-up article body is set at the body size';
/** FIX-R1-1 B-1: pictures of pieces the report does not own, each stored public, by its size. */
const FOREIGN_SIZES: Record<string, [number, number]> = { membersItem: [40, 30], withdrawn: [44, 33], draft: [48, 36], markHidden: [52, 39], otherEdition: [56, 42] };
/** FIX-R1-1 N-1: enough events on one day that February's grid runs onto a continuation page. */
/** The in-edition owners' pictures (B-1 pairing case). */
const OWNER_SIZES = { members: [60, 45], public: [68, 51] } as const satisfies Record<string, [number, number]>;
const VALENTINES = Array.from({ length: 30 }, (_, n) => `Valentine Event ${String(n + 1).padStart(2, '0')}`);
const FIVE = ['Lunch Bunch', 'Board Games', `Members Supper ${C.eventTitle}`, 'Trivia Hour', 'Book Talk'];

const caller = (groups: string[], audience: 'members' | 'public' = 'members'): Caller => ({ kind: 'user', subject: 'sub-x', groups, scopes: [], audience });
const EDITOR = caller(['nwfl-members', 'nwfl-officers', 'nwfl-office-editor']);
const ADMIN = caller(['nwfl-members', 'nwfl-officers', 'nwfl-admin']);
const LONE_ADMIN = caller(['nwfl-admin'], 'public');

// ---------- made-up pictures, each carrying EXIF (GPS) and XMP ----------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Buffer): number => {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function taggedPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = (y: number) => Buffer.from([0, ...Array.from({ length: width }, (_, x) => [(x * 4) & 0xff, (y * 5) & 0xff, 120]).flat()]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('eXIf', Buffer.from(`MM\0*GPSLatitude ${C.exif}`, 'latin1')),
    chunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0<x:xmpmeta><dc:creator>${C.xmp}</dc:creator></x:xmpmeta>`, 'latin1')),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, (_, y) => row(y))))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function taggedJpeg(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 4, 0);
  for (let p = 0; p < width * height; p++) data.set([40 + (p % 9) * 20, 90, 200 - (p % 7) * 25, 255], p * 4);
  const plain = Buffer.from(jpeg.encode({ data, width, height }, 90).data);
  const segment = (payload: string): Buffer => {
    const body = Buffer.from(payload, 'latin1');
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(body.length + 2, 2);
    return Buffer.concat([head, body]);
  };
  return Buffer.concat([plain.subarray(0, 2), segment(`Exif\0\0MM\0*GPSLatitude ${C.exif}`), segment(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>${C.xmp}</x:xmpmeta>`), plain.subarray(2)]);
}

/** Each picture XObject in a PDF: its size and its stream decoded. */
async function pictures(pdf: Uint8Array): Promise<Array<{ width: number; height: number; bytes: Buffer }>> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  return doc.context
    .enumerateIndirectObjects()
    .map(([, object]) => object)
    .filter((object): object is PDFRawStream => object instanceof PDFRawStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
    .map((object) => ({
      width: Number(String(object.dict.get(PDFName.of('Width')))),
      height: Number(String(object.dict.get(PDFName.of('Height')))),
      bytes: Buffer.concat([Buffer.from(object.dict.toString(), 'latin1'), Buffer.from(decodePDFRawStream(object).decode())]),
    }));
}

describe.skipIf(!live || !HAVE_TYPST)('NEWS-RENDER R1: a synthetic edition built through the lens and rendered (12-07 proof)', () => {
  let api: Api;
  let edition: EditionRow;
  const files = new Map<string, Buffer>();
  const foreign: Record<string, string> = {};
  const owners = { members: '', public: '' };
  const scratch = scratchDir();
  const built: Record<string, BuiltIssue> = {};
  const pdfs: Record<string, Buffer> = {};

  const deps = () => ({
    db: api.pool,
    calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })),
    readImage: (fileId: string) => Promise.resolve(files.get(fileId)),
    now: () => new Date('2099-01-15T12:00:00Z'),
  });
  const render = async (issue: BuiltIssue): Promise<Buffer> => {
    const outcome = await realRender(issue.input, issue.images, scratch.dir, {}, issue.creationSeconds);
    if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
    return outcome.pdf;
  };
  const build = (who: Caller, audience: 'members' | 'public') => buildIssueRender(deps(), who, edition, audience);
  /** What the template reads as /issue.json (render.ts writes prepareIssue's data). */
  const issueJson = (issue: BuiltIssue): string => JSON.stringify(prepareIssue(issue.input, { coverage: loadCoverage(), images: issue.images }).data);

  beforeAll(async () => {
    api = await startApi('nwfl_render_r1');
    const { pool } = api;
    const policy = api.client(RedactionPolicyService);
    const office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const host = await insertId(
      pool,
      `INSERT INTO office (slug, title, kind, role_alias, role_alias_verified_on) VALUES ('hospitality', 'Hospitality', 'appointed', 'hospitality@nwflorida.us', '2026-10-01') RETURNING id`,
    );
    const president = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('president', 'President', 'elected') RETURNING id`);
    await pool.query(`INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, 'Quill Ambersmith', '2098-01-01', 'active')`, [president]);
    const editionId = await insertId(
      pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status, volume, issue_number)
       VALUES ('2099-02', 'February-March 2099', 'regular', '2099-02-01', '2099-03-31', 'collecting', 99, 1) RETURNING id`,
    );

    const txt = (value: string) => ({ type: 'text', text: value, bold: false, italic: false });
    const para = (...children: unknown[]) => ({ type: 'paragraph', children });
    const png = taggedPng(64, 48);
    const jpg = taggedJpeg(32, 24);
    const membersPng = taggedPng(16, 12);
    // The report's own pictures: files of its own version, so its body names their ids (B-1: a piece draws only those).
    const [pngId, jpgId, membersFile] = [randomUUID(), randomUUID(), randomUUID()];
    files.set(pngId, png);
    files.set(jpgId, jpg);
    files.set(membersFile, membersPng);
    // The photo's alt names the marked address too (B1; S2's /Alt). The title carries a marked address (S-1).
    const report = await publishItem(pool, {
      slug: 'r1-report',
      kind: 'president_report',
      officeId: office,
      title: `President’s Report from ${C.titleAddress}`,
      editionId,
      body: {
        blocks: [
          para(txt(`Our host this month lives at ${C.address}, near the harbor.`)),
          para(txt('Members hear first: '), { type: 'members', children: [txt(C.inline)] }, txt(' and then everyone.')),
          { type: 'members', children: [para(txt(`${C.block} is a members-only block.`))] },
          { type: 'image', fileId: pngId, alt: `The picnic table at ${C.address}` },
          { type: 'image', fileId: jpgId, alt: 'A made-up harbor at dawn' },
          // A picture stored for members only, named in a passage the public reads: drawn in the members copy only.
          { type: 'image', fileId: membersFile, alt: 'A made-up members-only snapshot' },
        ],
      },
      files: [
        { id: pngId, objectKey: 'r1-photo.png', audience: 'public', mimeType: 'image/png', bytes: png },
        { id: jpgId, objectKey: 'r1-harbor.jpg', audience: 'public', mimeType: 'image/jpeg', bytes: jpg },
        { id: membersFile, objectKey: 'r1-members.png', audience: 'members', mimeType: 'image/png', bytes: membersPng },
      ],
    });

    // B-1: pictures stored public that belong to pieces the report is not, each named by a public piece in the edition.
    const other = await insertId(
      pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status, volume, issue_number)
       VALUES ('2099-04', 'April-May 2099', 'regular', '2099-04-01', '2099-05-31', 'collecting', 99, 2) RETURNING id`,
    );
    const pic = (k: string): Buffer => taggedPng(...(FOREIGN_SIZES[k] as [number, number]));
    for (const k of Object.keys(FOREIGN_SIZES)) foreign[k] = randomUUID();
    const own = (k: string) => ({ id: foreign[k] as string, objectKey: `x-${k}.png`, audience: 'public' as const, mimeType: 'image/png', bytes: pic(k) });
    // (a) a members-visibility piece of another edition: a top-level picture stays a public file at approval.
    await publishItem(pool, { slug: 'x-members', officeId: office, title: 'Members Gallery', visibility: 'members', editionId: other, body: { blocks: [{ type: 'image', fileId: foreign['membersItem'], alt: 'A gallery picture' }] }, files: [own('membersItem')] });
    // (b) a withdrawn piece.
    const withdrawn = await publishItem(pool, { slug: 'x-withdrawn', officeId: office, title: 'Taken Down', body: { blocks: [para(txt('Taken down.'))] }, files: [own('withdrawn')] });
    await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [withdrawn.itemId]);
    // (c) a draft never approved.
    const draft = await insertId(pool, `INSERT INTO content_item (slug, kind, office_id) VALUES ('x-draft', 'article', $1) RETURNING id`, [office]);
    const draftVersion = await insertId(pool, `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id) VALUES ($1, 1, 'Draft', 'public', '{"blocks":[]}', 'sub-author', $2) RETURNING id`, [draft, office]);
    const draftPic = pic('draft');
    await pool.query(`INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, 'x-draft.png', 'x-draft.png', 'image/png', $3, $4, 'public')`, [
      foreign['draft'],
      draftVersion,
      draftPic.length,
      createHash('sha256').update(draftPic).digest(),
    ]);
    // (d) a piece the public may not read: a whole-item member_phone mark.
    const hidden = await publishItem(pool, { slug: 'x-hidden', officeId: office, title: 'Hidden By Mark', body: { blocks: [para(txt('Hidden.'))] }, files: [own('markHidden')] });
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: hidden.itemId, category: RedactionCategory.MEMBER_PHONE }, OFFICER);
    // (e) a public piece of another edition.
    await publishItem(pool, { slug: 'x-other', officeId: office, title: 'Other Edition', editionId: other, body: { blocks: [para(txt('April.'))] }, files: [own('otherEdition')] });
    for (const k of Object.keys(FOREIGN_SIZES)) files.set(foreign[k] as string, pic(k));
    // B-1 inside the edition (the recheck's pairing case): a members announcement, printed before the articles and
    // withheld from the public copy, and a public article, each owning a top-level picture stored public. A pairing
    // that drifts from the printed pieces (d04: pieces without pictures dropped before the zip) gives the borrower
    // the withheld owner's version, so its picture would print in the public copy.
    const [membersOwnerPng, publicOwnerPng] = [taggedPng(...OWNER_SIZES.members), taggedPng(...OWNER_SIZES.public)];
    owners.members = randomUUID();
    owners.public = randomUUID();
    files.set(owners.members, membersOwnerPng);
    files.set(owners.public, publicOwnerPng);
    await publishItem(pool, {
      slug: 'r1-members-owner',
      kind: 'announcement',
      officeId: office,
      title: 'Members Owner',
      visibility: 'members',
      editionId,
      summary: 'An owner summary',
      body: { blocks: [{ type: 'image', fileId: owners.members, alt: 'The members owner’s picture' }] },
      files: [{ id: owners.members, objectKey: 'r1-members-owner.png', audience: 'public', mimeType: 'image/png', bytes: membersOwnerPng }],
    });
    await publishItem(pool, {
      slug: 'r1-public-owner',
      officeId: office,
      title: 'Owner Piece',
      editionId,
      body: { blocks: [{ type: 'image', fileId: owners.public, alt: 'The public owner’s picture' }] },
      files: [{ id: owners.public, objectKey: 'r1-public-owner.png', audience: 'public', mimeType: 'image/png', bytes: publicOwnerPng }],
    });
    await publishItem(pool, {
      slug: 'r1-borrower',
      officeId: office,
      title: 'A Borrowing Piece',
      editionId,
      body: {
        blocks: [
          para(txt('A public piece naming other pieces’ pictures.')),
          ...Object.entries(foreign).map(([k, id]) => ({ type: 'image', fileId: id, alt: `Borrowed ${k}` })),
          { type: 'image', fileId: owners.members, alt: 'Borrowed from the members owner' },
          { type: 'image', fileId: owners.public, alt: 'Borrowed from the public owner' },
        ],
      },
    });
    const membersPiece = await publishItem(pool, {
      slug: 'r1-members',
      officeId: office,
      title: 'For Members',
      editionId,
      visibility: 'members',
      summary: `A summary everyone may read: call ${C.summaryPhone} or drop by ${C.summaryAddress}`,
      body: { blocks: [para(txt(`${C.piece} is the members piece body.`))] },
    });
    const item = (s: string) => [para(txt(s))];
    await publishItem(pool, {
      slug: 'r1-minutes',
      kind: 'minutes',
      officeId: office,
      title: 'ExComm Minutes',
      editionId,
      body: {
        blocks: [
          {
            type: 'list',
            ordered: true,
            items: [item('Call to order'), [...item('Reports'), { type: 'list', ordered: true, items: [[...item('Treasurer'), { type: 'list', ordered: true, items: [[...item('Balance read'), { type: 'list', ordered: true, items: [item('Deep item')] }]] }]] }], item('Adjourned')],
          },
        ],
      },
    });
    await publishItem(pool, { slug: 'r1-article', officeId: office, title: 'An Article', editionId, body: { blocks: [para(txt(`${BODY_TEXT}, eleven points or more.`))] } });

    // Venues and events: five on one day (item 14), a members event at a member's home, a venue name of one long word (S10).
    const business = await insertId(pool, `INSERT INTO venue (kind, name, area, business_address, city, url) VALUES ('business', 'The Copper Kettle', 'okaloosa', '100 Example Street', 'Fort Walton Beach', 'https://example.com/kettle') RETURNING id`);
    const long = await insertId(pool, `INSERT INTO venue (kind, name, area, city) VALUES ('business', $1, 'okaloosa', 'Destin') RETURNING id`, [LONG_VENUE]);
    const home = await insertId(pool, `INSERT INTO venue (kind, name, area, host_office_id) VALUES ('member_home', 'Stored home name', 'walton', $1) RETURNING id`, [host]);
    const event = (title: string, at: string, venue: string, extra: { visibility?: string; note?: string } = {}) =>
      insertId(pool, `INSERT INTO event_occurrence (title, starts_at, visibility, venue_id, status_note, owner_office_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [
        title,
        at,
        extra.visibility ?? 'public',
        venue,
        extra.note ?? '',
        host,
      ]);
    await event(FIVE[0] as string, '2099-02-10T18:00:00Z', business);
    await event(FIVE[1] as string, '2099-02-10T19:00:00Z', long);
    await event(FIVE[2] as string, '2099-02-10T20:00:00Z', home, { visibility: 'members' });
    const trivia = await event(FIVE[3] as string, '2099-02-10T21:00:00Z', business, { note: `Meet at ${C.eventAddress}` });
    await event(FIVE[4] as string, '2099-02-10T22:00:00Z', business);
    await event('Lunchers', '2099-03-15T17:30:00Z', business);
    const picnic = await event(`Picnic at ${C.eventTitleAddress}`, '2099-02-05T18:00:00Z', business);
    for (const [n, title] of VALENTINES.entries()) await event(title, `2099-02-14T${String(12 + Math.floor(n / 4)).padStart(2, '0')}:${String((n % 4) * 15).padStart(2, '0')}:00Z`, business);
    // S-3: a multi-day event inside the grid, one already running when the grid begins, and one over before it.
    const span = (title: string, from: string, to: string) =>
      pool.query(`INSERT INTO event_occurrence (title, starts_at, ends_at, visibility, venue_id, owner_office_id) VALUES ($1, $2, $3, 'public', $4, $5)`, [title, from, to, business, host]);
    await span('Regional Gathering', '2099-02-20T15:00:00Z', '2099-02-22T20:00:00Z');
    await span('Straddling Retreat', '2099-01-31T15:00:00Z', '2099-02-02T20:00:00Z');
    await span('January Retreat', '2099-01-20T15:00:00Z', '2099-01-25T20:00:00Z');

    // The marks: an address in the piece (its text and the photo's alt) and in an event's note. 0012: member_address
    // is redacted for members AND the public.
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: report.itemId, field: MarkField.BODY, quote: C.address, category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.EVENT_OCCURRENCE, subjectId: trivia, field: MarkField.STATUS_NOTE, quote: C.eventAddress, category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);
    // S-1: a piece title, a members piece's summary (an address; a phone, redacted for the public only) and an event title.
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: report.itemId, field: MarkField.TITLE, quote: C.titleAddress, category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: membersPiece.itemId, field: MarkField.SUMMARY, quote: C.summaryAddress, category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: membersPiece.itemId, field: MarkField.SUMMARY, quote: C.summaryPhone, category: RedactionCategory.MEMBER_PHONE }, OFFICER);
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.EVENT_OCCURRENCE, subjectId: picnic, field: MarkField.TITLE, quote: C.eventTitleAddress, category: RedactionCategory.MEMBER_ADDRESS }, OFFICER);

    edition = (await pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [editionId])).rows[0] as EditionRow;
    for (const audience of ['members', 'public'] as const) {
      built[audience] = await build(EDITOR, audience);
      pdfs[audience] = await render(built[audience]);
    }
    // NWFL_RENDER_PROOF_DIR (local runs only): the two copies and their inputs, for the 12-07 proof's record.
    const proof = process.env['NWFL_RENDER_PROOF_DIR'];
    if (proof !== undefined) {
      mkdirSync(proof, { recursive: true });
      for (const audience of ['members', 'public'] as const) {
        writeFileSync(path.join(proof, `${audience}.pdf`), pdfs[audience] as Buffer);
        writeFileSync(path.join(proof, `${audience}-issue.json`), issueJson(built[audience] as BuiltIssue));
      }
    }
  }, 180_000);

  afterAll(async () => {
    scratch.remove();
    await api?.close();
  });

  it('renders both copies: PDFs, with the pieces, officers, minutes outline, summary and calendars', async () => {
    const lines: string[] = [];
    for (const audience of ['members', 'public'] as const) {
      const pdf = pdfs[audience] as Buffer;
      const seen = await inspect(pdf);
      const flat = squeeze(seen.text);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      for (const part of ['President’sReport', 'ExecutiveCommittee', 'President:QuillAmbersmith', 'Hospitality:Vacant', 'ExCommMinutes', 'EventSummaryList', 'EventScheduleforFebruary2099', 'EventScheduleforMarch2099', squeeze(BODY_TEXT)]) {
        expect(flat, `${audience}: ${part}`).toContain(part);
      }
      lines.push(`${audience}: ${seen.pages} pages, ${pdf.length} bytes, sha256 ${createHash('sha256').update(pdf).digest('hex')}, ${built[audience]?.images.length} pictures`);
    }
    console.log(`R1 next proof (12-07):\n${lines.join('\n')}`);
  });

  it('numbers the minutes as an outline (I., A., 1., a.), and other lists 1., a.', async () => {
    const seen = await inspect(pdfs['members'] as Buffer);
    const flat = squeeze(seen.items.map((i) => i.str).join(' '));
    expect(flat).toMatch(/I\.Calltoorder.*II\.Reports.*A\.Treasurer.*1\.Balanceread.*a\.Deepitem.*III\.Adjourned/);
  });

  describe('item 6, B1 and S1: what each copy holds', () => {
    it('S1: the public issue.json, as built and as the template reads it, holds no members canary, no marked address, nothing from an upload', () => {
      for (const json of [JSON.stringify(built['public']?.input), issueJson(built['public'] as BuiltIssue)]) {
        for (const canary of [...MEMBERS_ONLY, ...WITHHELD_FROM_PUBLIC, ...FROM_UPLOADS, 'Stored home name']) expect(json, canary).not.toContain(canary);
        expect(json).toContain('A summary everyone may read');
      }
    });

    it('B1: the members issue.json holds every members passage, and neither marked address', () => {
      for (const json of [JSON.stringify(built['members']?.input), issueJson(built['members'] as BuiltIssue)]) {
        for (const canary of MEMBERS_ONLY) expect(json, canary).toContain(canary);
        for (const canary of [...WITHHELD_FROM_MEMBERS, ...FROM_UPLOADS, 'Stored home name']) expect(json, canary).not.toContain(canary);
      }
    });

    it('item 6: the public PDF passes the gate for every canary; the members PDF for the marked addresses (B1: the gate on both copies)', async () => {
      expect(await checkCopy(pdfs['public'] as Buffer, [...MEMBERS_ONLY, ...WITHHELD_FROM_PUBLIC, ...FROM_UPLOADS])).toBeNull();
      expect(await checkCopy(pdfs['members'] as Buffer, [...WITHHELD_FROM_MEMBERS, ...FROM_UPLOADS])).toBeNull();
      // The gate sees what is there: each members passage IS in the members copy.
      for (const canary of MEMBERS_ONLY) expect(await checkCopy(pdfs['members'] as Buffer, [canary]), canary).not.toBeNull();
      const members = squeeze((await inspect(pdfs['members'] as Buffer)).text);
      for (const canary of MEMBERS_ONLY) expect(members).toContain(squeeze(canary));
      const shown = squeeze((await inspect(pdfs['public'] as Buffer)).text);
      expect(shown).toContain(squeeze('Members-only passage, in the members’ copy.'));
      expect(shown).toContain('Asummaryeveryonemayread');
    });
  });

  describe('S2: the canary scan reads the decompressed whole file', () => {
    const PLACED = 'PlacedCanaryWren';
    const placedIn = async (place: (doc: PDFDocument) => void): Promise<Uint8Array> => {
      const doc = await PDFDocument.load(pdfs['public'] as Buffer, { updateMetadata: false });
      place(doc);
      return doc.save({ useObjectStreams: true });
    };
    const firstWith = (doc: PDFDocument, key: string, value: string): PDFDict =>
      doc.context
        .enumerateIndirectObjects()
        .map(([, o]) => o)
        .find((o): o is PDFDict => o instanceof PDFDict && o.get(PDFName.of(key)) === PDFName.of(value)) as PDFDict;

    it.each([
      ['the Info dictionary', (doc: PDFDocument) => doc.setSubject(PLACED)],
      ['the XMP metadata, Flate-compressed', (doc: PDFDocument) => doc.catalog.set(PDFName.of('Metadata'), doc.context.register(doc.context.flateStream(`<x:xmpmeta><dc:title>${PLACED}</dc:title></x:xmpmeta>`, { Type: 'Metadata', Subtype: 'XML' })))],
      ['an outline title', (doc: PDFDocument) => {
        const outlines = doc.context.obj({ Type: 'Outlines' });
        const entry = doc.context.register(doc.context.obj({ Title: PDFString.of(PLACED), Parent: doc.context.register(outlines) }));
        outlines.set(PDFName.of('First'), entry);
        outlines.set(PDFName.of('Last'), entry);
        doc.catalog.set(PDFName.of('Outlines'), doc.context.register(outlines));
      }],
      ['a figure’s /Alt', (doc: PDFDocument) => firstWith(doc, 'S', 'Figure').set(PDFName.of('Alt'), PDFString.of(PLACED))],
      ['an /ActualText', (doc: PDFDocument) => firstWith(doc, 'S', 'P').set(PDFName.of('ActualText'), PDFString.of(PLACED))],
      ['an annotation’s /Contents', (doc: PDFDocument) => {
        const page = doc.getPage(0).node;
        const annots = page.lookup(PDFName.of('Annots'));
        const note = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 10, 10], Contents: PDFString.of(PLACED) }));
        if (annots instanceof PDFArray) annots.push(note);
        else page.set(PDFName.of('Annots'), doc.context.obj([note]));
      }],
    ])('finds a canary placed only in %s', async (_where, place) => {
      expect(await checkCopy(pdfs['public'] as Buffer, [PLACED])).toBeNull();
      expect(await checkCopy(await placedIn(place), [PLACED])).not.toBeNull();
    });
  });

  describe('B-1: a piece draws only its own version’s pictures', () => {
    for (const audience of ['members', 'public'] as const) {
      it(`${audience}: none of the five borrowed pictures is given, listed in issue.json or drawn`, async () => {
        const ids = Object.values(foreign);
        expect(ids).toHaveLength(5);
        const given = built[audience]?.images.map((i) => i.id) ?? [];
        for (const id of ids) expect(given, id).not.toContain(id);
        const listed = (JSON.parse(issueJson(built[audience] as BuiltIssue)) as { images: string[] }).images;
        for (const id of ids) expect(listed, id).not.toContain(id);
        expect(issueJson(built[audience] as BuiltIssue)).not.toMatch(new RegExp(ids.join('|')));
        const sizes = new Set(Object.values(FOREIGN_SIZES).map(([w, h]) => `${w}x${h}`));
        expect((await pictures(pdfs[audience] as Buffer)).filter((p) => sizes.has(`${p.width}x${p.height}`))).toEqual([]);
      });
    }
  });

  describe('B-1: the owners in this edition, one withheld from the public copy', () => {
    it('public: the withheld members owner’s picture is neither given, listed nor drawn; the public owner’s is, once', async () => {
      const given = built['public']?.images.map((i) => i.id) ?? [];
      expect(given).not.toContain(owners.members);
      expect(given).toContain(owners.public);
      const listed = (JSON.parse(issueJson(built['public'] as BuiltIssue)) as { images: string[] }).images;
      expect(listed).not.toContain(owners.members);
      const drawn = (await pictures(pdfs['public'] as Buffer)).map((p) => `${p.width}x${p.height}`);
      expect(drawn).not.toContain(OWNER_SIZES.members.join('x'));
      expect(drawn.filter((d) => d === OWNER_SIZES.public.join('x'))).toHaveLength(1);
    });

    it('members: both owners’ pictures are given and drawn, each by its own piece', async () => {
      const given = built['members']?.images.map((i) => i.id) ?? [];
      expect(given).toEqual(expect.arrayContaining([owners.members, owners.public]));
      const drawn = (await pictures(pdfs['members'] as Buffer)).map((p) => `${p.width}x${p.height}`);
      for (const size of [OWNER_SIZES.members, OWNER_SIZES.public]) expect(drawn).toContain(size.join('x'));
    });
  });

  describe('S9: pictures', () => {
    it('no EXIF, GPS or XMP from the upload in any picture stream, in either copy; each picture drawn at its size', async () => {
      const expected = { members: [[16, 12], [32, 24], [60, 45], [64, 48], [68, 51]], public: [[32, 24], [64, 48], [68, 51]] };
      for (const audience of ['members', 'public'] as const) {
        const drawn = await pictures(pdfs[audience] as Buffer);
        expect(drawn.map((p) => [p.width, p.height]).sort()).toEqual(expected[audience]);
        for (const picture of drawn) for (const sign of ['Exif', 'GPS', 'xmpmeta', 'adobe', ...FROM_UPLOADS]) expect(picture.bytes.includes(sign), `${audience} ${sign}`).toBe(false);
        expect(Buffer.from(pdfs[audience] as Buffer).includes(C.exif)).toBe(false);
      }
    });

    it('a picture stored for members is not drawn in the public copy, which names it in an image-refused warning', async () => {
      const outcome = await realRender(built['public']?.input, built['public']?.images ?? [], scratch.dir, {}, built['public']?.creationSeconds);
      // Refused: the members file, the five borrowed from outside the edition, the withheld owner's (B-1), and (R5a,
      // A14 PIC-PER-PIECE) the borrower's node naming the public owner's picture: that picture is given for its owner,
      // and drawn only where its owner names it, never re-used by another piece of the copy.
      expect(outcome.warnings).toContainEqual({ code: 'image-refused', count: 8 });
      expect(built['public']?.images).toHaveLength(3);
      expect(built['members']?.images).toHaveLength(5);
      const members = await realRender(built['members']?.input, built['members']?.images ?? [], scratch.dir, {}, built['members']?.creationSeconds);
      // The members copy gives both owners' pictures, so it refuses the five from outside the edition and the
      // borrower's two nodes naming the owners' pictures (A14).
      expect(members.warnings).toContainEqual({ code: 'image-refused', count: 7 });
    });

    it('the public image cell changes the public render: show draws them whole, blur at most 24 pixels a side, hide not at all', async () => {
      const policy = api.client(RedactionPolicyService);
      const sizes = async (): Promise<number[][]> => {
        const issue = await build(EDITOR, 'public');
        return (await pictures(await render(issue))).map((p) => [p.width, p.height]).sort();
      };
      expect(await sizes()).toEqual([[32, 24], [64, 48], [68, 51]]);
      await policy.proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.IMAGE, action: RedactionAction.BLUR }, OFFICER);
      expect(await sizes()).toEqual([[24, 18], [24, 18], [24, 18]]);
      await policy.proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.IMAGE, action: RedactionAction.HIDE }, OFFICER);
      const hidden = await build(EDITOR, 'public');
      expect(hidden.images).toEqual([]);
      const pdf = await render(hidden);
      expect(await pictures(pdf)).toEqual([]);
      expect((await inspect(pdf)).images).toBe(0);
      // The members copy is untouched (0012: members show).
      expect((await pictures(await render(await build(EDITOR, 'members')))).length).toBe(5);
    });
  });

  describe('item 14 and S10: the calendar', () => {
    const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

    it('item 14: all five events of one day are in the grid and the summary; the public sees the members one as its date and area only', async () => {
      const members = squeeze((await inspect(pdfs['members'] as Buffer)).text);
      for (const title of FIVE) expect(occurrences(members, squeeze(title)), title).toBe(2);
      const shown = squeeze((await inspect(pdfs['public'] as Buffer)).text);
      for (const title of FIVE.filter((t) => !t.includes(C.eventTitle))) expect(occurrences(shown, squeeze(title)), title).toBe(2);
      expect(occurrences(shown, squeeze(MEMBERS_EVENT_TITLE))).toBe(2);
      const event = built['public']?.input.events.find((e) => e.title === MEMBERS_EVENT_TITLE);
      expect(event).toEqual({ date: '2099-02-10', time: '', title: MEMBERS_EVENT_TITLE, venue: '', location: 'Walton', phone: '', url: '' });
      expect(shown).not.toContain("Amember'shome");
    });

    it('item 14: thirty events on one day, every one in the grid and the summary, in both copies', async () => {
      for (const audience of ['members', 'public'] as const) {
        const flat = squeeze((await inspect(pdfs[audience] as Buffer)).text);
        expect(VALENTINES.map((t) => occurrences(flat, squeeze(t)))).toEqual(VALENTINES.map(() => 2));
      }
    });

    it('S-3: a multi-day event prints its end; one already running when the grid begins is on the first day, with its dates; one over before it is absent', async () => {
      for (const audience of ['members', 'public'] as const) {
        const events = built[audience]?.input.events ?? [];
        const named = (t: string) => events.filter((e) => e.title.startsWith(t)).map((e) => [e.date, e.time, e.title]);
        expect(named('Regional Gathering')).toEqual([['2099-02-20', '9:00 AM', 'Regional Gathering (through Sun Feb 22)']]);
        expect(named('Straddling Retreat')).toEqual([['2099-02-01', '', 'Straddling Retreat (Sat Jan 31 through Mon Feb 2)']]);
        expect(named('January Retreat')).toEqual([]);
        const flat = squeeze((await inspect(pdfs[audience] as Buffer)).text);
        expect(occurrences(flat, squeeze('Regional Gathering (through Sun Feb 22)'))).toBe(2);
        expect(occurrences(flat, squeeze('Straddling Retreat (Sat Jan 31 through Mon Feb 2)'))).toBe(2);
      }
    });

    it('S10: every glyph in the calendar grids lies inside its cell, at the 9 pt floor or more, continuation pages included', async () => {
      for (const audience of ['members', 'public'] as const) {
        const seen = await inspect(pdfs[audience] as Buffer);
        const gridPages = [...new Set(seen.items.filter((i) => i.str === 'Sun').map((i) => i.page))];
        expect(gridPages).toHaveLength(2);
        // The columns, from the first grid page's header row. A continuation page repeats that row as an Artifact,
        // which inspect() does not read, so every page from the first grid to the end is checked against these
        // columns (N-1); the calendars are the issue's last pages here.
        const first = seen.items.filter((i) => i.page === gridPages[0] && i.str.trim() !== '');
        const heads = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => first.find((i) => i.str === d) as Glyphs);
        expect(heads.every((h) => h !== undefined)).toBe(true);
        const centre = (g: Glyphs): number => g.x + g.width / 2;
        const width = (centre(heads[6] as Glyphs) - centre(heads[0] as Glyphs)) / 6;
        const left = centre(heads[0] as Glyphs) - width / 2;
        const continuation: number[] = [];
        for (let page = gridPages[0] as number; page <= seen.pages; page++) {
          const on = seen.items.filter((i) => i.page === page && i.str.trim() !== '');
          const sun = on.find((i) => i.str === 'Sun');
          if (sun === undefined) continuation.push(page);
          // On a page that starts a grid, its box title and header row stand above the cells.
          const cells = sun === undefined ? on : on.filter((i) => i.y < sun.y - 1);
          expect(cells.length, `${audience} page ${page}`).toBeGreaterThan(5);
          for (const glyph of cells) {
            const column = Math.floor((glyph.x - left) / width);
            expect(column, `${audience} p${page} ${glyph.str}`).toBeGreaterThanOrEqual(0);
            expect(column, `${audience} p${page} ${glyph.str}`).toBeLessThan(7);
            expect(glyph.x + glyph.width, `${audience} p${page} "${glyph.str}" runs past its cell`).toBeLessThanOrEqual(left + (column + 1) * width + 0.01);
            expect(glyph.y, `${audience} p${page} ${glyph.str}`).toBeGreaterThanOrEqual(0);
            expect(glyph.y, `${audience} p${page} ${glyph.str}`).toBeLessThanOrEqual(seen.size.height);
            expect(glyph.size, glyph.str).toBeGreaterThanOrEqual(FLOOR - 0.01);
          }
        }
        // February's grid runs onto at least one continuation page (the thirty events of the 14th).
        expect(continuation.length, audience).toBeGreaterThanOrEqual(1);
        // The long venue name is in the members grid, broken inside its cell, every letter kept.
        if (audience === 'members') expect(squeeze(seen.text)).toContain(LONG_VENUE);
      }
    });
  });

  it('item 9: no text under the 9 pt floor, and body text at 11 pt or more, in both copies', async () => {
    for (const audience of ['members', 'public'] as const) {
      const seen = await inspect(pdfs[audience] as Buffer);
      const smallest = Math.min(...seen.items.filter((i) => i.str.trim() !== '').map((i) => i.size));
      expect(smallest).toBeGreaterThanOrEqual(FLOOR - 0.01);
      // The article's paragraph, a line or more of it: each run holding a part of it.
      const body = seen.items.filter((i) => i.str.includes(BODY_TEXT.slice(0, 24)) || (i.str.trim().length >= 8 && BODY_TEXT.includes(i.str.trim())));
      expect(body.length).toBeGreaterThan(0);
      for (const run of body) expect(run.size).toBeGreaterThanOrEqual(11 - 0.01);
    }
  });

  describe('item 20: who may build an issue', () => {
    it('the Editor and the Admin build both copies; the Admin without the members group, the public copy only', async () => {
      for (const who of [EDITOR, ADMIN]) for (const audience of ['members', 'public'] as const) expect((await build(who, audience)).input.audience).toBe(audience);
      expect((await build(LONE_ADMIN, 'public')).input.audience).toBe('public');
      await expect(build(LONE_ADMIN, 'members')).rejects.toMatchObject({ code: Code.PermissionDenied });
    });

    it.each([
      ['an officer', caller(['nwfl-members', 'nwfl-officers'])],
      ['the Webmaster', caller(['nwfl-members', 'nwfl-officers', 'nwfl-office-webmaster', 'nwfl-webmaster'])],
      ['a member', caller(['nwfl-members'])],
    ])('refuses %s', async (_who, who) => {
      await expect(build(who, 'public')).rejects.toMatchObject({ code: Code.PermissionDenied });
    });
  });
});
