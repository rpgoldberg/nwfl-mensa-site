// PR2a (NEWS-SITE-ISSUE): putting an issue together on the site. ListOpenEditions feeds the edition
// picker (whoever reads working items); GetEditionIssue is the Editor's or the Admin's view of one
// edition: its pieces in print order, the pieces still waiting for approval, the newsletter-ticked
// pieces in no edition, and the issue JSON built through the audience's lens (the one export build,
// newsletter/export.ts, that ExportEdition uses too). Each read is audited as export_read, and a read
// that cannot be audited is not given. FreezeEdition refuses an edition without its volume and issue
// (D4). Every value is made up.
import { type Client, Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind, EditionStatus } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { NewsletterService } from '../../src/gen/nwfl/mensa/v1/newsletter_pb.js';
import { type Api, as, insertId, linksCheckedOk, startApi } from '../helpers/api.js';
import { MIGRATOR, MIGRATOR_PW, live, urlFor } from '../helpers/pg.js';
import { freezeChecked } from '../helpers/content.js';
import { insertable, markPublished } from '../helpers/published.js';

const EDITOR = as('editor-token');
const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');
const PUB = as('pub-token');
const OFFICER = as('officer-token');
const WEBMASTER = as('webmaster-token');
const LONE_WEBMASTER = as('lone-webmaster-token');
const MEMBER = as('member-token');
const AGENT = as('agent-token');
const CANARY = 'canaryissuegate5521';

describe.skipIf(!live)('putting an issue together (PR2a)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let newsletter: Client<typeof NewsletterService>;
  let publications: string;
  let n = 0;
  const editions: Record<string, string> = {};
  const pieces: Record<string, string> = {};

  const edition = (slug: string, start: { year: number; month: number }, extra: Record<string, unknown> = {}) => ({
    slug,
    title: `Issue ${slug}`,
    kind: EditionKind.REGULAR,
    periodStart: { ...start, day: 1 },
    periodEnd: { ...start, day: 28 },
    ...extra,
  });

  /** A piece through the real workflow, as far as `until`. */
  const piece = async (
    slug: string,
    until: 'ready' | 'cleared' | 'published',
    options: { editionId?: string; newsletter?: boolean; markup?: string; kind?: ContentKind; title?: string; visibility?: ItemVisibility } = {},
  ): Promise<string> => {
    const title = options.title ?? slug;
    const itemId = (await content.createItem({ kind: options.kind ?? ContentKind.ARTICLE, officeId: publications, slug: `${slug}-${(n += 1)}`, title }, PUB)).item?.id as string;
    await content.saveDraft({ itemId, title, bodyMarkup: options.markup ?? `Text of ${slug}.`, visibility: options.visibility ?? ItemVisibility.PUBLIC }, PUB);
    const hash = (await content.markReady({ itemId, editionId: options.editionId ?? '', targets: { website: true, newsletter: options.newsletter ?? true, email: false } }, PUB)).item?.working
      ?.contentHash as Uint8Array;
    pieces[slug] = itemId;
    if (until === 'ready') return itemId;
    await linksCheckedOk(api);
    await content.approve({ itemId, contentHash: hash }, WEBMASTER);
    if (until === 'cleared') return itemId;
    await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    return itemId;
  };

  const exportRows = async (editionId: string) =>
    (
      await api.pool.query<{ actor_sub: string; payload: { audience: string } }>(
        `SELECT actor_sub, payload FROM audit_event WHERE action = 'export_read' AND subject_kind = 'edition' AND subject_id = $1 ORDER BY id`,
        [editionId],
      )
    ).rows;

  beforeAll(async () => {
    api = await startApi('nwfl_issue');
    content = api.client(ContentService);
    newsletter = api.client(NewsletterService);
    publications = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    // Open editions in each open status, out of order; a frozen and a published one, never listed.
    for (const [slug, status, month] of [
      ['2027-06', EditionStatus.DRAFTING, 6],
      ['2027-02', EditionStatus.COLLECTING, 2],
      ['2027-04', EditionStatus.PLANNING, 4],
    ] as const) {
      editions[slug] = (await content.saveEdition({ edition: edition(slug, { year: 2027, month }, { status, volume: 31, issueNumber: month / 2 }) }, ADMIN)).edition?.id as string;
    }
    for (const [slug, status, month] of [
      ['2026-10', 'proof', 10],
      ['2026-08', 'published', 8],
    ] as const) {
      editions[slug] = await insertId(
        api.pool,
        `INSERT INTO edition (slug, title, kind, period_start, period_end, status, volume, issue_number, frozen_at) VALUES ($1, $1, 'regular', $2, ($2::date + 27), $3, 30, 4, now()) RETURNING id`,
        [slug, `2026-${String(month).padStart(2, '0')}-01`, insertable(status)],
      );
      if (status === 'published') await markPublished(api.pool, editions[slug]);
    }
    const x = editions['2027-02'] as string;
    await piece('placed-report', 'published', { editionId: x, kind: ContentKind.PRESIDENT_REPORT, title: "President's report", markup: `Hello.\n\nThe code is :members[${CANARY}].` });
    await piece('placed-article', 'published', { editionId: x, title: 'An article' });
    await piece('website-only-in-x', 'published', { editionId: x, newsletter: false });
    await piece('waiting', 'ready', { editionId: x });
    await piece('approved-unpublished', 'cleared', { editionId: x });
    await piece('ticked-no-edition', 'ready');
    await piece('published-no-edition', 'published');
    await piece('website-only', 'ready', { newsletter: false });
    await piece('other-edition', 'ready', { editionId: editions['2027-04'] as string });
  });

  afterAll(async () => {
    await api?.close();
  });

  describe('ListOpenEditions (P1)', () => {
    it.each([
      ['an officer', OFFICER],
      ['the Publications Officer', PUB],
      ['the Editor', EDITOR],
      ['the Admin', ADMIN],
      ['the Admin alone', LONE_ADMIN],
      ['the Webmaster', WEBMASTER],
      ['the Webmaster alone', LONE_WEBMASTER],
    ])('gives %s the planning, collecting and drafting editions only, soonest first', async (_who, who) => {
      const { editions: open } = await content.listOpenEditions({}, who);
      expect(open.map((e) => [e.slug, e.status])).toEqual([
        ['2027-02', EditionStatus.COLLECTING],
        ['2027-04', EditionStatus.PLANNING],
        ['2027-06', EditionStatus.DRAFTING],
      ]);
      expect(open[0]).toMatchObject({ id: editions['2027-02'], title: 'Issue 2027-02', volume: 31, issueNumber: 1 });
    });

    it('refuses a member, the agent and anyone not signed in', async () => {
      await expect(content.listOpenEditions({}, MEMBER)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.listOpenEditions({}, AGENT)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.listOpenEditions({})).rejects.toMatchObject({ code: Code.Unauthenticated });
    });
  });

  describe('GetEditionIssue (P3, P4)', () => {
    it('admits the Editor and the Admin, and nobody else', async () => {
      const editionId = editions['2027-02'] as string;
      for (const who of [EDITOR, ADMIN]) {
        expect((await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, who)).edition?.id).toBe(editionId);
      }
      // The Admin without the members group reads as the public: the public issue, never the members one.
      expect((await content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, LONE_ADMIN)).edition?.id).toBe(editionId);
      await expect(content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, LONE_ADMIN)).rejects.toMatchObject({ code: Code.PermissionDenied });
      for (const who of [PUB, OFFICER, WEBMASTER, LONE_WEBMASTER, MEMBER]) {
        await expect(content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, who)).rejects.toMatchObject({ code: Code.PermissionDenied });
      }
      await expect(content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, AGENT)).rejects.toMatchObject({ code: Code.PermissionDenied });
      await expect(content.getEditionIssue({ editionId, audience: Audience.MEMBERS })).rejects.toMatchObject({ code: Code.Unauthenticated });
    });

    it('refuses no audience, an id that is not one, and an unknown edition', async () => {
      const editionId = editions['2027-02'] as string;
      await expect(content.getEditionIssue({ editionId, audience: Audience.UNSPECIFIED }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.getEditionIssue({ editionId: 'next', audience: Audience.MEMBERS }, EDITOR)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.getEditionIssue({ editionId: '6a1f0c8e-0000-4000-8000-000000000000', audience: Audience.MEMBERS }, EDITOR)).rejects.toMatchObject({
        code: Code.NotFound,
      });
    });

    it('lists the pieces in print order, those waiting for approval, and the ticked ones in no edition', async () => {
      const issue = await content.getEditionIssue({ editionId: editions['2027-02'] as string, audience: Audience.MEMBERS }, EDITOR);
      // Print order: the President's report first, then the articles.
      expect(issue.items.map((i) => i.itemId)).toEqual([pieces['placed-report'], pieces['placed-article']]);
      expect(issue.items.map((i) => [i.kind, i.title])).toEqual([
        [ContentKind.PRESIDENT_REPORT, "President's report"],
        [ContentKind.ARTICLE, 'An article'],
      ]);
      expect(issue.pinCount).toBe(2);
      expect(issue.pending.map((i) => i.id).sort()).toEqual([pieces['waiting'], pieces['approved-unpublished']].sort());
      expect(issue.unplaced.map((i) => i.id).sort()).toEqual([pieces['ticked-no-edition'], pieces['published-no-edition']].sort());
      const json = JSON.parse(issue.contentJson) as { audience: string; articles: Array<{ title: string }> };
      expect(json.audience).toBe('members');
      expect(issue.contractVersion).toBe('1');
    });

    it('builds the JSON through the audience lens: the public issue holds no members passage', async () => {
      const editionId = editions['2027-02'] as string;
      const members = await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, EDITOR);
      const pub = await content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, EDITOR);
      expect(members.contentJson).toContain(CANARY);
      expect(pub.contentJson).not.toContain(CANARY);
      expect(JSON.stringify(pub.items)).not.toContain(CANARY);
      expect((JSON.parse(pub.contentJson) as { audience: string }).audience).toBe('public');
    });

    it('gives the public a members piece as its public teaser only, never its members text (the public tree, not the full one)', async () => {
      const editionId = (await content.saveEdition({ edition: edition('2029-03', { year: 2029, month: 3 }, { status: EditionStatus.DRAFTING, volume: 33, issueNumber: 2 }) }, ADMIN)).edition
        ?.id as string;
      const secret = `${CANARY}members`;
      await piece('members-piece', 'published', { editionId, visibility: ItemVisibility.MEMBERS, title: 'For members', markup: `Members only: ${secret}.` });
      const members = await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, EDITOR);
      const pub = await content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, EDITOR);
      expect(members.contentJson).toContain(secret);
      expect(pub.contentJson).not.toContain(secret);
      for (const frozen of [false, true]) {
        if (frozen) await freezeChecked(content, editionId, EDITOR);
        const again = await content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, EDITOR);
        expect(again.contentJson, frozen ? 'frozen' : 'open').not.toContain(secret);
      }
    });

    it('gives the same JSON as ExportEdition, both audiences, open and frozen', async () => {
      const editionId = editions['2027-06'] as string;
      await piece('june-piece', 'published', { editionId, markup: `June.\n\n:members[${CANARY}]` });
      const same = async (): Promise<void> => {
        for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
          const site = await content.getEditionIssue({ editionId, audience }, EDITOR);
          const agent = await newsletter.exportEdition({ editionId, audience }, AGENT);
          expect(site.contentJson).toBe(agent.contentJson);
          expect(site.contractVersion).toBe(agent.contractVersion);
        }
      };
      await same();
      const frozen = await freezeChecked(content, editionId, EDITOR);
      expect(frozen.pinnedItems).toBe(1);
      await same();
      const issue = await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, ADMIN);
      expect(issue.edition?.status).toBe(EditionStatus.PROOF);
      expect(issue.pinCount).toBe(1);
      expect(issue.items.map((i) => i.itemId)).toEqual([pieces['june-piece']]);
    });

    it('records each read as one export_read row, with the audience and the reader', async () => {
      const editionId = editions['2027-04'] as string;
      expect(await exportRows(editionId)).toEqual([]);
      await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, EDITOR);
      expect(await exportRows(editionId)).toEqual([{ actor_sub: 'sub-editor', payload: { audience: 'members' } }]);
      await content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, ADMIN);
      expect(await exportRows(editionId)).toEqual([
        { actor_sub: 'sub-editor', payload: { audience: 'members' } },
        { actor_sub: 'sub-admin', payload: { audience: 'public' } },
      ]);
      // A refused read writes nothing.
      await expect(content.getEditionIssue({ editionId, audience: Audience.PUBLIC }, PUB)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect(await exportRows(editionId)).toHaveLength(2);
    });

    it('gives nothing when its audit row is refused', async () => {
      const editionId = editions['2027-04'] as string;
      const db = new URL(api.pool.options.connectionString as string).pathname.slice(1);
      const owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
      await owner.connect();
      try {
        await owner.query(`ALTER TABLE audit_event ADD CONSTRAINT test_no_issue_read CHECK (action <> 'export_read') NOT VALID`);
        await expect(content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, EDITOR)).rejects.toMatchObject({ code: Code.Internal });
      } finally {
        await owner.query(`ALTER TABLE audit_event DROP CONSTRAINT IF EXISTS test_no_issue_read`);
        await owner.end();
      }
      expect((await content.getEditionIssue({ editionId, audience: Audience.MEMBERS }, EDITOR)).edition?.id).toBe(editionId);
    });
  });

  describe('FreezeEdition needs the volume and the issue (P5, D4)', () => {
    it.each([
      ['no volume', { issueNumber: 3 }],
      ['no issue number', { volume: 31 }],
      ['neither', {}],
    ])('refuses an edition with %s: nothing pinned, the status unchanged', async (label, numbers) => {
      const slug = `2028-0${['no volume', 'no issue number', 'neither'].indexOf(label) + 1}`;
      const editionId = (await content.saveEdition({ edition: edition(slug, { year: 2028, month: 1 }, { status: EditionStatus.DRAFTING, ...numbers }) }, ADMIN)).edition?.id as string;
      await piece(`d4-${slug}`, 'published', { editionId });
      await expect(content.freezeEdition({ editionId }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: /volume and issue/ });
      const { rows } = await api.pool.query<{ status: string; frozen: boolean; pins: number }>(
        `SELECT e.status, e.frozen_at IS NOT NULL AS frozen, (SELECT count(*)::int FROM edition_item WHERE edition_id = e.id) AS pins FROM edition e WHERE e.id = $1`,
        [editionId],
      );
      expect(rows[0]).toEqual({ status: 'drafting', frozen: false, pins: 0 });
      // With both set it freezes.
      await content.saveEdition({ edition: { ...edition(slug, { year: 2028, month: 1 }, { status: EditionStatus.DRAFTING }), id: editionId, volume: 32, issueNumber: 1 } }, ADMIN);
      expect((await freezeChecked(content, editionId, EDITOR)).pinnedItems).toBe(1);
    });
  });
});
