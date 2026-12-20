// COMPOSE C2: the layout choices the Editor keeps for later issues, through the API. In order:
//   ACCESS    the Editor and the Admin only (C2-10).
//   PREVIEW   what a choice would do, in this issue and the next open one, and nothing written (C2-5); what is saved is
//             what was previewed: no token, or anything changed in between, saves nothing.
//   PLACE     only pieces with no place of their own, the office's choice before the kind's (C2-2, C2-3); the proof
//             prints what the preview showed; "Minutes to come" stands where the minutes would.
//   REMOVE    the order from before, exactly, with two choices in one section (C2-6).
//   FREEZE    the pins keep the choice each piece followed; no later save, change or removal reaches them (C2-7).
//   RACES     a save and a freeze, two saves, two removals: one clean winner (C2-8).
//   LEAKS     a piece hidden from the caller's copy is not in their preview; the audit holds fixed words.
// Every name and text is made up.
import { type Client, Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow, STALE_FREEZE } from '../../src/content/editions.js';
import { FROZEN_CHOICE, STALE_CHOICES, STALE_PREVIEW, WITHHELD_CHOICE } from '../../src/content/layout-preferences.js';
import { NO_SUCH_SPOT } from '../../src/content/preferences.js';
import { calendarSource } from '../../src/events/service.js';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ChoiceWhere, ContentKind, ContentService, type IssueOrder, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { MarkField, MarkSubjectKind, RedactionCategory, RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { frozenFingerprint } from '../../src/render/proof.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, paragraph, publishItem, signedOff, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const OFFICER = as('officer-token');
const LONE_ADMIN = as('lone-admin-token');
const GHOST = '6a1f0c8e-0000-4000-8000-000000000045';

interface Input {
  pieces: { title: string; section: string; position: number; size: string }[];
  standing: unknown[];
}
interface Asked {
  kind: ContentKind;
  officeId?: string;
  section: LayoutSection;
  size?: PieceSize;
  spot?: { where: ChoiceWhere; kind?: ContentKind; choiceId?: string };
}

describe.skipIf(!live)('COMPOSE C2: the choices the Editor keeps for later issues', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let owner: pg.Client;
  let secretary: string;
  let events: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_c2_pref');
    content = api.client(ContentService);
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    secretary = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('secretary', 'Secretary', 'elected') RETURNING id`);
    events = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('events', 'Events Officer', 'appointed') RETURNING id`);
  });
  afterEach(async () => {
    // Each test starts with no choice saved and no issue open.
    await api.pool.query(`DELETE FROM layout_preference`);
    await owner.query(`SET session_replication_role = replica`);
    await owner.query(`DELETE FROM edition_layout`);
    await owner.query(`UPDATE edition SET status = 'proof' WHERE status <> 'published'`);
    await owner.query(`SET session_replication_role = origin`);
  });
  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  const edition = async (): Promise<string> => {
    n += 1;
    const month = { year: 2030 + Math.floor(n / 12), month: (n % 12) + 1 };
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `${month.year}-${String(month.month).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { ...month, day: 1 },
            periodEnd: { ...month, day: 28 },
            volume: 9,
            issueNumber: n,
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  };
  const piece = async (editionId: string, kind: string, title: string, officeId = secretary, visibility: 'public' | 'members' = 'public'): Promise<string> => {
    n += 1;
    return (await publishItem(api.pool, { slug: `c2-${n}`, officeId, kind, title, visibility, body: { blocks: [paragraph(text(`Made-up text ${n}.`))] }, editionId })).itemId;
  };
  /** An issue with one of each usual front piece, two notices, a story and a paper. */
  const issue = async (): Promise<{ id: string; ids: Record<string, string> }> => {
    const id = await edition();
    const ids: Record<string, string> = {};
    for (const [name, kind, office] of [
      ['Report', 'president_report', secretary],
      ['Notice A', 'announcement', events],
      ['Notice B', 'announcement', secretary],
      ['Story', 'article', events],
      ['Paper', 'document', secretary],
      ['Minutes', 'minutes', secretary],
    ] as const) ids[name] = await piece(id, kind, name, office);
    return { id, ids };
  };
  const ask = (a: Asked) => ({ kind: a.kind, officeId: a.officeId ?? '', section: a.section, size: a.size ?? PieceSize.NORMAL, ...(a.spot === undefined ? {} : { spot: a.spot }) });
  const preview = (editionId: string, a: Asked, who = EDITOR) => content.previewLayoutPreference({ editionId, change: ask(a) }, who);
  const save = async (editionId: string, a: Asked, who = EDITOR) => {
    const { previewToken } = await preview(editionId, a, who);
    return (await content.saveLayoutPreference({ editionId, change: ask(a), previewToken }, who)).preference!;
  };
  const list = () => content.listLayoutPreferences({}, EDITOR);
  const remove = async (preferenceId: string) => content.removeLayoutPreference({ preferenceId, preferencesToken: (await list()).preferencesToken }, EDITOR);
  const rows = async () => (await api.pool.query<{ kind: string }>(`SELECT kind, office_id, section, rank, size FROM layout_preference ORDER BY section, rank`)).rows;
  const order = (pieces: IssueOrder['before'] | undefined, section: LayoutSection): string[] => (pieces ?? []).filter((p) => p.place?.section === section).map((p) => p.title);
  const inputOf = async (job: string): Promise<Input> =>
    (await owner.query<{ input: Input }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job])).rows[0]!.input;
  const proof = async (editionId: string, audience = Audience.MEMBERS, who = EDITOR) => inputOf((await content.buildProof({ editionId, audience }, who)).job?.id as string);
  /** A section of a proof, as it prints. */
  const printed = async (editionId: string, section: string, audience = Audience.MEMBERS, who = EDITOR): Promise<string[]> =>
    (await proof(editionId, audience, who)).pieces.filter((p) => p.section === section).sort((a, b) => a.position - b.position).map((p) => p.title);
  const NOTICES_LAST: Asked = { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.FRONT, spot: { where: ChoiceWhere.AFTER_KIND, kind: ContentKind.MINUTES } };
  const STORY_FIRST: Asked = { kind: ContentKind.ARTICLE, section: LayoutSection.FRONT, spot: { where: ChoiceWhere.FIRST } };

  describe('ACCESS (C2-10)', () => {
    it.each(['treasurer-token', 'pub-token', 'webmaster-token', 'officer-token', 'member-token'])('refuses %s each of the four', async (token) => {
      const id = await edition();
      const who = as(token);
      const { previewToken } = await preview(id, STORY_FIRST);
      const calls: (() => Promise<unknown>)[] = [
        () => content.listLayoutPreferences({}, who),
        () => preview(id, STORY_FIRST, who),
        () => content.saveLayoutPreference({ editionId: id, change: ask(STORY_FIRST), previewToken }, who),
        () => content.removeLayoutPreference({ preferenceId: GHOST, preferencesToken: '' }, who),
      ];
      for (const call of calls) await expect(call()).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(await rows()).toEqual([]);
    });

    it('refuses the signed-out, and lets the Admin save and remove', async () => {
      await expect(content.listLayoutPreferences({})).rejects.toMatchObject({ code: Code.Unauthenticated });
      const id = await edition();
      const saved = await save(id, STORY_FIRST, ADMIN);
      await content.removeLayoutPreference({ preferenceId: saved.id, preferencesToken: (await list()).preferencesToken }, ADMIN);
      expect(await rows()).toEqual([]);
    });
  });

  describe('PREVIEW, then save (C2-1, C2-5)', () => {
    it('shows this issue and the next open one, before and after, and writes nothing', async () => {
      const one = await issue();
      const next = await issue();
      await edition();
      const seen = await preview(one.id, NOTICES_LAST);
      for (const shown of [seen.thisIssue, seen.nextIssue]) {
        expect(order(shown?.before, LayoutSection.FRONT)).toEqual(['Report', 'Notice A', 'Notice B', 'Minutes']);
        expect(order(shown?.after, LayoutSection.FRONT)).toEqual(['Report', 'Minutes', 'Notice A', 'Notice B']);
        expect(shown?.after.map((p) => p.place?.turn)).toEqual([1, 2, 3, 4, 1, 1]);
      }
      expect([seen.thisIssue?.edition?.id, seen.nextIssue?.edition?.id]).toEqual([one.id, next.id]);
      expect(seen.preference).toMatchObject({ id: '', kind: ContentKind.ANNOUNCEMENT, officeId: '', section: LayoutSection.FRONT, size: PieceSize.NORMAL });
      expect(await rows()).toEqual([]);
      expect((await api.pool.query(`SELECT 1 FROM audit_event WHERE action LIKE 'layout_preference%' AND subject_id = $1`, [one.id])).rowCount).toBe(0);
      expect(await printed(one.id, 'front')).toEqual(['Report', 'Notice A', 'Notice B', 'Minutes']);
    });

    it('prints in both issues exactly what it showed, once saved; the layout page says the place is a saved choice', async () => {
      const one = await issue();
      const next = await issue();
      const seen = await preview(one.id, { ...NOTICES_LAST, size: PieceSize.SMALL });
      await content.saveLayoutPreference({ editionId: one.id, change: ask({ ...NOTICES_LAST, size: PieceSize.SMALL }), previewToken: seen.previewToken }, EDITOR);
      for (const [id, shown] of [[one.id, seen.thisIssue], [next.id, seen.nextIssue]] as const) {
        for (const [word, section] of [['front', LayoutSection.FRONT], ['article', LayoutSection.ARTICLE], ['end', LayoutSection.END]] as const) {
          expect(await printed(id, word)).toEqual(order(shown?.after, section));
        }
        expect((await proof(id)).pieces.filter((p) => p.size === 'small').map((p) => p.title).sort()).toEqual(['Notice A', 'Notice B']);
      }
      const layout = await content.getEditionLayout({ editionId: one.id }, EDITOR);
      for (const p of layout.pieces) {
        expect(p.place).toBeUndefined();
        expect(p.byChoice, p.item?.live?.title).toBe(p.item?.kind === ContentKind.ANNOUNCEMENT);
        expect(p.printPlace).toEqual(seen.thisIssue?.after.find((shown) => shown.itemId === p.item?.id)?.place);
      }
      expect((await api.pool.query(`SELECT 1 FROM edition_layout`)).rowCount).toBe(0);
    });

    it('has no next issue when no later one is open, and offers the places of the section', async () => {
      const one = await issue();
      const first = await save(one.id, STORY_FIRST);
      const seen = await preview(one.id, { kind: ContentKind.DOCUMENT, officeId: secretary, section: LayoutSection.FRONT });
      expect(seen.nextIssue).toBeUndefined();
      expect(seen.spots.map((s) => [s.where, s.kind, s.choiceId])).toEqual([
        [ChoiceWhere.FIRST, ContentKind.UNSPECIFIED, ''],
        [ChoiceWhere.AFTER_CHOICE, ContentKind.ARTICLE, first.id],
        [ChoiceWhere.AFTER_KIND, ContentKind.PRESIDENT_REPORT, ''],
        [ChoiceWhere.AFTER_KIND, ContentKind.ANNOUNCEMENT, ''],
        [ChoiceWhere.AFTER_KIND, ContentKind.TREASURER_SUMMARY, ''],
        [ChoiceWhere.AFTER_KIND, ContentKind.MINUTES, ''],
      ]);
      // None said: last in another section, the usual place in its own, and where it stands once saved.
      expect(seen.preference?.spot).toMatchObject({ where: ChoiceWhere.AFTER_KIND, kind: ContentKind.MINUTES });
      expect(seen.preference?.officeTitle).toBe('Secretary');
      expect((await preview(one.id, { kind: ContentKind.MINUTES, section: LayoutSection.FRONT })).preference?.spot?.where).toBe(ChoiceWhere.USUAL);
      expect((await preview(one.id, { kind: ContentKind.ARTICLE, section: LayoutSection.FRONT, size: PieceSize.LARGE })).preference).toMatchObject({ id: first.id, spot: { where: ChoiceWhere.FIRST } });
    });

    it('saves nothing without the preview\'s token, or with another choice\'s', async () => {
      const one = await issue();
      const other = (await preview(one.id, NOTICES_LAST)).previewToken;
      for (const previewToken of ['', 'made-up', other]) {
        await expect(content.saveLayoutPreference({ editionId: one.id, change: ask(STORY_FIRST), previewToken }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted, rawMessage: STALE_PREVIEW });
      }
      expect(await rows()).toEqual([]);
    });

    it('saves nothing when anything it showed changed in between', async () => {
      const one = await issue();
      const changes: [string, () => Promise<unknown>][] = [
        ['a piece published in this issue', () => piece(one.id, 'announcement', 'Notice C')],
        ['a later issue opened', () => issue()],
        ['a place given in this issue', async () => {
          const { layoutToken } = await content.getEditionLayout({ editionId: one.id }, EDITOR);
          await content.saveEditionLayout({ editionId: one.id, layoutToken, places: [{ itemId: one.ids['Report']!, section: LayoutSection.END, position: 1 }] }, EDITOR);
        }],
        ['another choice saved', () => save(one.id, NOTICES_LAST)],
        ['an office renamed', () => api.pool.query(`UPDATE office SET title = 'Recording Secretary' WHERE id = $1`, [secretary])],
      ];
      for (const [what, make] of changes) {
        const { previewToken } = await preview(one.id, STORY_FIRST);
        await make();
        await expect(content.saveLayoutPreference({ editionId: one.id, change: ask(STORY_FIRST), previewToken }, EDITOR), what).rejects.toMatchObject({ code: Code.Aborted, rawMessage: STALE_PREVIEW });
      }
      expect((await rows()).map((r) => r.kind)).toEqual(['announcement']);
      // Nothing changed since: the same preview saves.
      await save(one.id, STORY_FIRST);
      await api.pool.query(`UPDATE office SET title = 'Secretary' WHERE id = $1`, [secretary]);
    });

    it('refuses what is not a choice, and a frozen issue', async () => {
      const one = await issue();
      const bad: [Partial<Asked>, Code][] = [
        [{ kind: ContentKind.UNSPECIFIED }, Code.InvalidArgument],
        [{ officeId: GHOST }, Code.InvalidArgument],
        [{ section: LayoutSection.BACK }, Code.InvalidArgument],
        [{ section: LayoutSection.UNSPECIFIED }, Code.InvalidArgument],
        [{ size: PieceSize.UNSPECIFIED }, Code.InvalidArgument],
        [{ spot: { where: 99 as ChoiceWhere } }, Code.InvalidArgument],
        [{ spot: { where: ChoiceWhere.USUAL } }, Code.FailedPrecondition],
        [{ spot: { where: ChoiceWhere.AFTER_KIND } }, Code.FailedPrecondition],
        [{ spot: { where: ChoiceWhere.AFTER_CHOICE, choiceId: GHOST } }, Code.FailedPrecondition],
      ];
      for (const [part, code] of bad) await expect(preview(one.id, { ...STORY_FIRST, ...part }), JSON.stringify(part)).rejects.toMatchObject({ code });
      await expect(preview(one.id, { ...STORY_FIRST, spot: { where: ChoiceWhere.USUAL } })).rejects.toMatchObject({ rawMessage: NO_SUCH_SPOT });
      await expect(content.previewLayoutPreference({ editionId: one.id }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(preview('not-an-id', STORY_FIRST)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(preview(GHOST, STORY_FIRST)).rejects.toMatchObject({ code: Code.NotFound });
      await freezeChecked(content, one.id, EDITOR);
      await expect(preview(one.id, STORY_FIRST)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: FROZEN_CHOICE });
    });
  });

  describe('PLACE (C2-2, C2-3)', () => {
    it('leaves a piece with its own place where it is, and says how many do', async () => {
      const one = await issue();
      const { layoutToken } = await content.getEditionLayout({ editionId: one.id }, EDITOR);
      await content.saveEditionLayout({ editionId: one.id, layoutToken, places: [{ itemId: one.ids['Notice A']!, section: LayoutSection.COLUMN, position: 4 }] }, EDITOR);
      const asked: Asked = { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.NOTES };
      const seen = await preview(one.id, asked);
      expect(seen.thisIssue?.keepOwnPlace).toBe(1);
      await save(one.id, asked);
      expect([await printed(one.id, 'column'), await printed(one.id, 'notes')]).toEqual([['Notice A'], ['Notice B']]);
      // Its place taken away again, it follows the choice.
      const { layoutToken: token } = await content.getEditionLayout({ editionId: one.id }, EDITOR);
      await content.saveEditionLayout({ editionId: one.id, layoutToken: token, places: [] }, EDITOR);
      expect(await printed(one.id, 'notes')).toEqual(['Notice A', 'Notice B']);
    });

    it('follows the office\'s choice before the kind\'s, whatever the office is called and whoever holds it', async () => {
      const one = await issue();
      await save(one.id, { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.END });
      await save(one.id, { kind: ContentKind.ANNOUNCEMENT, officeId: events, section: LayoutSection.COLUMN, size: PieceSize.LARGE });
      const check = async () => expect([await printed(one.id, 'column'), await printed(one.id, 'end')]).toEqual([['Notice A'], ['Paper', 'Notice B']]);
      await check();
      await api.pool.query(`UPDATE office SET title = 'Programs Officer' WHERE id = $1`, [events]);
      try {
        await check();
        const { preferences } = await list();
        expect(preferences.map((p) => [p.section, p.officeTitle, p.size])).toEqual([
          [LayoutSection.COLUMN, 'Programs Officer', PieceSize.LARGE],
          [LayoutSection.END, '', PieceSize.NORMAL],
        ]);
      } finally {
        await api.pool.query(`UPDATE office SET title = 'Events Officer' WHERE id = $1`, [events]);
      }
    });

    it('puts a page chosen for page 1 after the standing page there, and leaves the standing page alone', async () => {
      const one = await edition();
      const standing = await piece(one, 'page', 'Standing page');
      await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'cover', 999)`, [standing]);
      try {
        await piece(one, 'page', 'A picked page');
        // Both print with no title there; the preview names them all the same.
        const seen = await preview(one, { kind: ContentKind.PAGE, section: LayoutSection.COVER });
        expect(order(seen.thisIssue?.after, LayoutSection.COVER)).toEqual(['Standing page', 'A picked page']);
        await save(one, { kind: ContentKind.PAGE, section: LayoutSection.COVER });
        const input = await proof(one);
        expect(input.standing).toMatchObject([{ section: 'cover', position: 999 }, { section: 'cover', position: 1000 }]);
        const layout = await content.getEditionLayout({ editionId: one }, EDITOR);
        expect(layout.standing.map((p) => [p.printPlace?.turn, p.byChoice])).toEqual([[1, false]]);
      } finally {
        await api.pool.query(`DELETE FROM standing_piece`);
      }
    });

    it('"Minutes to come" stands where the minutes will, and the tables stay last in the front section', async () => {
      const one = await edition();
      await piece(one, 'announcement', 'Notice');
      await save(one, { kind: ContentKind.MINUTES, officeId: secretary, section: LayoutSection.FRONT, spot: { where: ChoiceWhere.FIRST } });
      await content.saveMembershipStats({ editionId: one, stats: { periodLabel: 'Made-up', entered: 1, exited: 0, total: 9 } }, as('approver-token'));
      const input = (await proof(one)) as Input & { membership: { section: string; position: number } };
      expect(await printed(one, 'front')).toEqual(['Minutes', 'Notice']);
      expect(input.membership).toMatchObject({ section: 'front', position: 2001 });
      const seen = await preview(one, { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.FRONT });
      expect(seen.thisIssue?.before[0]).toMatchObject({ itemId: '', kind: ContentKind.MINUTES, place: { section: LayoutSection.FRONT, turn: 1 } });
      await piece(one, 'minutes', 'Made-up minutes');
      expect(await printed(one, 'front')).toEqual(['Made-up minutes', 'Notice']);
    });
  });

  describe('REMOVE (C2-6)', () => {
    it('gives back the earlier proof byte for byte, with two choices in one section, in either order', async () => {
      const one = await issue();
      const at = async () => JSON.stringify([await proof(one.id), await proof(one.id, Audience.PUBLIC)]);
      const none = await at();
      const notices = await save(one.id, NOTICES_LAST);
      const first = await at();
      const story = await save(one.id, { kind: ContentKind.ARTICLE, section: LayoutSection.FRONT, spot: { where: ChoiceWhere.AFTER_CHOICE, choiceId: notices.id } });
      expect(await printed(one.id, 'front')).toEqual(['Report', 'Minutes', 'Notice A', 'Notice B', 'Story']);
      await remove(story.id);
      expect(await at()).toBe(first);
      const again = await save(one.id, STORY_FIRST);
      await remove(notices.id);
      expect(await printed(one.id, 'front')).toEqual(['Story', 'Report', 'Notice A', 'Notice B', 'Minutes']);
      await remove(again.id);
      expect(await at()).toBe(none);
      expect(await rows()).toEqual([]);
    });

    it('refuses a stale list and a choice already gone, and removes nothing', async () => {
      const one = await issue();
      const saved = await save(one.id, STORY_FIRST);
      const { preferencesToken } = await list();
      await save(one.id, NOTICES_LAST);
      await expect(content.removeLayoutPreference({ preferenceId: saved.id, preferencesToken }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted, rawMessage: STALE_CHOICES });
      await expect(remove(GHOST)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(remove('not-an-id')).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(await rows()).toHaveLength(2);
    });
  });

  describe('FREEZE (C2-7)', () => {
    const stored = async (id: string) => ({
      edition: (await owner.query(`SELECT to_jsonb(e) AS row FROM edition e WHERE id = $1`, [id])).rows,
      pins: (await owner.query(`SELECT to_jsonb(i) AS row FROM edition_item i WHERE edition_id = $1 ORDER BY item_id`, [id])).rows,
      snapshot: (await owner.query<{ input: string }>(`SELECT audience, input::text AS input, encode(input_sha256, 'hex') AS sha FROM edition_snapshot WHERE edition_id = $1 ORDER BY audience`, [id])).rows,
      jobs: (await owner.query<{ audience: 'members' | 'public'; sha: string }>(`SELECT j.id, j.audience, encode(j.input_sha256, 'hex') AS sha, p.input::text AS input FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind = 'final' ORDER BY j.id`, [id])).rows,
    });

    it('keeps the order of the last proof, and no later change, save or removal alters the issue or its finals', async () => {
      const one = await issue();
      const notices = await save(one.id, NOTICES_LAST);
      await save(one.id, { kind: ContentKind.DOCUMENT, officeId: secretary, section: LayoutSection.FRONT, size: PieceSize.LARGE, spot: { where: ChoiceWhere.FIRST } });
      const last = [await proof(one.id), await proof(one.id, Audience.PUBLIC)];
      await freezeChecked(content, one.id, EDITOR);
      const pins = (await api.pool.query(`SELECT i.kind, p.section, p.choice_section, p.choice_rank, p.choice_size FROM edition_item p JOIN content_item i ON i.id = p.item_id WHERE p.edition_id = $1 AND p.choice_section IS NOT NULL ORDER BY i.kind`, [one.id])).rows;
      expect(pins).toEqual([
        { kind: 'announcement', section: null, choice_section: 'front', choice_rank: 7001, choice_size: 'normal' },
        { kind: 'announcement', section: null, choice_section: 'front', choice_rank: 7001, choice_size: 'normal' },
        { kind: 'document', section: null, choice_section: 'front', choice_rank: 1, choice_size: 'large' },
      ]);
      const was = await stored(one.id);
      expect(was.snapshot.map((s) => (JSON.parse(s.input) as { pieces: unknown }).pieces)).toEqual(last.map((input) => input.pieces));
      const row = async () => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [one.id])).rows[0]!;
      const calendar = calendarSource(api.pool, createStructuredLogger({ sink: () => {} }));
      const unchanged = async (what: string) => {
        expect(await stored(one.id), what).toEqual(was);
        for (const job of was.jobs) expect((await frozenFingerprint(api.pool, calendar, await row(), job.audience)).toString('hex'), what).toBe(job.sha);
        expect([await proof(one.id), await proof(one.id, Audience.PUBLIC)], what).toEqual(last);
        const layout = await content.getEditionLayout({ editionId: one.id }, EDITOR);
        expect(layout.pieces.filter((p) => p.byChoice), what).toHaveLength(3);
      };
      await unchanged('frozen');
      const later = await issue();
      await save(later.id, { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.END, size: PieceSize.SMALL });
      await unchanged('a choice changed');
      await save(later.id, STORY_FIRST);
      await unchanged('a choice added');
      await remove(notices.id);
      await unchanged('a choice removed');
      // Even built from the pins alone, with no snapshot to hold its places.
      await owner.query(`SET session_replication_role = replica`);
      await owner.query(`DELETE FROM edition_snapshot WHERE edition_id = $1`, [one.id]);
      await owner.query(`SET session_replication_role = origin`);
      expect([await proof(one.id), await proof(one.id, Audience.PUBLIC)]).toEqual(last);
    });

    it('a freeze checked or signed before a choice was saved is refused: check it again', async () => {
      const one = await issue();
      const { membersInputSha256, publicInputSha256 } = await content.getFreezeCheck({ editionId: one.id }, EDITOR);
      await signedOff(content, one.id, { membersInputSha256, publicInputSha256 }, EDITOR);
      await save(one.id, NOTICES_LAST);
      await expect(content.freezeEdition({ editionId: one.id, membersInputSha256, publicInputSha256 }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted, rawMessage: STALE_FREEZE });
      expect((await api.pool.query(`SELECT 1 FROM edition_item WHERE edition_id = $1`, [one.id])).rowCount).toBe(0);
    });
  });

  describe('RACES (C2-8)', () => {
    const waiting = async (count: number): Promise<void> => {
      for (;;) {
        // Inside a transaction Postgres keeps the list of connections from the first look: forget it, so a new one is seen.
        await owner.query(`SELECT pg_stat_clear_snapshot()`);
        const { rows: blocked } = await owner.query(`SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'`, [api.db]);
        if (blocked.length >= count) return;
      }
    };

    it.each(['the save', 'the freeze'])('a save and a freeze at once, %s first in line: one wins, and the other says why', async (first) => {
      const one = await issue();
      const { previewToken } = await preview(one.id, NOTICES_LAST);
      const pair = await content.getFreezeCheck({ editionId: one.id }, EDITOR);
      const hashes = { membersInputSha256: pair.membersInputSha256, publicInputSha256: pair.publicInputSha256 };
      await signedOff(content, one.id, hashes, EDITOR);
      const saving = () => content.saveLayoutPreference({ editionId: one.id, change: ask(NOTICES_LAST), previewToken }, EDITOR).then(() => 'saved', (error: { code: Code; rawMessage: string }) => error);
      const freezing = () => content.freezeEdition({ editionId: one.id, ...hashes }, EDITOR).then(() => 'frozen', (error: { code: Code; rawMessage: string }) => error);
      // Both wait on the issue's row, in a known order, then run.
      await owner.query('BEGIN');
      await owner.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [one.id]);
      const a = first === 'the save' ? saving() : freezing();
      await waiting(1);
      const b = first === 'the save' ? freezing() : saving();
      await waiting(2);
      await owner.query('COMMIT');
      const [won, lost] = await Promise.all([a, b]);
      const status = (await api.pool.query<{ status: string }>(`SELECT status FROM edition WHERE id = $1`, [one.id])).rows[0]!.status;
      if (first === 'the save') {
        expect([won, lost]).toMatchObject(['saved', { code: Code.Aborted, rawMessage: STALE_FREEZE }]);
        expect([status, (await rows()).length]).toEqual(['planning', 1]);
      } else {
        expect([won, lost]).toMatchObject(['frozen', { code: Code.FailedPrecondition, rawMessage: FROZEN_CHOICE }]);
        expect([status, (await rows()).length]).toEqual(['proof', 0]);
      }
    });

    it('the next issue changing twice, the second time while the save waits: the one checked is the one shown, or nothing is saved', async () => {
      const [one, between, shown] = [await edition(), await edition(), await edition()];
      const hidden = await piece(shown, 'announcement', 'A withheld notice', secretary, 'members');
      await api.client(RedactionPolicyService).addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: hidden, field: MarkField.UNSPECIFIED, quote: '', category: RedactionCategory.MEMBER_PHONE }, OFFICER);
      const after = `UPDATE edition b SET period_start = c.period_start + 1, period_end = c.period_end + 1 FROM edition c WHERE b.id = $1 AND c.id = $2`;
      const before = `UPDATE edition b SET period_start = c.period_start - 1, period_end = c.period_end - 1 FROM edition c WHERE b.id = $1 AND c.id = $2`;
      await owner.query(after, [between, shown]);
      const { previewToken, nextIssue } = await preview(one, NOTICES_LAST, LONE_ADMIN);
      expect(nextIssue?.edition?.id).toBe(shown);
      await owner.query(before, [between, shown]);
      // The save finds `between` next and waits for its row; by then `shown` is next again, as the preview said.
      await owner.query('BEGIN');
      await owner.query(after, [between, shown]);
      const saving = content.saveLayoutPreference({ editionId: one, change: ask(NOTICES_LAST), previewToken }, LONE_ADMIN).then(() => 'saved', (error: { code: Code; rawMessage: string }) => error);
      await waiting(1);
      await owner.query('COMMIT');
      expect(await saving).toMatchObject({ code: Code.Aborted, rawMessage: STALE_PREVIEW });
      expect(await rows()).toEqual([]);
    });

    it('two saves of the same preview, and two removals from the same list: one each', async () => {
      const one = await issue();
      const outcomes = async (calls: Promise<unknown>[]) => (await Promise.allSettled(calls)).map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as { code: Code }).code)).sort();
      const { previewToken } = await preview(one.id, NOTICES_LAST);
      const again = () => content.saveLayoutPreference({ editionId: one.id, change: ask(NOTICES_LAST), previewToken }, EDITOR);
      expect(await outcomes([again(), again()])).toEqual([Code.Aborted, 'ok']);
      expect(await rows()).toHaveLength(1);
      const { preferences, preferencesToken } = await list();
      const gone = () => content.removeLayoutPreference({ preferenceId: preferences[0]!.id, preferencesToken }, EDITOR);
      expect(await outcomes([gone(), gone()])).toEqual([Code.Aborted, 'ok']);
      expect(await rows()).toEqual([]);
    });
  });

  describe('LEAKS (C2-2, C2-10)', () => {
    it('shows the Admin outside the members group their copy only, and refuses their save while a piece is withheld from them', async () => {
      const one = await edition();
      await piece(one, 'announcement', 'Open notice');
      const members = await piece(one, 'announcement', 'A members-only notice', secretary, 'members');
      const asked: Asked = { kind: ContentKind.ANNOUNCEMENT, section: LayoutSection.END };
      const theirs = await preview(one, asked, LONE_ADMIN);
      const publicCopy = (await proof(one, Audience.PUBLIC, LONE_ADMIN)).pieces.map((p) => p.title);
      expect(theirs.thisIssue?.after.map((p) => p.title).sort()).toEqual([...publicCopy].sort());
      await api.client(RedactionPolicyService).addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: members, field: MarkField.UNSPECIFIED, quote: '', category: RedactionCategory.MEMBER_PHONE }, OFFICER);
      const withheld = await preview(one, asked, LONE_ADMIN);
      expect(withheld.thisIssue?.notShown).toBe(1);
      expect([...(withheld.thisIssue?.before ?? []), ...(withheld.thisIssue?.after ?? [])].map((p) => [p.itemId, p.title]).flat()).not.toContain(members);
      expect(JSON.stringify(withheld.thisIssue?.after.map((p) => p.title))).not.toContain('members-only');
      await expect(content.saveLayoutPreference({ editionId: one, change: ask(asked), previewToken: withheld.previewToken }, LONE_ADMIN)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: WITHHELD_CHOICE });
      expect(await rows()).toEqual([]);
      expect((await preview(one, asked)).thisIssue?.after).not.toHaveLength(0);
    });

    it('counts the pieces picked for the issue that the caller\'s copy does not print', async () => {
      const one = await edition();
      await piece(one, 'article', 'Story');
      await publishItem(api.pool, { slug: `c2-hidden-${(n += 1)}`, officeId: secretary, kind: 'article', title: 'Tightened', visibility: 'members', body: { blocks: [] }, editionId: one });
      const picked = (await content.getEditionLayout({ editionId: one }, LONE_ADMIN)).pieces;
      const seen = await preview(one, { kind: ContentKind.ARTICLE, section: LayoutSection.END }, LONE_ADMIN);
      expect(seen.thisIssue?.notShown).toBe(picked.filter((p) => p.printPlace === undefined).length);
    });

    it('audits each save and removal in fixed words: no title, no text, no name', async () => {
      const one = await issue();
      const saved = await save(one.id, { kind: ContentKind.ANNOUNCEMENT, officeId: events, section: LayoutSection.COLUMN, size: PieceSize.SMALL });
      await remove(saved.id);
      const audited = (await api.pool.query(`SELECT action, actor_sub, subject_kind, payload FROM audit_event WHERE subject_id = $1 ORDER BY id`, [saved.id])).rows;
      const payload = { kind: 'announcement', section: 'column', size: 'small', office: events };
      expect(audited).toEqual([
        { action: 'layout_preference_save', actor_sub: 'sub-editor', subject_kind: 'layout_preference', payload },
        { action: 'layout_preference_remove', actor_sub: 'sub-editor', subject_kind: 'layout_preference', payload },
      ]);
    });
  });
});
