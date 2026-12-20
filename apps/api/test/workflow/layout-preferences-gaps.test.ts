// COMPOSE C2: the saved choices beside a place set by hand, and behind a lock. In order:
//   - a piece placed by hand that a choice also covers is frozen at its own place alone (C2-3, C2-7);
//   - only the pieces a choice is for are counted as keeping their own place (C2-5);
//   - a save waits for a freeze of the next issue it shows, and then saves nothing (C2-8);
//   - two saves at once from issues that share nothing: the second was not shown the first, and saves nothing (C2-8).
// Every name and text is made up.
import { type Client, Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { STALE_PREVIEW } from '../../src/content/layout-preferences.js';
import { ChoiceWhere, ContentKind, ContentService, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, signedOff, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

const EDITOR = as('editor-token');
const NOTICES = { kind: ContentKind.ANNOUNCEMENT, officeId: '', section: LayoutSection.END, size: PieceSize.NORMAL, spot: { where: ChoiceWhere.FIRST } };
const STORIES = { ...NOTICES, kind: ContentKind.ARTICLE, section: LayoutSection.FRONT };

describe.skipIf(!live)('COMPOSE C2: saved choices, the gaps', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let owner: pg.Client;
  let office: string;
  let n = 0;
  const open: string[] = [];

  beforeAll(async () => {
    api = await startApi('nwfl_c2_gaps');
    content = api.client(ContentService);
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('secretary', 'Secretary', 'elected') RETURNING id`);
  });
  afterEach(async () => {
    await owner.query('ROLLBACK');
    await api.pool.query(`DELETE FROM layout_preference`);
    for (const id of open.splice(0)) await freezeChecked(content, id, EDITOR);
  });
  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  const issue = async (): Promise<{ id: string; notice: string }> => {
    n += 1;
    const month = { year: 2040 + Math.floor(n / 12), month: (n % 12) + 1 };
    const id = (
      await content.saveEdition(
        { edition: { slug: `${month.year}-${String(month.month).padStart(2, '0')}-xtra`, title: `Made-up issue ${n}`, kind: EditionKind.XTRA, periodStart: { ...month, day: 1 }, periodEnd: { ...month, day: 28 }, volume: 9, issueNumber: n } },
        EDITOR,
      )
    ).edition?.id as string;
    open.push(id);
    const piece = async (kind: string): Promise<string> =>
      (await publishItem(api.pool, { slug: `gap-${n}-${kind}`, officeId: office, kind, title: `Made-up ${kind}`, body: { blocks: [paragraph(text('Made-up text.'))] }, editionId: id })).itemId;
    await piece('article');
    return { id, notice: await piece('announcement') };
  };
  type Change = typeof NOTICES;
  const look = async (editionId: string, change: Change) => content.previewLayoutPreference({ editionId, change }, EDITOR);
  const save = (editionId: string, change: Change, previewToken: string) =>
    content.saveLayoutPreference({ editionId, change, previewToken }, EDITOR).then(() => 'saved', (error: { code: Code; rawMessage: string }) => error);
  const place = async (editionId: string, itemId: string): Promise<void> => {
    const { layoutToken } = await content.getEditionLayout({ editionId }, EDITOR);
    await content.saveEditionLayout({ editionId, layoutToken, places: [{ itemId, section: LayoutSection.COLUMN, position: 4 }] }, EDITOR);
  };
  const waiting = async (count: number): Promise<void> => {
    for (;;) {
      // Inside a transaction the list of connections is kept from the first look: forget it, so a new one is seen.
      await owner.query(`SELECT pg_stat_clear_snapshot()`);
      const { rows } = await owner.query(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`, [api.db]);
      if (rows.length >= count) return;
    }
  };

  it('freezes an issue with a piece placed by hand that a choice also covers: the pin keeps its own place alone', async () => {
    const one = await issue();
    await save(one.id, NOTICES, (await look(one.id, NOTICES)).previewToken);
    await place(one.id, one.notice);
    await freezeChecked(content, one.id, EDITOR);
    open.splice(0);
    const { rows } = await api.pool.query(`SELECT section, position, choice_section FROM edition_item WHERE edition_id = $1 AND item_id = $2`, [one.id, one.notice]);
    expect(rows).toEqual([{ section: 'column', position: 4, choice_section: null }]);
  });

  it('counts as keeping their own place only the pieces this choice is for', async () => {
    const one = await issue();
    const forOffice = { ...NOTICES, officeId: office };
    await save(one.id, forOffice, (await look(one.id, forOffice)).previewToken);
    await place(one.id, one.notice);
    expect((await look(one.id, forOffice)).thisIssue?.keepOwnPlace).toBe(1);
    expect((await look(one.id, NOTICES)).thisIssue?.keepOwnPlace).toBe(0);
  });

  it('a save waits for a freeze of the next issue it shows, and then saves nothing', async () => {
    const one = await issue();
    const next = await issue();
    const { previewToken } = await look(one.id, NOTICES);
    const check = await content.getFreezeCheck({ editionId: next.id }, EDITOR);
    const pair = { membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256 };
    await signedOff(content, next.id, pair, EDITOR);
    await owner.query('BEGIN');
    await owner.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [next.id]);
    const freezing = content.freezeEdition({ editionId: next.id, ...pair, printWithoutMinutes: true }, EDITOR);
    await waiting(1);
    const saving = save(one.id, NOTICES, previewToken);
    await waiting(2);
    await owner.query('COMMIT');
    await freezing;
    open.splice(open.indexOf(next.id), 1);
    expect(await saving).toMatchObject({ code: Code.Aborted, rawMessage: STALE_PREVIEW });
    expect((await api.pool.query(`SELECT 1 FROM layout_preference`)).rowCount).toBe(0);
  });

  it('two saves at once from issues that share nothing: the second was not shown the first, and saves nothing', async () => {
    const [a, , c] = [await issue(), await issue(), await issue(), await issue()];
    const [first, second] = [await look(a.id, NOTICES), await look(c.id, STORIES)];
    // The first stops at its audit row, its choice written but not committed.
    await owner.query('BEGIN');
    await owner.query(`LOCK TABLE audit_event IN EXCLUSIVE MODE`);
    const one = save(a.id, NOTICES, first.previewToken);
    await waiting(1);
    const two = save(c.id, STORIES, second.previewToken);
    await waiting(2);
    await owner.query('COMMIT');
    expect(await one).toBe('saved');
    expect(await two).toMatchObject({ code: Code.Aborted, rawMessage: STALE_PREVIEW });
    expect((await api.pool.query(`SELECT kind FROM layout_preference`)).rows).toEqual([{ kind: 'announcement' }]);
  });
});
