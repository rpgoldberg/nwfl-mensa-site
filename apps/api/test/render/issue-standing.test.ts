// ============================================================================
// NEWS-RENDER R1 x R2 (A13): a standing page's picture after the freeze. The
// freeze pins each standing page as an edition_item row, so R1's builder
// (render/issue-input.ts buildIssueRender) reads it in view.rows and pairs
// its pictures with the PINNED version:
//
//   - a standing page carrying its own picture draws it, in the members copy
//     and the public copy;
//   - republished after the freeze, the frozen copies still draw the pinned
//     version's picture, never the new live version's (whose id the pinned
//     body names too);
//   - a standing page naming ANOTHER piece's picture (a page in no copy)
//     draws nothing.
//
// Every name and picture here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { PDFDocument, PDFName, PDFRawStream } from '@cantoo/pdf-lib';
import jpeg from 'jpeg-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/auth/caller.js';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { deriveForApproval } from '../../src/content/tree.js';
import { calendarSource } from '../../src/events/service.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { type BuiltIssue, buildIssueRender } from '../../src/render/issue-input.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, publishItem } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { HAVE_TYPST, realRender, scratchDir } from './inspect.js';

/** Each picture by its size, so a drawn picture names its file. */
const SIZES = { own: [36, 27], later: [44, 33], other: [52, 39], article: [28, 21] } as const satisfies Record<string, readonly [number, number]>;
const sizeOf = (k: keyof typeof SIZES): string => SIZES[k].join('x');

const EDITOR_CALLER: Caller = { kind: 'user', subject: 'sub-x', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'], scopes: [], audience: 'members' };
const EDITOR = as('editor-token');

function picture(k: keyof typeof SIZES): Buffer {
  const [width, height] = SIZES[k];
  const data = Buffer.alloc(width * height * 4, 0);
  for (let p = 0; p < width * height; p++) data.set([30 + (p % 11) * 20, 120, 210 - (p % 5) * 30, 255], p * 4);
  return Buffer.from(jpeg.encode({ data, width, height }, 90).data);
}

/** Each picture XObject drawn in a PDF, by its size. */
async function drawn(pdf: Uint8Array): Promise<string[]> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  return doc.context
    .enumerateIndirectObjects()
    .map(([, object]) => object)
    .filter((object): object is PDFRawStream => object instanceof PDFRawStream && object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
    .map((object) => `${String(object.dict.get(PDFName.of('Width')))}x${String(object.dict.get(PDFName.of('Height')))}`);
}

describe.skipIf(!live || !HAVE_TYPST)('A13: a standing page draws its own pinned version’s picture after the freeze', () => {
  let api: Api;
  let edition: EditionRow;
  const ids = { own: randomUUID(), later: randomUUID(), other: randomUUID(), article: randomUUID() };
  const files = new Map<string, Buffer>();
  const scratch = scratchDir();
  const built: Record<string, BuiltIssue> = {};
  const pdfs: Record<string, Buffer> = {};
  let ownerPinned = '';
  let ownerLive = '';

  const deps = () => ({
    db: api.pool,
    calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })),
    readImage: (fileId: string) => Promise.resolve(files.get(fileId)),
  });

  beforeAll(async () => {
    api = await startApi('nwfl_render_standing');
    const { pool } = api;
    const office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const editionId = await insertId(
      pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status, volume, issue_number)
       VALUES ('2099-06', 'June-July 2099', 'regular', '2099-06-01', '2099-07-31', 'drafting', 99, 3) RETURNING id`,
    );
    for (const k of Object.keys(SIZES) as Array<keyof typeof SIZES>) files.set(ids[k], picture(k));
    const file = (k: keyof typeof SIZES) => ({ id: ids[k], objectKey: `st-${k}.jpg`, audience: 'public' as const, mimeType: 'image/jpeg', bytes: files.get(ids[k]) as Buffer });
    const image = (k: keyof typeof SIZES) => ({ type: 'image', fileId: ids[k], alt: `The made-up ${k} picture` });
    const para = (text: string) => ({ type: 'paragraph', children: [{ type: 'text', text, bold: false, italic: false }] });

    // An article in the edition with its own picture: it prints before the pages, so the pairing runs past it.
    await publishItem(pool, { slug: 'st-article', officeId: office, title: 'A Made-up Article', editionId, body: { blocks: [para('An article.'), image('article')] }, files: [file('article')] });
    // Another piece's picture: a published page in no edition and not standing.
    await publishItem(pool, { slug: 'st-other', kind: 'page', officeId: office, title: 'Elsewhere Page', body: { blocks: [para('Not in the issue.'), image('other')] }, files: [file('other')] });
    // The standing page: its pinned version owns `own` and names `later`, a file its NEXT version will own.
    const owner = await publishItem(pool, {
      slug: 'st-owner',
      kind: 'page',
      officeId: office,
      title: 'Standing Owner Page',
      body: { blocks: [para('A standing page with its own picture.'), image('own'), image('later')] },
      files: [file('own')],
    });
    ownerPinned = owner.versionId;
    // A standing page naming only another piece's picture.
    const borrower = await publishItem(pool, { slug: 'st-borrower', kind: 'page', officeId: office, title: 'Standing Borrower Page', body: { blocks: [para('A standing page borrowing.'), image('other')] } });
    await pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 1), ($2, 'back', 2)`, [owner.itemId, borrower.itemId]);

    const frozen = await freezeChecked(api.client(ContentService), editionId, EDITOR);
    expect(frozen.pinnedItems).toBe(3);

    // After the freeze the owner page is republished: version 2 owns `later` and goes live; version 1 stays pinned.
    const body = { blocks: [para('The page, rewritten after the freeze.'), image('later')] };
    const derived = deriveForApproval({ title: 'Standing Owner Page', summary: null, visibility: 'public', body });
    ownerLive = await insertId(
      pool,
      `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter)
       VALUES ($1, 2, 'Standing Owner Page', 'public', $2, 'sub-author', $3, false) RETURNING id`,
      [owner.itemId, JSON.stringify(body), office],
    );
    const later = file('later');
    await pool.query(
      `INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience, role) VALUES ($1, $2, $3, $3, $4, $5, $6, 'public', 'primary')`,
      [later.id, ownerLive, later.objectKey, later.mimeType, later.bytes.length, createHash('sha256').update(later.bytes).digest()],
    );
    await pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [ownerLive, createHash('sha256').update(JSON.stringify(body)).digest()]);
    await pool.query(
      `UPDATE content_version SET status = 'cleared', approved_at = now(), approved_by_sub = 'sub-webmaster', approval_kind = 'normal',
         public_ast = $2, search_public = to_tsvector('english', $3), search_members = to_tsvector('english', $4) WHERE id = $1`,
      [ownerLive, JSON.stringify(derived.publicAst), derived.publicText, derived.membersText],
    );
    // Published as content/workflow.ts publishVersion does, in one transaction: approved, live repointed, the old one superseded.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`, [ownerLive]);
      await client.query(`UPDATE content_item SET live_version_id = $2, updated_at = now() WHERE id = $1`, [owner.itemId, ownerLive]);
      await client.query(`UPDATE content_version SET status = 'superseded' WHERE id = $1`, [ownerPinned]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    edition = (await pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [editionId])).rows[0] as EditionRow;
    for (const audience of ['members', 'public'] as const) {
      built[audience] = await buildIssueRender(deps(), EDITOR_CALLER, edition, audience);
      const outcome = await realRender(built[audience].input, built[audience].images, scratch.dir, {}, built[audience].creationSeconds);
      if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
      pdfs[audience] = outcome.pdf;
    }
  }, 180_000);

  afterAll(async () => {
    scratch.remove();
    await api?.close();
  });

  it('the setup holds: the edition is frozen, both pages are pinned, the owner pinned at version 1 while version 2 is live', async () => {
    expect(edition.status).toBe('proof');
    const pins = (await api.pool.query<{ slug: string; version_id: string; live: string }>(
      `SELECT i.slug, ei.version_id, i.live_version_id AS live FROM edition_item ei JOIN content_item i ON i.id = ei.item_id WHERE ei.edition_id = $1 ORDER BY i.slug`,
      [edition.id],
    )).rows;
    expect(pins.map((p) => p.slug)).toEqual(['st-article', 'st-borrower', 'st-owner']);
    const owner = pins.find((p) => p.slug === 'st-owner');
    expect(owner?.version_id).toBe(ownerPinned);
    expect(owner?.live).toBe(ownerLive);
  });

  for (const audience of ['members', 'public'] as const) {
    describe(`the ${audience} copy`, () => {
      // R3a LAYOUT-RENDER: the standing pages print as boxes on the back by their positions, untitled; the article as a piece.
      it('prints both standing pages', () => {
        expect(built[audience]?.input.pieces.map((p) => p.title)).toEqual(['A Made-up Article']);
        expect(built[audience]?.input.standing.map((s) => [s.section, s.position, JSON.stringify(s.tree).match(/A standing page (with its own picture|borrowing)/)?.[0]])).toEqual([
          ['back', 1, 'A standing page with its own picture'],
          ['back', 2, 'A standing page borrowing'],
        ]);
      });

      it('gives and draws the standing page’s own pinned picture, once, beside the article’s', async () => {
        const given = built[audience]?.images.map((i) => i.id) ?? [];
        expect(given).toEqual(expect.arrayContaining([ids.own, ids.article]));
        const sizes = await drawn(pdfs[audience] as Buffer);
        expect(sizes.filter((s) => s === sizeOf('own'))).toHaveLength(1);
        expect(sizes.filter((s) => s === sizeOf('article'))).toHaveLength(1);
      });

      it('never draws the live version’s picture, though the pinned body names it', async () => {
        expect(built[audience]?.images.map((i) => i.id)).not.toContain(ids.later);
        expect(await drawn(pdfs[audience] as Buffer)).not.toContain(sizeOf('later'));
      });

      it('draws nothing for the standing page naming another piece’s picture', async () => {
        expect(built[audience]?.images.map((i) => i.id)).not.toContain(ids.other);
        expect(await drawn(pdfs[audience] as Buffer)).not.toContain(sizeOf('other'));
      });

      it('draws exactly the two owned pictures', async () => {
        expect((await drawn(pdfs[audience] as Buffer)).sort()).toEqual([sizeOf('article'), sizeOf('own')].sort());
      });
    });
  }
});
