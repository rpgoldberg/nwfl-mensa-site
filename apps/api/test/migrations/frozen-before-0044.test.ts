// COMPOSE C1-8: an issue frozen before 0044 is not changed in any way by it, nor by the code that comes with it. Two
// issues are frozen (signed off, pinned, snapshot kept, finals queued), one without minutes, one with them, and the
// database is put back to 0043 (test/helpers/undo.ts). Then 0044 and the rest are applied under them. Every stored row of both (the edition, its pins, its
// snapshot, its sign-off, its jobs and their inputs) is byte for byte what it was; each final's fingerprint is still
// what its copy builds now (so no final is out of date or made again); a proof of the frozen issue is its final's
// input and never holds "Minutes to come"; and the new reads (the checks, the layout's print places) answer for them.
// Every name, text and amount is made up.
import { type Client } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService, MinutesState, ReportState } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { frozenFingerprint } from '../../src/render/proof.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, migrate, url } from '../helpers/pg.js';
import { undoFrom } from '../helpers/undo.js';

const ADMIN = as('admin-token');
const EDITOR = as('editor-token');
const TREASURER = as('treasurer-token');

describe.skipIf(!live)('C1-8: an issue frozen before 0044 is not changed in any way', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let owner: pg.Client;
  const issues: { id: string; minutes: boolean }[] = [];
  const before = new Map<string, unknown>();

  /** Every stored row of an issue, as the superuser reads it; jobs other than proofs, with their inputs as stored. */
  const stored = async (editionId: string): Promise<unknown> => ({
    edition: (await owner.query(`SELECT to_jsonb(e) AS row FROM edition e WHERE id = $1`, [editionId])).rows,
    // Without 0045's columns, which are none on such a pin (frozen-before-0045.test.ts).
    pins: (await owner.query(`SELECT to_jsonb(i) - '{choice_section,choice_rank,choice_size}'::text[] AS row FROM edition_item i WHERE edition_id = $1 ORDER BY item_id`, [editionId])).rows,
    snapshot: (await owner.query(`SELECT audience, input::text AS input, encode(input_sha256, 'hex') AS sha, pins::text AS pins FROM edition_snapshot WHERE edition_id = $1 ORDER BY audience`, [editionId])).rows,
    signoff: (await owner.query(`SELECT to_jsonb(r) AS row FROM signoff_request r WHERE edition_id = $1 ORDER BY seq`, [editionId])).rows,
    decisions: (await owner.query(`SELECT to_jsonb(d) AS row FROM signoff_decision d WHERE edition_id = $1`, [editionId])).rows,
    jobs: (
      await owner.query(
        `SELECT to_jsonb(j) AS job, p.input::text AS input, p.warnings::text AS warnings FROM render_job j JOIN render_payload p ON p.job_id = j.id
          WHERE j.edition_id = $1 AND j.kind <> 'proof' ORDER BY j.id`,
        [editionId],
      )
    ).rows,
  });

  beforeAll(async () => {
    api = await startApi('nwfl_c1_before44');
    content = api.client(ContentService);
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    const office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('secretary', 'Secretary', 'elected') RETURNING id`);
    for (const [i, minutes] of [false, true].entries()) {
      const id = (
        await content.saveEdition(
          {
            edition: {
              slug: `2046-0${i + 1}-xtra-${i + 1}`,
              title: `Made-up frozen issue ${i + 1}`,
              kind: EditionKind.XTRA,
              periodStart: { year: 2046, month: i + 1, day: 1 },
              periodEnd: { year: 2046, month: i + 1, day: 28 },
              volume: 52,
              issueNumber: i + 1,
            },
          },
          ADMIN,
        )
      ).edition?.id as string;
      await publishItem(api.pool, { slug: `before44-article-${i}`, officeId: office, kind: 'article', title: `Made-up article ${i}`, body: { blocks: [paragraph(text('Made-up text.'))] }, editionId: id });
      if (minutes) {
        await publishItem(api.pool, { slug: `before44-minutes-${i}`, officeId: office, kind: 'minutes', title: 'Made-up minutes', body: { blocks: [paragraph(text('We began with $1,234.50.'))] }, editionId: id });
      }
      await content.saveTreasurerReport({ editionId: id, report: { periodLabel: 'Made-up', beginningCents: 123450n, depositsCents: 0n, checksCents: 0n, endingCents: 123450n } }, TREASURER);
      await freezeChecked(content, id, EDITOR, !minutes);
      issues.push({ id, minutes });
    }
    await undoFrom(owner, 44);
    expect((await owner.query(`SELECT max(filename) AS f FROM schema_migrations`)).rows[0]).toEqual({ f: '0043_version_files.sql' });
    for (const { id } of issues) before.set(id, await stored(id));
    const up = await migrate(api.db);
    if (up.code !== 0) throw new Error(`migrate 0043 -> head failed: ${up.stderr}`);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('applies 0044 under the frozen issues', async () => {
    expect((await owner.query(`SELECT filename FROM schema_migrations WHERE filename LIKE '0044_%'`)).rows).toEqual([{ filename: '0044_report_tick.sql' }]);
    for (const { id } of issues) {
      const { status, frozen_at } = (await owner.query<{ status: string; frozen_at: Date | null }>(`SELECT status, frozen_at FROM edition WHERE id = $1`, [id])).rows[0]!;
      expect([status, frozen_at === null]).toEqual(['proof', false]);
    }
  });

  it('keeps every stored row of each, byte for byte; each final still current, and none queued again', async () => {
    const calendar = calendarSource(api.pool, createStructuredLogger({ sink: () => {} }));
    for (const { id } of issues) {
      expect(await stored(id)).toEqual(before.get(id));
      const edition = (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0]!;
      const finals = (await owner.query<{ audience: 'members' | 'public'; sha: string }>(`SELECT audience, encode(input_sha256, 'hex') AS sha FROM render_job WHERE edition_id = $1 AND kind = 'final'`, [id])).rows;
      expect(finals.map((f) => f.audience).sort()).toEqual(['members', 'public']);
      for (const final of finals) expect((await frozenFingerprint(api.pool, calendar, edition, final.audience)).toString('hex')).toBe(final.sha);
    }
  });

  it('a proof of each is its final\'s input, and never says "Minutes to come"; the new reads answer for them', async () => {
    for (const { id, minutes } of issues) {
      for (const [audience, word] of [
        [Audience.MEMBERS, 'members'],
        [Audience.PUBLIC, 'public'],
      ] as const) {
        const job = (await content.buildProof({ editionId: id, audience }, EDITOR)).job?.id as string;
        const proof = (await owner.query<{ input: unknown }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job])).rows[0]!.input;
        const final = (await owner.query<{ input: unknown }>(`SELECT p.input FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind = 'final' AND j.audience = $2`, [id, word])).rows[0]!.input;
        expect(proof).toEqual(final);
        expect(JSON.stringify(proof)).not.toContain('Minutes to come');
      }
      const checks = await content.getIssueChecks({ editionId: id }, EDITOR);
      expect([checks.minutes, checks.treasurer]).toEqual([minutes ? MinutesState.IN : MinutesState.MISSING, ReportState.IN]);
      const layout = await content.getEditionLayout({ editionId: id }, EDITOR);
      expect(layout.pieces.length).toBeGreaterThan(0);
      for (const piece of layout.pieces) expect(piece.printPlace?.turn).toBeGreaterThan(0);
      // Reading it changed nothing either.
      expect(await stored(id)).toEqual(before.get(id));
    }
  });
});
