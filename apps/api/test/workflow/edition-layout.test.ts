// NEWS-RENDER R2: the Editor's layout of an issue (GetEditionLayout, SaveEditionLayout), the pieces printed in every
// issue (SaveStandingPieces), and the freeze copying the layout into each pin (item 18). In order:
//   ACCESS    the Editor and the Admin only; any other role is refused, the signed-out are unauthenticated.
//   LAYOUT    the pieces picked for an open edition (published, ready or approved) come with their place or none;
//             a save replaces the layout whole, audited; a stale token, a frozen edition, a piece not picked for it,
//             a standing piece, or a bad place is refused, writing nothing.
//   STANDING  pages only, on the cover or the back, one per place; a stale token is refused.
//   FREEZE    the freeze copies each piece's place into its pin (none for an unplaced one), and pins each published
//             standing piece with its place; a frozen pin's layout then never changes (55000); the layout reads back
//             as frozen, with no token.
//   N1        the takedown (Withdraw) sets taken_down_at on the pin and nothing else.
// Every value is made up.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { MarkField, MarkSubjectKind, RedactionCategory, RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live, sqlstate } from '../helpers/pg.js';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
const PUB = as('pub-token');
const ADMIN = as('admin-token');
const EDITOR = as('editor-token');
const WEBMASTER = as('webmaster-token');
const TREASURER = as('treasurer-token');
const OFFICER = as('officer-token');
const MEMBER = as('member-token');
/** The Admin without the members group: reads at the public's audience. */
const LONE_ADMIN = as('lone-admin-token');
const GHOST = '6a1f0c8e-0000-4000-8000-000000000038';

const place = (itemId: string, section: LayoutSection, position: number, size = PieceSize.NORMAL) => ({ itemId, section, position, size });

describe.skipIf(!live)('the Editor\'s layout of an issue (NEWS-RENDER R2)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let publications: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_layout');
    content = api.client(ContentService);
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  const edition = async (numbered = true): Promise<string> => {
    n += 1;
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `2033-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year: 2033, month: 1, day: 1 },
            periodEnd: { year: 2033, month: 1, day: 28 },
            ...(numbered ? { volume: 42, issueNumber: n } : {}),
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  };

  /** A piece by the Publications Officer: published (or only ready) in the edition, of the kind given. */
  const piece = async (editionId: string | undefined, how: 'published' | 'ready' = 'published', kind = ContentKind.ARTICLE): Promise<string> => {
    n += 1;
    const itemId = (await content.createItem({ kind, officeId: publications, slug: `layout-${n}`, title: `Made-up piece ${n}` }, PUB)).item?.id as string;
    await content.saveDraft({ itemId, title: `Made-up piece ${n}`, bodyMarkup: `Made-up text ${n}.` }, PUB);
    const hash = (await content.markReady({ itemId, ...(editionId ? { editionId } : {}), targets: { website: true, newsletter: editionId !== undefined, email: false } }, PUB)).item?.working
      ?.contentHash as Uint8Array;
    if (how === 'ready') return itemId;
    await content.approve({ itemId, contentHash: hash }, WEBMASTER);
    await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    return itemId;
  };

  const layoutRows = async (editionId: string) =>
    (await api.pool.query<Record<string, unknown>>(`SELECT item_id, section, position, size FROM edition_layout WHERE edition_id = $1 ORDER BY section, position`, [editionId])).rows;
  const standingRows = async () => (await api.pool.query<Record<string, unknown>>(`SELECT item_id, section, position, size FROM standing_piece ORDER BY section, position`)).rows;

  describe('ACCESS', () => {
    it.each([
      ['the Treasurer', TREASURER],
      ['the Publications Officer', PUB],
      ['the Webmaster', WEBMASTER],
      ['an officer', OFFICER],
      ['a member', MEMBER],
    ])('refuses %s every layout call', async (_who, who) => {
      const ed = await edition();
      const { layoutToken, standingToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await expect(content.getEditionLayout({ editionId: ed }, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken, places: [] }, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.saveStandingPieces({ standingToken, places: [] }, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
    });

    it('refuses the signed-out as unauthenticated', async () => {
      const ed = await edition();
      await expect(content.getEditionLayout({ editionId: ed })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: 'x', places: [] })).rejects.toMatchObject({ code: Code.Unauthenticated });
      await expect(content.saveStandingPieces({ standingToken: 'x', places: [] })).rejects.toMatchObject({ code: Code.Unauthenticated });
    });

    it('admits the Editor and the Admin', async () => {
      const ed = await edition();
      for (const who of [EDITOR, ADMIN]) {
        const got = await content.getEditionLayout({ editionId: ed }, who);
        expect(got.edition?.id).toBe(ed);
        expect(got.layoutToken).not.toBe('');
        const saved = await content.saveEditionLayout({ editionId: ed, layoutToken: got.layoutToken, places: [] }, who);
        expect(saved.layout?.layoutToken).toBe(got.layoutToken);
      }
    });

    it('answers a bad id or an unknown edition plainly', async () => {
      await expect(content.getEditionLayout({ editionId: 'nope' }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.getEditionLayout({ editionId: GHOST }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content.saveEditionLayout({ editionId: GHOST, layoutToken: 'x', places: [] }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
    });
  });

  describe('LAYOUT', () => {
    it('lists the pieces picked for the edition, published or waiting, placed ones in print order, then the unplaced', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const b = await piece(ed);
      const waiting = await piece(ed, 'ready');
      await piece(await edition());
      await piece(undefined);
      const first = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(first.pieces.map((p) => p.item?.id).sort()).toEqual([a, b, waiting].sort());
      expect(first.pieces.every((p) => p.place === undefined)).toBe(true);

      const saved = await content.saveEditionLayout(
        { editionId: ed, layoutToken: first.layoutToken, places: [place(b, LayoutSection.FRONT, 1, PieceSize.LARGE), place(a, LayoutSection.ARTICLE, 2), place(waiting, LayoutSection.ARTICLE, 1, PieceSize.SMALL)] },
        EDITOR,
      );
      expect(saved.layout?.pieces.map((p) => [p.item?.id, p.place?.section, p.place?.position, p.place?.size])).toEqual([
        [b, LayoutSection.FRONT, 1, PieceSize.LARGE],
        [waiting, LayoutSection.ARTICLE, 1, PieceSize.SMALL],
        [a, LayoutSection.ARTICLE, 2, PieceSize.NORMAL],
      ]);
      expect(saved.layout?.layoutToken).not.toBe(first.layoutToken);
      expect(await layoutRows(ed)).toEqual([
        { item_id: waiting, section: 'article', position: 1, size: 'small' },
        { item_id: a, section: 'article', position: 2, size: 'normal' },
        { item_id: b, section: 'front', position: 1, size: 'large' },
      ]);
      const audit = await api.pool.query(`SELECT action, actor_sub, payload FROM audit_event WHERE subject_kind = 'edition' AND subject_id = $1 AND action = 'layout_save'`, [ed]);
      expect(audit.rows).toEqual([{ action: 'layout_save', actor_sub: 'sub-editor', payload: { placed: 3 } }]);

      // Whole: a piece left out loses its place.
      const again = await content.saveEditionLayout({ editionId: ed, layoutToken: saved.layout?.layoutToken as string, places: [place(a, LayoutSection.COLUMN, 1)] }, ADMIN);
      const pieces = again.layout?.pieces ?? [];
      expect(pieces.map((p) => [p.item?.id, p.place?.section])[0]).toEqual([a, LayoutSection.COLUMN]);
      expect(pieces.slice(1).map((p) => [p.item?.id, p.place]).sort()).toEqual([b, waiting].sort().map((id) => [id, undefined]));
      expect(await layoutRows(ed)).toEqual([{ item_id: a, section: 'column', position: 1, size: 'normal' }]);
    });

    it('refuses a stale token, writing nothing (item 18)', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.FRONT, 1)] }, ADMIN);
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.END, 3)] }, EDITOR)).rejects.toMatchObject({
        code: Code.Aborted,
        rawMessage: 'The layout was changed by someone else since you opened it. Nothing was saved: open it again.',
      });
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: '', places: [place(a, LayoutSection.END, 3)] }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });
      expect(await layoutRows(ed)).toEqual([{ item_id: a, section: 'front', position: 1, size: 'normal' }]);
    });

    it('refuses any write once the edition is frozen, writing nothing (item 18)', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.freezeEdition({ editionId: ed }, EDITOR);
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.FRONT, 1)] }, EDITOR)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'This issue is frozen for print: its layout cannot be changed now.',
      });
      expect(await layoutRows(ed)).toEqual([]);
    });

    it.each([
      ['no section', () => LayoutSection.UNSPECIFIED, 1, 'Choose a section for every piece.'],
      ['the back (standing pieces only)', () => LayoutSection.BACK, 1, 'The back holds only the pieces printed in every issue.'],
      ['position 0', () => LayoutSection.FRONT, 0, 'A position is a number from 1 to 999.'],
      ['position 1000', () => LayoutSection.FRONT, 1000, 'A position is a number from 1 to 999.'],
      ['an unknown section number', () => 77 as LayoutSection, 1, 'Choose a section for every piece.'],
    ])('refuses a place with %s', async (_why, section, position, message) => {
      const ed = await edition();
      const a = await piece(ed);
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(a, section(), position)] }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: message });
      expect(await layoutRows(ed)).toEqual([]);
    });

    it('refuses an unknown size, a piece twice, two pieces in one place, and more than 500 places', async () => {
      const ed = await edition();
      const [a, b] = [await piece(ed), await piece(ed)];
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      const save = (places: ReturnType<typeof place>[]) => content.saveEditionLayout({ editionId: ed, layoutToken, places }, EDITOR);
      await expect(save([place(a, LayoutSection.FRONT, 1, 9 as PieceSize)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Choose a size for every piece.' });
      await expect(save([place(a, LayoutSection.FRONT, 1), place(a, LayoutSection.END, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'A piece is placed twice.' });
      await expect(save([place(a, LayoutSection.FRONT, 1), place(b, LayoutSection.FRONT, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Two pieces are in the same place.' });
      await expect(save(Array.from({ length: 501 }, (_, i) => place(a, LayoutSection.FRONT, (i % 999) + 1)))).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(save([place('not-an-id', LayoutSection.FRONT, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument });
      expect(await layoutRows(ed)).toEqual([]);
    });

    it('refuses a piece that is not picked for this edition, or is printed in every issue', async () => {
      const ed = await edition();
      const other = await piece(await edition());
      const loose = await piece(undefined);
      const page = await piece(undefined, 'published', ContentKind.PAGE);
      const { standingToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveStandingPieces({ standingToken, places: [place(page, LayoutSection.COVER, 1)] }, EDITOR);
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      for (const id of [other, loose, GHOST]) {
        await expect(content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(id, LayoutSection.FRONT, 1)] }, EDITOR)).rejects.toMatchObject({
          code: Code.FailedPrecondition,
          rawMessage: 'A piece in the layout is not picked for this issue. Open the layout again.',
        });
      }
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(page, LayoutSection.FRONT, 1)] }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await layoutRows(ed)).toEqual([]);
      await content.saveStandingPieces({ standingToken: (await content.getEditionLayout({ editionId: ed }, EDITOR)).standingToken, places: [] }, EDITOR);
    });
  });

  describe('WITHHELD: a save never drops places its caller cannot see', () => {
    const hide = (itemId: string) =>
      api
        .client(RedactionPolicyService)
        .addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: itemId, field: MarkField.UNSPECIFIED, quote: '', category: RedactionCategory.MEMBER_PHONE }, OFFICER);

    it('refuses the layout save of someone the lens withholds a picked piece from, writing nothing', async () => {
      const ed = await edition();
      const [a, b] = [await piece(ed), await piece(ed)];
      await hide(b);
      const seen = await content.getEditionLayout({ editionId: ed }, LONE_ADMIN);
      expect(seen.pieces.map((p) => p.item?.id)).toEqual([a]);
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: seen.layoutToken, places: [place(a, LayoutSection.FRONT, 1)] }, LONE_ADMIN)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'Part of this issue is withheld from you; an officer who can see all of it must set its layout.',
      });
      expect(await layoutRows(ed)).toEqual([]);
      expect((await content.getEditionLayout({ editionId: ed }, EDITOR)).pieces).toHaveLength(2);
    });

    it('refuses the standing save of someone the lens withholds a standing piece from, writing nothing', async () => {
      const page = await piece(undefined, 'published', ContentKind.PAGE);
      const ed = await edition();
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      const saved = await content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(page, LayoutSection.BACK, 1)] }, EDITOR);
      await hide(page);
      const seen = await content.getEditionLayout({ editionId: ed }, LONE_ADMIN);
      expect(seen.standing).toEqual([]);
      expect(seen.standingToken).toBe(saved.standingToken);
      await expect(content.saveStandingPieces({ standingToken: seen.standingToken, places: [] }, LONE_ADMIN)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await standingRows()).toEqual([{ item_id: page, section: 'back', position: 1, size: 'normal' }]);
      await content.saveStandingPieces({ standingToken: saved.standingToken, places: [] }, EDITOR);
    });
  });

  describe('STANDING', () => {
    it('keeps pages on the cover or the back, in order, replacing the list whole, audited; lists the pages not yet standing', async () => {
      const ed = await edition();
      const [p1, p2, p3] = [await piece(undefined, 'published', ContentKind.PAGE), await piece(undefined, 'published', ContentKind.PAGE), await piece(undefined, 'ready', ContentKind.PAGE)];
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(opened.pageItems.map((i) => i.id)).toEqual(expect.arrayContaining([p1, p2]));
      expect(opened.pageItems.map((i) => i.id)).not.toContain(p3);
      const saved = await content.saveStandingPieces(
        { standingToken: opened.standingToken, places: [place(p2, LayoutSection.BACK, 1), place(p1, LayoutSection.COVER, 2, PieceSize.SMALL), place(p3, LayoutSection.COVER, 1)] },
        ADMIN,
      );
      expect(saved.standing.map((s) => [s.item?.id, s.place?.section, s.place?.position])).toEqual([
        [p3, LayoutSection.COVER, 1],
        [p1, LayoutSection.COVER, 2],
        [p2, LayoutSection.BACK, 1],
      ]);
      const after = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(after.pageItems.map((i) => i.id)).not.toContain(p1);
      expect(after.standing.map((s) => s.item?.id)).toEqual([p3, p1, p2]);
      await expect(content.saveStandingPieces({ standingToken: opened.standingToken, places: [] }, EDITOR)).rejects.toMatchObject({
        code: Code.Aborted,
        rawMessage: 'The pieces printed in every issue were changed by someone else since you opened them. Nothing was saved: open them again.',
      });
      const audit = async () =>
        (await api.pool.query<Record<string, unknown>>(`SELECT action, subject_kind, subject_id, payload FROM audit_event WHERE action LIKE 'standing_%' AND subject_id = ANY($1) ORDER BY id`, [[p1, p2, p3]])).rows;
      expect(await audit()).toEqual([
        { action: 'standing_add', subject_kind: 'content_item', subject_id: p2, payload: { section: 'back', position: 1, size: 'normal' } },
        { action: 'standing_add', subject_kind: 'content_item', subject_id: p1, payload: { section: 'cover', position: 2, size: 'small' } },
        { action: 'standing_add', subject_kind: 'content_item', subject_id: p3, payload: { section: 'cover', position: 1, size: 'normal' } },
      ]);
      const moved = await content.saveStandingPieces({ standingToken: saved.standingToken, places: [place(p2, LayoutSection.BACK, 1), place(p1, LayoutSection.BACK, 2, PieceSize.SMALL)] }, EDITOR);
      expect((await audit()).slice(3)).toEqual([
        { action: 'standing_move', subject_kind: 'content_item', subject_id: p1, payload: { section: 'back', position: 2, size: 'small' } },
        { action: 'standing_remove', subject_kind: 'content_item', subject_id: p3, payload: {} },
      ]);
      await content.saveStandingPieces({ standingToken: moved.standingToken, places: [] }, EDITOR);
      expect(await standingRows()).toEqual([]);
    });

    it('refuses a piece that is not a page, a section other than the cover or the back, a page twice, and two in one place', async () => {
      const article = await piece(undefined);
      const [p1, p2] = [await piece(undefined, 'published', ContentKind.PAGE), await piece(undefined, 'published', ContentKind.PAGE)];
      const { standingToken } = await content.getEditionLayout({ editionId: await edition() }, EDITOR);
      const save = (places: ReturnType<typeof place>[]) => content.saveStandingPieces({ standingToken, places }, EDITOR);
      await expect(save([place(article, LayoutSection.COVER, 1)])).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: 'Only a page can be printed in every issue.' });
      await expect(save([place(GHOST, LayoutSection.COVER, 1)])).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await expect(save([place(p1, LayoutSection.FRONT, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'A piece printed in every issue goes on the cover or the back.' });
      await expect(save([place(p1, LayoutSection.COVER, 1), place(p1, LayoutSection.BACK, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'A piece is placed twice.' });
      await expect(save([place(p1, LayoutSection.COVER, 1), place(p2, LayoutSection.COVER, 1)])).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: 'Two pieces are in the same place.' });
      expect(await standingRows()).toEqual([]);
    });
  });

  describe('FREEZE', () => {
    it('copies each piece\'s place into its pin, pins the published standing pieces with theirs, and reads back frozen (item 18)', async () => {
      const ed = await edition();
      const [a, b, unplaced] = [await piece(ed), await piece(ed), await piece(ed)];
      const [cover, back, draftPage] = [await piece(undefined, 'published', ContentKind.PAGE), await piece(undefined, 'published', ContentKind.PAGE), await piece(undefined, 'ready', ContentKind.PAGE)];
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.FRONT, 1, PieceSize.LARGE), place(b, LayoutSection.NOTES, 4, PieceSize.SMALL)] }, EDITOR);
      await content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(cover, LayoutSection.COVER, 1), place(back, LayoutSection.BACK, 2, PieceSize.SMALL), place(draftPage, LayoutSection.BACK, 3)] }, EDITOR);
      expect((await content.getEditionIssue({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).pinCount).toBe(5);

      const frozen = await content.freezeEdition({ editionId: ed }, EDITOR);
      expect(frozen.pinnedItems).toBe(5);
      const pins = await api.pool.query(`SELECT item_id, section, position, size FROM edition_item WHERE edition_id = $1 ORDER BY item_id`, [ed]);
      expect(pins.rows).toEqual(
        [
          { item_id: a, section: 'front', position: 1, size: 'large' },
          { item_id: b, section: 'notes', position: 4, size: 'small' },
          { item_id: unplaced, section: null, position: null, size: null },
          { item_id: cover, section: 'cover', position: 1, size: 'normal' },
          { item_id: back, section: 'back', position: 2, size: 'small' },
        ].sort((x, y) => (x.item_id < y.item_id ? -1 : 1)),
      );

      // The 12-10 next proof, through the app role: a frozen pin's layout update fails with 55000.
      const client = await api.pool.connect();
      try {
        expect(await sqlstate(client as never, `UPDATE edition_item SET section = 'end' WHERE edition_id = $1 AND item_id = $2`, [ed, a])).toBe('55000');
        expect(await sqlstate(client as never, `UPDATE edition_item SET position = 9, size = 'normal' WHERE edition_id = $1 AND item_id = $2`, [ed, b])).toBe('55000');
      } finally {
        client.release();
      }

      const read = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(read.layoutToken).toBe('');
      expect(read.pieces.map((p) => [p.item?.id, p.place?.section ?? 'none', p.place?.position ?? 0])).toEqual([
        [cover, LayoutSection.COVER, 1],
        [a, LayoutSection.FRONT, 1],
        [b, LayoutSection.NOTES, 4],
        [back, LayoutSection.BACK, 2],
        [unplaced, 'none', 0],
      ]);
      // A standing piece changed afterwards changes nothing in the frozen issue.
      await content.saveStandingPieces({ standingToken: read.standingToken, places: [] }, EDITOR);
      expect((await api.pool.query(`SELECT count(*)::int AS n FROM edition_item WHERE edition_id = $1`, [ed])).rows[0]).toEqual({ n: 5 });
    });

    it('pins a piece picked for the edition and standing once, with its standing place when the edition gives it none', async () => {
      const ed = await edition();
      const page = await piece(ed, 'published', ContentKind.PAGE);
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(page, LayoutSection.BACK, 1)] }, EDITOR);
      expect((await content.freezeEdition({ editionId: ed }, EDITOR)).pinnedItems).toBe(1);
      expect((await api.pool.query(`SELECT section FROM edition_item WHERE edition_id = $1`, [ed])).rows).toEqual([{ section: 'back' }]);
      const read = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveStandingPieces({ standingToken: read.standingToken, places: [] }, EDITOR);
    });
  });

  // FIX-R2-1 (chal-r2/VERDICT.md): B-1 at each of its three layers, the challenger's surviving mutants (S-1), the
  // collision of a standing cover place with an edition's (S-3), and the frozen read of a taken-down pin (N-6).
  describe('FIX-R2-1', () => {
    /** A new live version of the piece, of this visibility and text (a page widened or tightened, as any can be). */
    const republish = async (itemId: string, title: string, words: string, visibility: ItemVisibility, editionId?: string): Promise<void> => {
      await content.saveDraft({ itemId, title, bodyMarkup: words, visibility }, PUB);
      const hash = (await content.markReady({ itemId, ...(editionId ? { editionId } : {}), targets: { website: true, newsletter: editionId !== undefined, email: false } }, PUB)).item?.working
        ?.contentHash as Uint8Array;
      await content.approve({ itemId, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    };
    /** A published page of this visibility, its text carrying `words`. */
    const page = async (visibility: ItemVisibility, words: string): Promise<string> => {
      n += 1;
      const itemId = (await content.createItem({ kind: ContentKind.PAGE, officeId: publications, slug: `fix-page-${n}`, title: `Made-up fix page ${n}` }, PUB)).item?.id as string;
      await republish(itemId, `Made-up fix page ${n}`, words, visibility);
      return itemId;
    };
    /** Made standing by the owner's hand, past SaveStandingPieces (the freeze's own filter is what is tested). */
    const forceStanding = (itemId: string, section: string, position: number) =>
      api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, $2, $3)`, [itemId, section, position]);
    const clearStanding = () => api.pool.query(`DELETE FROM standing_piece`);

    it('B-1 layer 1: the freeze never pins an officers-only standing page, nor counts it', async () => {
      const ed = await edition();
      const officers = await page(ItemVisibility.OFFICERS, 'FIXOFFICERSONE officers-only words.');
      await forceStanding(officers, 'back', 7);
      try {
        expect((await content.getEditionIssue({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).pinCount).toBe(0);
        expect((await content.freezeEdition({ editionId: ed }, EDITOR)).pinnedItems).toBe(0);
        expect((await api.pool.query(`SELECT item_id FROM edition_item WHERE edition_id = $1`, [ed])).rows).toEqual([]);
      } finally {
        await clearStanding();
      }
    });

    it('B-1 layer 2: SaveStandingPieces refuses an officers-only, a taken-down or a withheld page, and the list offers none of them', async () => {
      const ed = await edition();
      const officers = await page(ItemVisibility.OFFICERS, 'FIXOFFICERSTWO officers-only words.');
      const down = await page(ItemVisibility.PUBLIC, 'Made-up words.');
      await content.withdraw({ itemId: down }, PUB);
      const hidden = await page(ItemVisibility.PUBLIC, 'Made-up words.');
      await api
        .client(RedactionPolicyService)
        .addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: hidden, field: MarkField.UNSPECIFIED, quote: '', category: RedactionCategory.MEMBER_PHONE }, OFFICER);
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(opened.pageItems.map((i) => i.id)).not.toContain(officers);
      expect(opened.pageItems.map((i) => i.id)).not.toContain(down);
      expect((await content.getEditionLayout({ editionId: ed }, LONE_ADMIN)).pageItems.map((i) => i.id)).not.toContain(hidden);
      await expect(content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(officers, LayoutSection.BACK, 1)] }, EDITOR)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'An officers-only page is never printed in the newsletter.',
      });
      await expect(content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(down, LayoutSection.BACK, 1)] }, EDITOR)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'A page that was taken down cannot be printed in every issue.',
      });
      // N-5: the caller's view of the NAMED page, not only of the rows already standing.
      await expect(content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(hidden, LayoutSection.BACK, 1)] }, LONE_ADMIN)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'A page withheld from you cannot be added; an officer who can see all of it must add it.',
      });
      expect(await standingRows()).toEqual([]);
    });

    it('B-1 layer 3: a pin whose PINNED version is officers-only stays out of both copies after the page is widened', async () => {
      const ed = await edition();
      const officers = await page(ItemVisibility.OFFICERS, 'FIXOFFICERSTHREE officers-only words.');
      // Pinned by hand while open, then frozen (the freeze itself would not pin it: layer 1).
      await api.pool.query(`INSERT INTO edition_item (edition_id, item_id, version_id, section, position, size) SELECT $1, id, live_version_id, 'back', 1, 'normal' FROM content_item WHERE id = $2`, [ed, officers]);
      await api.pool.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [ed]);
      await republish(officers, 'Made-up widened page', 'FIXMEMBERSNOW now for members.', ItemVisibility.MEMBERS);
      for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
        const issue = await content.getEditionIssue({ editionId: ed, audience }, EDITOR);
        expect(issue.contentJson, String(audience)).not.toContain('FIXOFFICERSTHREE');
        expect(issue.items.map((i) => i.itemId), String(audience)).not.toContain(officers);
      }
    });

    it('B-1 end to end (the challenger\'s probe): an officers-only page cannot be made standing, nor reach either copy once widened', async () => {
      const ed = await edition();
      const officers = await page(ItemVisibility.OFFICERS, 'FIXOFFICERSPROBE officers-only words.');
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      expect(opened.pageItems.some((i) => i.id === officers)).toBe(false);
      await expect(content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(officers, LayoutSection.BACK, 7)] }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      await content.freezeEdition({ editionId: ed }, EDITOR);
      const pins = (await api.pool.query(`SELECT v.visibility FROM edition_item ei JOIN content_version v ON v.id = ei.version_id WHERE ei.edition_id = $1`, [ed])).rows;
      expect(pins).toEqual([]);
      await republish(officers, 'Made-up widened probe', 'FIXMEMBERSPROBE now for members.', ItemVisibility.MEMBERS);
      for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
        expect((await content.getEditionIssue({ editionId: ed, audience }, EDITOR)).contentJson).not.toContain('FIXOFFICERSPROBE');
      }
    });

    it('S-1 (C1): a withdrawn standing page is never pinned', async () => {
      const ed = await edition();
      const down = await page(ItemVisibility.PUBLIC, 'Made-up words.');
      await forceStanding(down, 'cover', 4);
      await content.withdraw({ itemId: down }, PUB);
      try {
        expect((await content.freezeEdition({ editionId: ed }, EDITOR)).pinnedItems).toBe(0);
      } finally {
        await clearStanding();
      }
    });

    it('S-1 (C2): the edition\'s own place beats the standing place', async () => {
      const ed = await edition();
      const both = await piece(ed, 'published', ContentKind.PAGE);
      await forceStanding(both, 'back', 3);
      try {
        const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
        await content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(both, LayoutSection.FRONT, 2, PieceSize.LARGE)] }, EDITOR);
        await content.freezeEdition({ editionId: ed }, EDITOR);
        expect((await api.pool.query(`SELECT section, position, size FROM edition_item WHERE edition_id = $1`, [ed])).rows).toEqual([{ section: 'front', position: 2, size: 'large' }]);
      } finally {
        await clearStanding();
      }
    });

    it('S-1 (C5): the freeze reads its own edition\'s layout, never another\'s (a piece picked for two editions)', async () => {
      const [x, y] = [await edition(), await edition()];
      const a = await piece(x);
      await content.saveDraft({ itemId: a, title: 'Made-up next version', bodyMarkup: 'Made-up next text.' }, PUB);
      await content.markReady({ itemId: a, editionId: y, targets: { website: true, newsletter: true, email: false } }, PUB);
      await content.saveEditionLayout({ editionId: y, layoutToken: (await content.getEditionLayout({ editionId: y }, EDITOR)).layoutToken, places: [place(a, LayoutSection.END, 9)] }, EDITOR);
      await content.saveEditionLayout({ editionId: x, layoutToken: (await content.getEditionLayout({ editionId: x }, EDITOR)).layoutToken, places: [place(a, LayoutSection.FRONT, 1)] }, EDITOR);
      expect((await content.freezeEdition({ editionId: x }, EDITOR)).pinnedItems).toBe(1);
      expect((await api.pool.query(`SELECT section, position FROM edition_item WHERE edition_id = $1 AND item_id = $2`, [x, a])).rows).toEqual([{ section: 'front', position: 1 }]);
    });

    it('S-1 (C4): a layout save waits for the edition\'s row lock, then sees the freeze and saves nothing', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      const holder = await api.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE`, [ed]);
        let settled = false;
        const save = content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(a, LayoutSection.FRONT, 1)] }, EDITOR).finally(() => {
          settled = true;
        });
        save.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(settled, 'the save went ahead of the edition row lock').toBe(false);
        await holder.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [ed]);
        await holder.query('COMMIT');
        await expect(save).rejects.toMatchObject({ code: Code.FailedPrecondition });
      } finally {
        holder.release();
      }
      expect(await layoutRows(ed)).toEqual([]);
    });

    it('S-1 (C3): a standing save behind another\'s change is refused as stale (Aborted), never as a clash', async () => {
      const ed = await edition();
      const [p1, p2] = [await page(ItemVisibility.PUBLIC, 'Made-up words.'), await page(ItemVisibility.PUBLIC, 'Made-up words.')];
      const { standingToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      const holder = await api.pool.connect();
      try {
        await holder.query('BEGIN');
        await holder.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 1)`, [p1]);
        const save = content.saveStandingPieces({ standingToken, places: [place(p2, LayoutSection.BACK, 1)] }, EDITOR);
        save.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await holder.query('COMMIT');
        await expect(save).rejects.toMatchObject({ code: Code.Aborted });
      } finally {
        holder.release();
        await clearStanding();
      }
    });

    it('S-3: a cover place held by a standing piece is refused in an issue\'s layout, and the other way round', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const p1 = await page(ItemVisibility.PUBLIC, 'Made-up words.');
      const opened = await content.getEditionLayout({ editionId: ed }, EDITOR);
      const st = await content.saveStandingPieces({ standingToken: opened.standingToken, places: [place(p1, LayoutSection.COVER, 1)] }, EDITOR);
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.COVER, 1)] }, EDITOR)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'Page 1 place 1 holds a piece printed in every issue. Choose another place on page 1.',
      });
      await content.saveEditionLayout({ editionId: ed, layoutToken: opened.layoutToken, places: [place(a, LayoutSection.COVER, 2)] }, EDITOR);
      await expect(content.saveStandingPieces({ standingToken: st.standingToken, places: [place(p1, LayoutSection.COVER, 2)] }, EDITOR)).rejects.toMatchObject({
        code: Code.FailedPrecondition,
        rawMessage: 'Page 1 place 2 is used in the layout of an issue not frozen yet. Choose another place on page 1.',
      });
      await content.saveStandingPieces({ standingToken: st.standingToken, places: [] }, EDITOR);
      await content.saveEditionLayout({ editionId: ed, layoutToken: (await content.getEditionLayout({ editionId: ed }, EDITOR)).layoutToken, places: [] }, EDITOR);
    });

    it('S-3: a tie at one place in a frozen issue (pins made by hand) reads back in item id order', async () => {
      const ed = await edition();
      const [a, b] = [await piece(ed), await piece(ed)];
      await api.pool.query(
        `INSERT INTO edition_item (edition_id, item_id, version_id, section, position, size) SELECT $1, id, live_version_id, 'cover', 1, 'normal' FROM content_item WHERE id = ANY($2)`,
        [ed, [a, b]],
      );
      await api.pool.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [ed]);
      expect((await content.getEditionLayout({ editionId: ed }, EDITOR)).pieces.map((p) => p.item?.id)).toEqual([a, b].sort());
    });

    it('N-6: the frozen layout leaves out a taken-down pin, as the issue does', async () => {
      const ed = await edition();
      const [a, b] = [await piece(ed), await piece(ed)];
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(a, LayoutSection.FRONT, 1), place(b, LayoutSection.FRONT, 2)] }, EDITOR);
      await content.freezeEdition({ editionId: ed }, EDITOR);
      await content.withdraw({ itemId: a }, PUB);
      expect((await content.getEditionLayout({ editionId: ed }, EDITOR)).pieces.map((p) => p.item?.id)).toEqual([b]);
    });
  });

  describe('N1: the takedown sets taken_down_at alone', () => {
    it('leaves every other column of a frozen pin as it was', async () => {
      const ed = await edition();
      const a = await piece(ed);
      const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
      await content.saveEditionLayout({ editionId: ed, layoutToken, places: [place(a, LayoutSection.COLUMN, 3, PieceSize.LARGE)] }, EDITOR);
      await content.freezeEdition({ editionId: ed }, EDITOR);
      const row = async () => (await api.pool.query(`SELECT * FROM edition_item WHERE edition_id = $1 AND item_id = $2`, [ed, a])).rows[0] as Record<string, unknown>;
      const before = await row();
      expect(before).toMatchObject({ section: 'column', position: 3, size: 'large', taken_down_at: null });
      await content.withdraw({ itemId: a }, PUB);
      const after = await row();
      expect(after['taken_down_at']).toBeInstanceOf(Date);
      expect({ ...after, taken_down_at: null }).toEqual(before);
    });

    it('is the one UPDATE of edition_item in the API, and it sets taken_down_at alone', () => {
      const files = (dir: string): string[] =>
        readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'gen' ? [] : files(path.join(dir, e.name))) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [path.join(dir, e.name)] : []));
      const updates = files(SRC).flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/UPDATE\s+edition_item\s+SET\s+([^`]*?)\s+WHERE/gi)].map((m) => `${path.relative(SRC, f)}: ${m[1]}`));
      expect(updates).toEqual(['content/workflow.ts: taken_down_at = now()']);
    });
  });
});
