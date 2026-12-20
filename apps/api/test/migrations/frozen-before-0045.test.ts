// COMPOSE C2-7: an issue frozen before 0045 keeps today's fixed rule for ever, and never reads a saved choice. An issue
// with placed and unplaced pieces is frozen and the database put back to 0044 (test/helpers/undo.ts); 0045 is applied
// under it, and then choices are saved, changed and removed for every kind in it. Every stored row is what it was, its
// pins hold no choice, each final is still current, and its proofs, its layout page and its order are the same: from its
// snapshot, and from its pins alone. Every name and text is made up.
import { type Client } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { frozenFingerprint } from '../../src/render/proof.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, migrate, url } from '../helpers/pg.js';
import { undoFrom } from '../helpers/undo.js';

const EDITOR = as('editor-token');
const KINDS = ['president_report', 'announcement', 'article', 'document', 'minutes'];

describe.skipIf(!live)('C2-7: an issue frozen before 0045 never follows a saved choice', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let owner: pg.Client;
  let frozen: string;
  let open: string;
  let before: unknown;
  let page: unknown;
  let n = 0;

  const stored = async () => ({
    edition: (await owner.query(`SELECT to_jsonb(e) AS row FROM edition e WHERE id = $1`, [frozen])).rows,
    pins: (await owner.query(`SELECT to_jsonb(i) - '{choice_section,choice_rank,choice_size}'::text[] AS row FROM edition_item i WHERE edition_id = $1 ORDER BY item_id`, [frozen])).rows,
    snapshot: (await owner.query(`SELECT audience, input::text AS input, encode(input_sha256, 'hex') AS sha, pins::text AS pins FROM edition_snapshot WHERE edition_id = $1 ORDER BY audience`, [frozen])).rows,
    finals: (await owner.query(`SELECT to_jsonb(j) AS job, p.input::text AS input FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind = 'final' ORDER BY j.id`, [frozen])).rows,
  });
  const layout = async () => {
    const { pieces } = await content.getEditionLayout({ editionId: frozen }, EDITOR);
    return pieces.map((p) => [p.item?.live?.title, p.place?.section, p.printPlace?.section, p.printPlace?.turn, p.byChoice]);
  };
  const proofs = async () => {
    const inputs: unknown[] = [];
    for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
      const job = (await content.buildProof({ editionId: frozen, audience }, EDITOR)).job?.id as string;
      inputs.push((await owner.query<{ input: unknown }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job])).rows[0]!.input);
    }
    return inputs;
  };

  beforeAll(async () => {
    api = await startApi('nwfl_c2_before45');
    content = api.client(ContentService);
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    const office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('secretary', 'Secretary', 'elected') RETURNING id`);
    const ids: string[] = [];
    for (const [i, title] of ['Made-up frozen issue', 'Made-up open issue'].entries()) {
      const month = { year: 2047, month: i + 1 };
      const id = (
        await content.saveEdition(
          { edition: { slug: `2047-0${i + 1}`, title, kind: EditionKind.REGULAR, periodStart: { ...month, day: 1 }, periodEnd: { ...month, day: 28 }, volume: 53, issueNumber: i + 1 } },
          EDITOR,
        )
      ).edition?.id as string;
      ids.push(id);
      for (const kind of [...KINDS, 'article']) {
        await publishItem(api.pool, { slug: `b45-${(n += 1)}`, officeId: office, kind, title: `Made-up ${kind} ${i}`, body: { blocks: [paragraph(text('Made-up text.'))] }, editionId: id });
      }
    }
    [frozen, open] = ids as [string, string];
    const { pieces, layoutToken } = await content.getEditionLayout({ editionId: frozen }, EDITOR);
    await content.saveEditionLayout({ editionId: frozen, layoutToken, places: [{ itemId: pieces[0]!.item!.id, section: LayoutSection.COLUMN, position: 2, size: PieceSize.SMALL }] }, EDITOR);
    await freezeChecked(content, frozen, EDITOR);
    page = await layout();
    await undoFrom(owner, 45);
    expect((await owner.query(`SELECT max(filename) AS f FROM schema_migrations`)).rows[0]).toEqual({ f: '0044_report_tick.sql' });
    before = await stored();
    const up = await migrate(api.db);
    if (up.code !== 0) throw new Error(`migrate 0044 -> head failed: ${up.stderr}`);
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('is the same after 0045 and after choices for every kind in it are saved, changed and removed', async () => {
    const calendar = calendarSource(api.pool, createStructuredLogger({ sink: () => {} }));
    const printed = await proofs();
    const same = async (what: string) => {
      expect(await stored(), what).toEqual(before);
      expect((await owner.query(`SELECT 1 FROM edition_item WHERE edition_id = $1 AND num_nonnulls(choice_section, choice_rank, choice_size) > 0`, [frozen])).rowCount, what).toBe(0);
      const row = (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [frozen])).rows[0]!;
      for (const final of (before as { finals: { job: { audience: 'members' | 'public'; input_sha256: string } }[] }).finals) {
        expect(`\\x${(await frozenFingerprint(api.pool, calendar, row, final.job.audience)).toString('hex')}`, what).toBe(final.job.input_sha256);
      }
      expect(await proofs(), what).toEqual(printed);
      expect(await layout(), what).toEqual(page);
    };
    await same('0045 applied');
    for (const kind of [ContentKind.PRESIDENT_REPORT, ContentKind.ANNOUNCEMENT, ContentKind.ARTICLE, ContentKind.DOCUMENT, ContentKind.MINUTES]) {
      const change = { kind, section: LayoutSection.FILLER, size: PieceSize.LARGE };
      const { previewToken } = await content.previewLayoutPreference({ editionId: open, change }, EDITOR);
      await content.saveLayoutPreference({ editionId: open, change, previewToken }, EDITOR);
    }
    const { pieces } = await content.getEditionLayout({ editionId: open }, EDITOR);
    expect(pieces.every((p) => p.byChoice && p.printPlace?.section === LayoutSection.FILLER)).toBe(true);
    await same('choices saved');
    for (let left = 5; left > 0; left -= 1) {
      const { preferences, preferencesToken } = await content.listLayoutPreferences({}, EDITOR);
      expect(preferences).toHaveLength(left);
      await content.removeLayoutPreference({ preferenceId: preferences[0]!.id, preferencesToken }, EDITOR);
      await same('a choice removed');
      if (left === 3) {
        // From its pins alone, as an issue frozen before its contents were kept prints: two choices still stand.
        await owner.query(`SET session_replication_role = replica`);
        await owner.query(`DELETE FROM edition_snapshot WHERE edition_id = $1`, [frozen]);
        await owner.query(`SET session_replication_role = origin`);
        expect(await proofs()).toEqual(printed);
        expect(await layout()).toEqual(page);
        break;
      }
    }
  });
});
