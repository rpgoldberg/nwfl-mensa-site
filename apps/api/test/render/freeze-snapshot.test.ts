// ============================================================================
// NEWS-RENDER R5a on R3a's freeze (MERGE-R5a-1), on a live Postgres:
//   S-7   the freeze builds each copy's issue-render/1 input once: the text
//         the snapshot keeps is the text whose sha256 the edition stores, the
//         snapshot's own hash, and what the Editor checked, per copy, with
//         standing pages, figures, pictures and a members-only piece; a stale
//         freeze keeps no snapshot;
//   A18   each pin follows its own box, the standing pages' too: one taken
//         down since the freeze leaves both frozen proofs, and only that one;
//   A17   the worker has no grant on the figures' tables; a members proof
//         prints both tables all the same (real Typst, as the worker's role),
//         and a public one neither;
//   S-2   a proof of more than 3 months is refused in the freeze's own words.
// Every name, place and figure here is made up.
// ============================================================================
import { createHash, randomUUID } from 'node:crypto';
import { Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { CALENDAR_TOO_LONG, type IssueRenderInput, type Pins } from '../../src/render/issue-input.js';
import { drainRenderJobs, localRender } from '../../src/render/render-job.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { HAVE_TYPST, TYPST, inspect, scratchDir } from './inspect.js';
import { tinyPdf } from './tiny-pdf.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const C = {
  open: 'OpenPieceSandpiper',
  members: 'MembersOnlyBodyOtter',
  coverFirst: 'CoverFirstHeron',
  coverSecond: 'CoverSecondEgret',
  back: 'BackPagePelican',
  treasurerPeriod: 'Made-up quarter one',
  membershipPeriod: 'Made-up quarter two',
} as const;
const COPIES = ['members', 'public'] as const;
const words = (value: string) => ({ blocks: [paragraph(text(value))] });

describe.skipIf(!live)('the freeze’s hash is its snapshot’s (NEWS-RENDER R5a, S-7)', () => {
  let api: Api;
  let owner: pg.Client;
  let office: string;
  let ed: string;
  let checked: Record<(typeof COPIES)[number], string>;
  let coverSecond: string;
  const picture = { piece: randomUUID(), standing: randomUUID() };
  const content = () => api.client(ContentService);
  const edition = (slug: string, end = '2035-03-31'): Promise<string> =>
    insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 52, 1, 'Made-up Issue', 'regular', '2035-02-01', $2, 'collecting') RETURNING id`,
      [slug, end],
    );
  const figures = async (id: string): Promise<void> => {
    await owner.query(
      `INSERT INTO treasurer_report (edition_id, period_label, beginning_cents, deposits_cents, checks_cents, ending_cents, entered_by_sub, updated_at) VALUES ($1, $2, 123456, 20000, 3456, 140000, 'sub-treasurer', now())`,
      [id, C.treasurerPeriod],
    );
    await owner.query(`INSERT INTO membership_stats (edition_id, period_label, entered, exited, total, entered_by_sub, updated_at) VALUES ($1, $2, 7, 3, 1234, 'sub-membership', now())`, [id, C.membershipPeriod]);
  };
  const snapshot = async (audience: string) =>
    (
      await owner.query<{ raw: string; input: IssueRenderInput; input_sha256: Buffer; pins: Pins }>(
        `SELECT input::text AS raw, input, input_sha256, pins FROM edition_snapshot WHERE edition_id = $1 AND audience = $2`,
        [ed, audience],
      )
    ).rows[0] as { raw: string; input: IssueRenderInput; input_sha256: Buffer; pins: Pins };
  const proofInput = async (id: string, audience: Audience): Promise<{ input: string; warnings: unknown[] }> => {
    const job = (await content().buildProof({ editionId: id, audience }, EDITOR)).job;
    const { rows } = await owner.query<{ input: unknown }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job?.id]);
    await drainRenderJobs(api.worker, { render: () => Promise.resolve({ kind: 'pdf', pdf: tinyPdf(1, 'x'), warnings: [] }) });
    return { input: JSON.stringify(rows[0]?.input), warnings: (job?.warnings ?? []).map((w) => [w.code, w.count]) };
  };
  const printed = async (id: string, audience: Audience): Promise<string> => {
    const scratch = scratchDir();
    try {
      const job = (await content().buildProof({ editionId: id, audience }, EDITOR)).job?.id as string;
      // The worker's own role: its definer functions are all it has.
      await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }) });
      const chunks: Buffer[] = [];
      for await (const m of content().readProof({ editionId: id, jobId: job }, EDITOR)) if (m.part.case === 'chunk') chunks.push(Buffer.from(m.part.value));
      return (await inspect(Buffer.concat(chunks))).text;
    } finally {
      scratch.remove();
    }
  };

  beforeAll(async () => {
    api = await startApi('nwfl_freeze_snapshot');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    ed = await edition('2035-02');
    const image = (id: string) => ({ type: 'image' as const, fileId: id, alt: 'A made-up picture' });
    const file = (id: string) => ({ id, objectKey: `${id}.png`, audience: 'public' as const, mimeType: 'image/png', bytes: Buffer.from('made-up') });
    await publishItem(api.pool, { slug: 'snap-open', officeId: office, title: 'Open Piece', editionId: ed, body: { blocks: [paragraph(text(C.open)), image(picture.piece)] }, files: [file(picture.piece)] });
    await publishItem(api.pool, { slug: 'snap-members', officeId: office, title: 'Members Piece', visibility: 'members', editionId: ed, body: words(C.members) });
    // Made in another order than they print, and one drawing a picture: a pin or a picture paired by the wrong order shows.
    const page = async (slug: string, title: string, body: Parameters<typeof publishItem>[1]['body'], section: string, position: number, files?: ReturnType<typeof file>[]): Promise<string> => {
      const { itemId } = await publishItem(api.pool, { slug, kind: 'page', officeId: office, title, body, ...(files ? { files } : {}) });
      await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, $2, $3)`, [itemId, section, position]);
      return itemId;
    };
    await page('snap-a-back', 'A Back Page', words(C.back), 'back', 1);
    coverSecond = await page('snap-b-second', 'B Second Cover', words(C.coverSecond), 'cover', 2);
    await page('snap-c-first', 'C First Cover', { blocks: [paragraph(text(C.coverFirst)), image(picture.standing)] }, 'cover', 1, [file(picture.standing)]);
    await figures(ed);
    const check = await content().getFreezeCheck({ editionId: ed }, EDITOR);
    checked = { members: check.membersInputSha256, public: check.publicInputSha256 };
  }, 180_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  it('keeps no snapshot of a freeze refused as stale', async () => {
    await expect(content().freezeEdition({ editionId: ed, membersInputSha256: checked.members, publicInputSha256: 'a1'.repeat(32) }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });
    expect((await owner.query(`SELECT 1 FROM edition_snapshot WHERE edition_id = $1`, [ed])).rowCount).toBe(0);
  });

  it('keeps, per copy, exactly the text whose sha256 the Editor checked and the edition stores', async () => {
    await freezeChecked(content(), ed, EDITOR);
    const { rows } = await owner.query<{ members: Buffer; public: Buffer }>(`SELECT frozen_members_input_sha256 AS members, frozen_public_input_sha256 AS public FROM edition WHERE id = $1`, [ed]);
    for (const copy of COPIES) {
      const kept = await snapshot(copy);
      const sha = createHash('sha256').update(kept.raw).digest('hex');
      expect(sha, `${copy}: the edition's hash`).toBe(rows[0]?.[copy].toString('hex'));
      expect(sha, `${copy}: the snapshot's own`).toBe(kept.input_sha256.toString('hex'));
      expect(sha, `${copy}: what the Editor checked`).toBe(checked[copy]);
      // Read back and written again, it is still that text: what R5b renders hashes to it too.
      expect(JSON.stringify(kept.input), copy).toBe(kept.raw);
      for (const shown of [C.open, C.coverFirst, C.coverSecond, C.back]) expect(kept.raw, `${copy} ${shown}`).toContain(shown);
    }
    const [members, pub] = [await snapshot('members'), await snapshot('public')];
    expect(members.raw).toContain(C.members);
    expect(members.input.treasurer).toMatchObject({ period: C.treasurerPeriod, endingCents: 140000 });
    expect(members.input.membership).toMatchObject({ period: C.membershipPeriod, total: 1234 });
    for (const hidden of [C.members, C.treasurerPeriod, C.membershipPeriod]) expect(pub.raw, hidden).not.toContain(hidden);
  });

  it('pins each box to the version it prints, in the input’s order, and names each box’s own pictures', async () => {
    for (const copy of COPIES) {
      const { input, pins } = await snapshot(copy);
      const titles = async (list: Pins['pieces']): Promise<string[]> => {
        const { rows } = await owner.query<{ id: string; title: string }>(`SELECT id, title FROM content_version WHERE id = ANY($1)`, [list.map((pin) => pin.version)]);
        return list.map((pin) => rows.find((row) => row.id === pin.version)?.title ?? '');
      };
      expect(await titles(pins.pieces), copy).toEqual(input.pieces.map((piece) => piece.title));
      expect(await titles(pins.standing), copy).toEqual(['C First Cover', 'B Second Cover', 'A Back Page']);
      expect(input.standing.map((box) => [C.coverFirst, C.coverSecond, C.back].find((c) => JSON.stringify(box).includes(c))), copy).toEqual([C.coverFirst, C.coverSecond, C.back]);
      expect(input.standing.map((box) => box.pictures), copy).toEqual([[picture.standing], [], []]);
      expect(input.pieces.find((piece) => piece.title === 'Open Piece')?.pictures, copy).toEqual([picture.piece]);
    }
  });

  it.skipIf(!HAVE_TYPST)('prints both figure tables in a frozen members proof, rendered as the worker, and neither in the public one', async () => {
    const members = await printed(ed, Audience.MEMBERS);
    for (const shown of [C.treasurerPeriod, '1,400.00', C.membershipPeriod, '1,234']) expect(members, shown).toContain(shown);
    const pub = await printed(ed, Audience.PUBLIC);
    expect(pub).toContain(C.open);
    for (const hidden of [C.treasurerPeriod, '1,400.00', C.membershipPeriod, '1,234', C.members]) expect(pub, hidden).not.toContain(hidden);
  }, 120_000);

  it('drops a standing page taken down since the freeze, and only that one, from both frozen proofs (A18)', async () => {
    await content().withdraw({ itemId: coverSecond }, ADMIN);
    for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
      const { input, warnings } = await proofInput(ed, audience);
      expect(input).not.toContain(C.coverSecond);
      for (const shown of [C.open, C.coverFirst, C.back]) expect(input, shown).toContain(shown);
      expect(warnings).toContainEqual(['dropped', 1]);
    }
  });

  it.skipIf(!HAVE_TYPST)('prints both figure tables in an open edition’s members proof (real Typst)', async () => {
    const open = await edition('2035-04');
    await figures(open);
    const members = await printed(open, Audience.MEMBERS);
    for (const shown of [C.treasurerPeriod, '1,400.00', C.membershipPeriod, '1,234']) expect(members, shown).toContain(shown);
    expect(await printed(open, Audience.PUBLIC)).not.toContain(C.treasurerPeriod);
  }, 120_000);

  it('names the front pages as empty in the public proof only, when the figures are all they hold', async () => {
    const bare = await edition('2035-08');
    await figures(bare);
    expect((await proofInput(bare, Audience.MEMBERS)).warnings).toContainEqual(['empty-section', 3]);
    expect((await proofInput(bare, Audience.PUBLIC)).warnings).toContainEqual(['empty-section', 4]);
  });

  it('gives the worker’s role no grant on the figures, table or column (A17)', async () => {
    const { rows } = await owner.query<{ name: string; any: boolean }>(
      `SELECT t AS name, has_table_privilege('nwfl_worker', t, 'SELECT, INSERT, UPDATE, DELETE') OR has_any_column_privilege('nwfl_worker', t, 'SELECT, INSERT, UPDATE') AS any
         FROM unnest(ARRAY['treasurer_report', 'membership_stats']) t`,
    );
    expect(rows).toEqual([
      { name: 'treasurer_report', any: false },
      { name: 'membership_stats', any: false },
    ]);
    for (const table of ['treasurer_report', 'membership_stats']) await expect(api.worker.query(`SELECT 1 FROM ${table}`), table).rejects.toMatchObject({ code: '42501' });
  });

  it('refuses a proof of more than 3 months in the freeze’s own words', async () => {
    const long = await edition('2035-06', '2035-06-30');
    for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
      await expect(content().buildProof({ editionId: long, audience }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: CALENDAR_TOO_LONG });
    }
  });
});
