// ============================================================================
// NEWS-RENDER R5a, fix round 1 (FIX-R5a-1, A18), on a live Postgres:
//   B-1   a frozen edition's proof drops what was taken down or tightened since
//         the freeze, per copy (the snapshot keeps each piece's pin); the
//         public-copy Admin's proof holds neither (the challenger's P1);
//   S-2   a read that cannot be audited gives no part at all;
//   S-4   one proof per copy at a time, under 12 concurrent builds (P4);
//   S-5   a withdrawn item's waiting version is not shown as waiting; a page
//         printed in every issue shows its LIVE version, not its working one;
//   S-6   a waiting piece not ticked for the newsletter is not in the proof;
//   S-1   a frozen proof's pictures: limited to what the copy may have now,
//         and none under the hide policy; a frozen edition with no snapshot
//         (or a snapshot whose pins do not match) is built from its pins.
// Every name, place and value here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { proofOf } from '../../src/render/proof.js';
import { drainRenderJobs, localRender } from '../../src/render/render-job.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { HAVE_TYPST, TYPST, inspect, scratchDir } from './inspect.js';
import { tinyPdf } from './tiny-pdf.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');

const C = {
  kept: 'KeptAfterFreezeKestrel',
  tight: 'TightenedAfterFreezeQuokka',
  narrowed: 'NarrowedToMembersMarten',
  down: 'TakenDownAfterFreezeNarwhal',
  noNews: 'WaitingWebsiteOnlyMarmot',
  news: 'WaitingForPrintLynx',
  withdrawn: 'WithdrawnWaitingBadger',
  standLive: 'StandingLiveWordsEgret',
  standWorking: 'StandingWorkingWordsCrane',
  unpinned: 'WaitingOnFrozenIssueVole',
} as const;

const words = (value: string) => ({ blocks: [paragraph(text(value))] });

/** A made-up 4 x 4 RGB PNG of one colour. */
function png(rgb: [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, ...Array.from({ length: 4 }, () => rgb).flat()])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

describe.skipIf(!live)('the Editor’s proof, fix round 1 (FIX-R5a-1)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  const content = () => api.client(ContentService);
  const payload = async (job: string): Promise<string> => JSON.stringify((await owner.query<{ input: unknown }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job])).rows[0]?.input);
  const edition = (slug: string): Promise<string> =>
    insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 51, 1, 'Made-up Issue', 'regular', '2035-02-01', '2035-03-31', 'collecting') RETURNING id`,
      [slug],
    );
  const editionRow = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;
  /** A piece sent for approval and not approved: its working version ready, picked for `editionId`. */
  const waiting = async (slug: string, editionId: string, body: unknown, newsletter = true): Promise<string> => {
    const item = await insertId(api.pool, `INSERT INTO content_item (slug, kind, office_id) VALUES ($1, 'article', $2) RETURNING id`, [slug, office]);
    const version = await insertId(
      api.pool,
      `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, edition_id)
       VALUES ($1, 1, 'Waiting ' || $4, 'public', $2, 'sub-author', $3, $5, $6) RETURNING id`,
      [item, JSON.stringify(body), office, slug, newsletter, editionId],
    );
    await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [version, createHash('sha256').update(JSON.stringify(body)).digest()]);
    await api.pool.query(`UPDATE content_item SET state = 'ready', working_version_id = $2 WHERE id = $1`, [item, version]);
    return item;
  };
  /** As the superuser with triggers off: a new live version of `itemId` at `visibility` (a tightening, as readable() sees it). */
  const tighten = async (itemId: string, versionId: string, visibility: 'members' | 'officers'): Promise<void> => {
    await owner.query('BEGIN');
    try {
      await owner.query(`SET LOCAL session_replication_role = replica`);
      const next = await owner.query<{ id: string }>(
        `INSERT INTO content_version (item_id, n, title, visibility, body_ast, public_ast, created_by_sub, acting_office_id, target_newsletter, status, approved_at, approved_by_sub, approval_kind, approval_rule, published_at, published_by_sub, content_hash, ready_at)
         SELECT $1, v.n + 1, v.title, $2, v.body_ast, '{"blocks":[]}', 'sub-author', $3, false, 'approved', now(), 'sub-webmaster', 'normal', v.approval_rule, now(), 'sub-webmaster', $4, now()
           FROM content_version v WHERE v.id = $5 RETURNING id`,
        [itemId, visibility, office, Buffer.alloc(32), versionId],
      );
      await owner.query(`UPDATE content_version SET status = 'superseded' WHERE id = $1`, [versionId]);
      await owner.query(`UPDATE content_item SET live_version_id = $2 WHERE id = $1`, [itemId, next.rows[0]?.id]);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }
  };
  const stand = () => drainRenderJobs(api.worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(1, 'x'), warnings: [] }) });

  beforeAll(async () => {
    api = await startApi('nwfl_proof_fix1');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('B-1: a frozen proof drops what was taken down or tightened since the freeze', () => {
    let ed: string;

    beforeAll(async () => {
      ed = await edition('2035-02');
      await publishItem(api.pool, { slug: 'fix1-kept', officeId: office, title: 'Kept', editionId: ed, body: words(`${C.kept} stays.`) });
      const tight = await publishItem(api.pool, { slug: 'fix1-tight', officeId: office, title: 'Tightened', editionId: ed, body: words(`${C.tight} was public at the freeze.`) });
      const narrowed = await publishItem(api.pool, { slug: 'fix1-narrowed', officeId: office, title: 'Narrowed', editionId: ed, body: words(`${C.narrowed} was public at the freeze.`) });
      const down = await publishItem(api.pool, { slug: 'fix1-down', officeId: office, title: 'Taken Down', editionId: ed, body: words(`${C.down} was public at the freeze.`) });
      await freezeChecked(content(), ed, EDITOR);
      await content().withdraw({ itemId: down.itemId }, ADMIN);
      await tighten(tight.itemId, tight.versionId, 'officers');
      await tighten(narrowed.itemId, narrowed.versionId, 'members');
    }, 60_000);

    it('keeps each piece’s pin beside the snapshot', async () => {
      const { rows } = await owner.query<{ audience: string; pins: { standing: unknown[]; pieces: Array<{ item: string; version: string }> }; n: number }>(
        `SELECT audience, pins, json_array_length(input -> 'pieces') AS n FROM edition_snapshot WHERE edition_id = $1 ORDER BY audience`,
        [ed],
      );
      expect(rows.map((r) => [r.audience, r.pins.pieces.length, r.n])).toEqual([
        ['members', 4, 4],
        ['public', 4, 4],
      ]);
      for (const pin of rows[0]?.pins.pieces ?? []) expect(Object.keys(pin).sort()).toEqual(['item', 'version']);
    });

    it('drops both from the public-copy Admin’s public proof, and says how many were dropped', async () => {
      const job = (await content().buildProof({ editionId: ed, audience: Audience.PUBLIC }, LONE_ADMIN)).job;
      const input = await payload(job?.id as string);
      expect(input).toContain(C.kept);
      for (const gone of [C.tight, C.narrowed, C.down]) expect(input, gone).not.toContain(gone);
      expect(job?.warnings.map((w) => [w.code, w.count])).toContainEqual(['dropped', 3]);
      await stand();
    });

    it('drops the taken-down and the officers-only piece from the members proof, and keeps the one narrowed to members', async () => {
      const job = (await content().buildProof({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).job;
      const input = await payload(job?.id as string);
      for (const kept of [C.kept, C.narrowed]) expect(input, kept).toContain(kept);
      for (const gone of [C.tight, C.down]) expect(input, gone).not.toContain(gone);
      expect(job?.warnings.map((w) => [w.code, w.count])).toContainEqual(['dropped', 2]);
      await stand();
    });

    it.skipIf(!HAVE_TYPST)('prints neither in the PDF the public-copy Admin reads (real Typst)', async () => {
      const scratch = scratchDir();
      try {
        const job = (await content().buildProof({ editionId: ed, audience: Audience.PUBLIC }, LONE_ADMIN)).job?.id as string;
        await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
        const chunks: Buffer[] = [];
        for await (const m of content().readProof({ editionId: ed, jobId: job }, LONE_ADMIN)) if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
        const seen = await inspect(Buffer.concat(chunks));
        expect(seen.text).toContain(C.kept);
        for (const gone of [C.tight, C.narrowed, C.down]) expect(seen.text, gone).not.toContain(gone);
      } finally {
        scratch.remove();
      }
    }, 120_000);

    it('builds from the pins, with a note, when the snapshot’s pins do not match its pieces', async () => {
      await owner.query(`UPDATE edition_snapshot SET pins = '{"standing":[],"pieces":[]}' WHERE edition_id = $1 AND audience = 'public'`, [ed]);
      const job = (await content().buildProof({ editionId: ed, audience: Audience.PUBLIC }, LONE_ADMIN)).job;
      const input = await payload(job?.id as string);
      expect(input).toContain(C.kept);
      for (const gone of [C.tight, C.narrowed, C.down]) expect(input, gone).not.toContain(gone);
      expect(job?.warnings.map((w) => w.code)).toContain('no-snapshot');
      await stand();
    });
  });

  describe('S-1: a frozen proof’s pictures, and a frozen edition with no snapshot', () => {
    let ed: string;
    let file: string;
    const deps = () => ({
      db: api.pool,
      calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })),
      readImage: () => Promise.resolve(png([200, 30, 30])),
    });

    beforeAll(async () => {
      ed = await edition('2035-04');
      file = randomUUID();
      await publishItem(api.pool, {
        slug: 'fix1-picture',
        officeId: office,
        title: 'With A Picture',
        editionId: ed,
        body: { blocks: [paragraph(text('A picture below.')), { type: 'image', fileId: file, alt: 'A red square' }] },
        files: [{ id: file, objectKey: 'fix1-red.png', audience: 'public', mimeType: 'image/png', bytes: png([200, 30, 30]) }],
      });
      await waiting('fix1-unpinned', ed, words(`${C.unpinned} waits.`));
      await freezeChecked(content(), ed, EDITOR);
    }, 60_000);

    it('draws the piece’s own picture in both frozen proofs', async () => {
      const row = await editionRow(ed);
      for (const audience of ['members', 'public'] as const) expect((await proofOf(deps(), row, audience)).images.map((i) => i.id), audience).toEqual([file]);
    });

    it('draws no picture the copy may no longer have: a file now stored for members is left out of the public proof only', async () => {
      // An approved file's audience is frozen (a trigger): as the superuser, triggers off, a snapshot naming a file the
      // public copy may not have, so the read's own filter is what stands.
      const audience = async (to: string) => {
        await owner.query('BEGIN');
        await owner.query(`SET LOCAL session_replication_role = replica`);
        await owner.query(`UPDATE stored_file SET audience = $2 WHERE id = $1`, [file, to]);
        await owner.query('COMMIT');
      };
      await audience('members');
      try {
        const row = await editionRow(ed);
        expect((await proofOf(deps(), row, 'public')).images).toEqual([]);
        expect((await proofOf(deps(), row, 'members')).images.map((i) => i.id)).toEqual([file]);
      } finally {
        await audience('public');
      }
    });

    it('draws no picture in a copy whose image policy hides them now', async () => {
      const { rowCount } = await owner.query(`UPDATE redaction_policy SET action = 'hide' WHERE audience = 'public' AND category = 'image' AND action <> 'hide'`);
      try {
        const row = await editionRow(ed);
        expect((await proofOf(deps(), row, 'public')).images).toEqual([]);
        expect((await proofOf(deps(), row, 'members')).images.map((i) => i.id)).toEqual([file]);
      } finally {
        if (rowCount === 1) await owner.query(`UPDATE redaction_policy SET action = 'show' WHERE audience = 'public' AND category = 'image'`);
      }
      expect(rowCount).toBe(1);
    });

    it('builds a frozen edition with no snapshot from its pins: never a waiting piece, with a note', async () => {
      await owner.query(`DELETE FROM edition_snapshot WHERE edition_id = $1`, [ed]);
      const proof = await proofOf(deps(), await editionRow(ed), 'members');
      expect(JSON.stringify(proof.input)).toContain('A picture below.');
      expect(JSON.stringify(proof.input)).not.toContain(C.unpinned);
      expect(proof.notes.map((n) => n.code)).toContain('no-snapshot');
      expect(proof.notes.map((n) => n.code)).not.toContain('pending');
    });
  });

  describe('an open edition’s proof', () => {
    let ed: string;

    beforeAll(async () => {
      ed = await edition('2035-06');
      await waiting('fix1-news', ed, words(`${C.news} will print.`));
      await waiting('fix1-nonews', ed, words(`${C.noNews} is for the website only.`), false);
      const gone = await waiting('fix1-withdrawn', ed, words(`${C.withdrawn} was withdrawn.`));
      // Withdrawn with its waiting version left in place (as the superuser, the state rule's trigger off).
      await owner.query('BEGIN');
      await owner.query(`SET LOCAL session_replication_role = replica`);
      try {
        await owner.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [gone]);
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        throw error;
      }
      const page = await publishItem(api.pool, { slug: 'fix1-standing', kind: 'page', officeId: office, title: 'About The Group', body: words(`${C.standLive} as published.`) });
      const draft = await insertId(
        api.pool,
        `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter)
         VALUES ($1, 2, 'About The Group', 'public', $2, 'sub-author', $3, false) RETURNING id`,
        [page.itemId, JSON.stringify(words(`${C.standWorking} not yet approved.`)), office],
      );
      await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [page.itemId, draft]);
      await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'cover', 1)`, [page.itemId]);
    }, 60_000);

    afterAll(async () => {
      await owner.query(`DELETE FROM standing_piece`);
    });

    it('shows only waiting pieces ticked for the newsletter (S-6), never a withdrawn item’s (S-5), and pages at their live version (S-5)', async () => {
      for (const [audience, who] of [
        [Audience.MEMBERS, EDITOR],
        [Audience.PUBLIC, LONE_ADMIN],
      ] as const) {
        const job = (await content().buildProof({ editionId: ed, audience }, who)).job;
        const input = await payload(job?.id as string);
        for (const shown of [C.news, C.standLive]) expect(input, shown).toContain(shown);
        for (const hidden of [C.noNews, C.withdrawn, C.standWorking]) expect(input, hidden).not.toContain(hidden);
        expect(job?.warnings.map((w) => [w.code, w.count])).toContainEqual(['pending', 1]);
      }
      await stand();
    });

    // S-1: a piece shown once: a published piece of the edition with a newer version waiting is shown as waiting; a
    // page printed in every issue that is also the edition's own piece is shown once.
    it('shows a published piece’s waiting version in its place, and a page in every issue that is also the issue’s piece once', async () => {
      const own = await edition('2035-08');
      const piece = await publishItem(api.pool, { slug: 'fix1-revised', officeId: office, title: 'Revised', editionId: own, body: words(`${C.kept} as published.`) });
      const next = await insertId(
        api.pool,
        `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, edition_id)
         VALUES ($1, 2, 'Revised', 'public', $2, 'sub-author', $3, true, $4) RETURNING id`,
        [piece.itemId, JSON.stringify(words(`${C.news} as revised.`)), office, own],
      );
      await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [next, Buffer.alloc(32, 1)]);
      await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [piece.itemId, next]);
      const page = await publishItem(api.pool, { slug: 'fix1-page-own', kind: 'page', officeId: office, title: 'Also In The Issue', editionId: own, body: words('A page of this issue and every issue.') });
      await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 2)`, [page.itemId]);
      const job = (await content().buildProof({ editionId: own, audience: Audience.MEMBERS }, EDITOR)).job;
      const input = JSON.parse(await payload(job?.id as string)) as { standing: unknown[]; pieces: unknown[] };
      const text = JSON.stringify(input);
      expect(text).toContain(`${C.news} as revised.`);
      expect(text).not.toContain(`${C.kept} as published.`);
      // Once in the whole input: a page on the back is a standing box (R3a), which has no title.
      expect(text.split('A page of this issue and every issue.')).toHaveLength(2);
      expect(input.standing.filter((box) => JSON.stringify(box).includes('A page of this issue and every issue.'))).toHaveLength(1);
      // Waiting: the revised piece. Shown live in every issue: only the page that is not this issue's own.
      expect(job?.warnings.map((w) => [w.code, w.count])).toContainEqual(['pending', 1]);
      expect(job?.warnings.map((w) => [w.code, w.count])).toContainEqual(['standing-live', 1]);
      await stand();
    });

    it('builds one proof per copy under 12 concurrent requests (S-4)', async () => {
      const results = await Promise.allSettled(Array.from({ length: 12 }, () => content().buildProof({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)));
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
      const ids = new Set(results.map((r) => (r as PromiseFulfilledResult<{ job?: { id: string } }>).value.job?.id));
      expect(ids.size).toBe(1);
      expect((await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM render_job WHERE edition_id = $1 AND audience = 'members' AND status = 'queued'`, [ed])).rows[0]?.n).toBe(1);
      await stand();
    });

    it('gives no part at all of a read that cannot be audited (S-2)', async () => {
      const job = (await content().buildProof({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).job?.id as string;
      await stand();
      await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT fix1_refuse_proof_read CHECK (action <> 'proof_read') NOT VALID`);
      const parts: string[] = [];
      try {
        const reading = (async () => {
          for await (const m of content().readProof({ editionId: ed, jobId: job }, EDITOR)) parts.push(m.part.case ?? 'none');
        })();
        await expect(reading).rejects.toBeInstanceOf(ConnectError);
      } finally {
        await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT fix1_refuse_proof_read`);
      }
      expect(parts).toEqual([]);
    });
  });
});
