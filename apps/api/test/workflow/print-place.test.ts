// COMPOSE C1-7: the layout page says where each piece WILL print, placed or not, and that is where the proof prints
// it. Over 120 random sets of pieces (none to seven; kinds; published or waiting, some sets only waiting; members-only
// or public; placed in random sections, positions and sizes, some not placed at all; the Treasurer's and membership
// tables in or not; beside two pages printed in every issue, on the cover and the back): for both copies (the Editor
// reads the members copy, the Admin outside the members group the public one), GetEditionLayout's print place of each
// piece equals the place the proof's own input of that copy (the job BuildProof queued, as the renderer is given it)
// gives it, counted the way the template counts a section (every box in it, by position), and every piece that proof
// prints is on the layout page. A layout that puts two pieces in one place, or a piece in a standing page's place,
// is refused and changes nothing. Every name and value is made up.
import { type Client } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, ItemVisibility, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import {
  MarkField,
  MarkSubjectKind,
  RedactionAction,
  RedactionAudience,
  RedactionCategory,
  RedactionPolicyService,
} from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { type Api, OFFICER, as, insertId, startApi } from '../helpers/api.js';
import { live, url } from '../helpers/pg.js';

const PUB = as('pub-token');
const ADMIN = as('admin-token');
const EDITOR = as('editor-token');
const WEBMASTER = as('webmaster-token');
const LONE_ADMIN = as('lone-admin-token');
const TREASURER = as('treasurer-token');
const MEMBERSHIP = as('approver-token');
const SEEDS = 120;

const SECTIONS = [LayoutSection.COVER, LayoutSection.FRONT, LayoutSection.COLUMN, LayoutSection.ARTICLE, LayoutSection.FLYER, LayoutSection.NOTES, LayoutSection.END, LayoutSection.FILLER];
const SECTION_WORD: Record<number, string> = {
  [LayoutSection.COVER]: 'cover',
  [LayoutSection.FRONT]: 'front',
  [LayoutSection.COLUMN]: 'column',
  [LayoutSection.ARTICLE]: 'article',
  [LayoutSection.FLYER]: 'flyer',
  [LayoutSection.NOTES]: 'notes',
  [LayoutSection.END]: 'end',
  [LayoutSection.FILLER]: 'filler',
  [LayoutSection.BACK]: 'back',
};
const KINDS = [ContentKind.ARTICLE, ContentKind.PRESIDENT_REPORT, ContentKind.ANNOUNCEMENT, ContentKind.MINUTES, ContentKind.DOCUMENT, ContentKind.TREASURER_SUMMARY];

/** A small seeded generator (mulberry32): the same rounds on every run, any failure replayable by its seed. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Entry {
  title: string;
  section: string;
  position: number;
}
/** The template's count (render/issue.typ `entries`): a section's pages, pieces and tables, by position, ties in that order. */
function templateTurns(input: { standing: Entry[]; pieces: Entry[]; treasurer: Entry | null; membership: Entry | null }): Map<string, { section: string; turn: number }> {
  const turns = new Map<string, { section: string; turn: number }>();
  const sections = new Set([...input.standing, ...input.pieces].map((entry) => entry.section));
  for (const section of sections) {
    const entries = [
      ...input.standing.filter((s) => s.section === section).map((s) => ({ title: '', position: s.position })),
      ...input.pieces.filter((p) => p.section === section).map((p) => ({ title: p.title, position: p.position })),
      ...[input.treasurer, input.membership].filter((t): t is Entry => t !== null && t.section === section).map((t) => ({ title: '', position: t.position })),
    ];
    const sorted = entries.map((entry, i) => ({ ...entry, i })).sort((a, b) => a.position - b.position || a.i - b.i);
    sorted.forEach((entry, at) => {
      if (entry.title !== '') turns.set(entry.title, { section, turn: at + 1 });
    });
  }
  return turns;
}

describe.skipIf(!live)('C1-7: the layout page shows where each piece will print, as the proof prints it', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let office: string;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_c1_place');
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    // Two pages printed in every issue, on the cover at place 5 and the back at place 2: their sections' counts include them.
    const page = await piece(undefined, 'published', ContentKind.PAGE, 'Made-up standing page');
    const back = await piece(undefined, 'published', ContentKind.PAGE, 'Made-up back page');
    const { standingToken } = await content.getEditionLayout({ editionId: await edition() }, EDITOR);
    await content.saveStandingPieces(
      {
        standingToken,
        places: [
          { itemId: page, section: LayoutSection.COVER, position: 5, size: PieceSize.NORMAL },
          { itemId: back, section: LayoutSection.BACK, position: 2, size: PieceSize.NORMAL },
        ],
      },
      EDITOR,
    );
  });

  afterAll(async () => {
    await api?.close();
  });

  async function edition(): Promise<string> {
    n += 1;
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `2034-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year: 2034, month: 1, day: 1 },
            periodEnd: { year: 2034, month: 1, day: 28 },
            volume: 7,
            issueNumber: n,
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  }

  async function piece(editionId: string | undefined, how: 'published' | 'ready', kind: ContentKind, title: string, visibility = ItemVisibility.PUBLIC): Promise<string> {
    n += 1;
    const itemId = (await content.createItem({ kind, officeId: office, slug: `place-${n}`, title }, PUB)).item?.id as string;
    await content.saveDraft({ itemId, title, visibility, bodyMarkup: `Made-up text ${n}.` }, PUB);
    const hash = (await content.markReady({ itemId, ...(editionId ? { editionId } : {}), targets: { website: true, newsletter: editionId !== undefined, email: false } }, PUB)).item?.working
      ?.contentHash as Uint8Array;
    if (how === 'ready') return itemId;
    await content.approve({ itemId, contentHash: hash }, WEBMASTER);
    await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    return itemId;
  }

  /** The proof's own input for one copy, read back as the superuser (the app role never reads a job's input: 0040). */
  async function proofInput(editionId: string, audience: Audience): Promise<Parameters<typeof templateTurns>[0]> {
    const job = (await content.buildProof({ editionId, audience }, EDITOR)).job?.id as string;
    const target = new URL(url as string);
    target.pathname = `/${(await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db}`;
    const owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    const { rows } = await owner.query<{ input: Parameters<typeof templateTurns>[0] }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job]).finally(() => owner.end());
    return rows[0]!.input;
  }

  it('a piece the public lens hides counts in the members copy only: each copy\'s page says its own place', async () => {
    // Runs first: the policy change below touches only a piece with a marked email, and no other test marks one.
    const policy = api.client(RedactionPolicyService);
    await policy.proposeRedactionChange({ audience: RedactionAudience.PUBLIC, category: RedactionCategory.MEMBER_EMAIL, action: RedactionAction.HIDE }, OFFICER);
    const ed = await edition();
    const hidden = await piece(ed, 'published', ContentKind.ARTICLE, 'Made-up hidden piece');
    const shown = await piece(ed, 'published', ContentKind.ARTICLE, 'Made-up shown piece');
    await policy.addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: hidden, field: MarkField.TITLE, quote: 'hidden', category: RedactionCategory.MEMBER_EMAIL }, OFFICER);
    const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
    await content.saveEditionLayout(
      {
        editionId: ed,
        layoutToken,
        places: [
          { itemId: hidden, section: LayoutSection.FRONT, position: 1, size: PieceSize.NORMAL },
          { itemId: shown, section: LayoutSection.FRONT, position: 2, size: PieceSize.NORMAL },
        ],
      },
      EDITOR,
    );
    const placeOf = async (who: typeof EDITOR) =>
      (await content.getEditionLayout({ editionId: ed }, who)).pieces.find((p) => p.item?.id === shown)?.printPlace?.turn;
    expect(templateTurns(await proofInput(ed, Audience.MEMBERS)).get('Made-up shown piece')).toEqual({ section: 'front', turn: 2 });
    expect(templateTurns(await proofInput(ed, Audience.PUBLIC)).get('Made-up shown piece')).toEqual({ section: 'front', turn: 1 });
    expect(await placeOf(EDITOR)).toBe(2);
    expect(await placeOf(LONE_ADMIN)).toBe(1);
  });

  it.each(Array.from({ length: SEEDS }, (_, i) => 1000 + i))('seed %i: every piece prints where the layout page says, in both copies', async (seed) => {
    const rnd = random(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const ed = await edition();
    const shape = rnd();
    const count = shape < 0.05 ? 0 : Math.floor(rnd() * 8);
    const onlyWaiting = shape > 0.95;
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      // Titles that sort in no particular order against the kinds.
      const title = `Made-up ${String.fromCharCode(65 + Math.floor(rnd() * 26))}${seed}-${i}`;
      ids.push(await piece(ed, onlyWaiting || rnd() < 0.3 ? 'ready' : 'published', pick(KINDS), title, rnd() < 0.35 ? ItemVisibility.MEMBERS : ItemVisibility.PUBLIC));
    }
    if (rnd() < 0.5) await content.saveTreasurerReport({ editionId: ed, report: { periodLabel: 'Made-up', beginningCents: 100n, depositsCents: 0n, checksCents: 0n, endingCents: 100n } }, TREASURER);
    if (rnd() < 0.5) await content.saveMembershipStats({ editionId: ed, stats: { periodLabel: 'Made-up', entered: 1, exited: 0, total: 9 } }, MEMBERSHIP);
    const used = new Set(['cover:5', 'back:2']);
    const places = ids.flatMap((itemId) => {
      if (rnd() < 0.4) return [];
      for (;;) {
        const section = pick(SECTIONS);
        const position = 1 + Math.floor(rnd() * 6);
        const key = `${SECTION_WORD[section]}:${position}`;
        if (used.has(key)) continue;
        used.add(key);
        return [{ itemId, section, position, size: pick([PieceSize.NORMAL, PieceSize.SMALL, PieceSize.LARGE]) }];
      }
    });
    const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
    // Colliding places: two pieces in one place, or a piece in the standing cover page's place. Refused; nothing saved.
    if (ids.length >= 2 && rnd() < 0.3) {
      const same = rnd() < 0.5;
      const clash = same
        ? [
            { itemId: ids[0] as string, section: LayoutSection.FRONT, position: 3, size: PieceSize.NORMAL },
            { itemId: ids[1] as string, section: LayoutSection.FRONT, position: 3, size: PieceSize.NORMAL },
          ]
        : [{ itemId: ids[0] as string, section: LayoutSection.COVER, position: 5, size: PieceSize.NORMAL }];
      await expect(content.saveEditionLayout({ editionId: ed, layoutToken, places: clash }, EDITOR), `seed ${seed}: a clash`).rejects.toMatchObject({
        code: same ? Code.InvalidArgument : Code.FailedPrecondition,
      });
    }
    await content.saveEditionLayout({ editionId: ed, layoutToken, places }, EDITOR);

    for (const [who, audience] of [
      [EDITOR, Audience.MEMBERS],
      [LONE_ADMIN, Audience.PUBLIC],
    ] as const) {
      const layout = await content.getEditionLayout({ editionId: ed }, who);
      const printed = templateTurns(await proofInput(ed, audience));
      expect(layout.pieces, `seed ${seed}`).toHaveLength(count);
      const titles = new Set<string>();
      for (const p of layout.pieces) {
        const title = p.item?.working?.title || p.item?.live?.title || '';
        titles.add(title);
        const got = p.printPlace === undefined ? undefined : { section: SECTION_WORD[p.printPlace.section], turn: p.printPlace.turn };
        expect(got, `seed ${seed} ${Audience[audience]}: ${title}`).toEqual(printed.get(title));
      }
      // The other way: every piece the proof prints is on the layout page (the "Minutes to come" placeholder is no piece).
      for (const title of printed.keys()) if (title !== 'Minutes') expect(titles.has(title), `seed ${seed} ${Audience[audience]}: ${title} printed`).toBe(true);
    }
  });
});
