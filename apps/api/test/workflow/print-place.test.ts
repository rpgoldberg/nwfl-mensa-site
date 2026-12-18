// COMPOSE C1-7: the layout page says where each piece WILL print, placed or not, and that is where the proof prints
// it. Over many random sets of pieces (kinds, published or waiting, placed in random sections and positions, some
// not placed at all, beside a page printed in every issue): GetEditionLayout's print place of each piece equals the
// place the proof's own input (the job BuildProof queued, as the renderer is given it) gives that piece, counted the
// way the template counts a section (every box in it, by position). Every name and value is made up.
import { type Client } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService, LayoutSection, PieceSize } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { live, url } from '../helpers/pg.js';

const PUB = as('pub-token');
const ADMIN = as('admin-token');
const EDITOR = as('editor-token');
const WEBMASTER = as('webmaster-token');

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
    // A page printed in every issue, on the cover at place 5: the cover's count includes it.
    const page = await piece(undefined, 'published', ContentKind.PAGE, 'Made-up standing page');
    const { standingToken } = await content.getEditionLayout({ editionId: await edition() }, EDITOR);
    await content.saveStandingPieces({ standingToken, places: [{ itemId: page, section: LayoutSection.COVER, position: 5, size: PieceSize.NORMAL }] }, EDITOR);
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

  async function piece(editionId: string | undefined, how: 'published' | 'ready', kind: ContentKind, title: string): Promise<string> {
    n += 1;
    const itemId = (await content.createItem({ kind, officeId: office, slug: `place-${n}`, title }, PUB)).item?.id as string;
    await content.saveDraft({ itemId, title, bodyMarkup: `Made-up text ${n}.` }, PUB);
    const hash = (await content.markReady({ itemId, ...(editionId ? { editionId } : {}), targets: { website: true, newsletter: editionId !== undefined, email: false } }, PUB)).item?.working
      ?.contentHash as Uint8Array;
    if (how === 'ready') return itemId;
    await content.approve({ itemId, contentHash: hash }, WEBMASTER);
    await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    return itemId;
  }

  it.each(Array.from({ length: 12 }, (_, i) => 1000 + i))('seed %i: every piece prints where the layout page says', async (seed) => {
    const rnd = random(seed);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const ed = await edition();
    const count = 2 + Math.floor(rnd() * 6);
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      // Titles that sort in no particular order against the kinds.
      ids.push(await piece(ed, rnd() < 0.7 ? 'published' : 'ready', pick(KINDS), `Made-up ${String.fromCharCode(65 + Math.floor(rnd() * 26))}${seed}-${i}`));
    }
    const used = new Set(['cover:5']);
    const places = ids.flatMap((itemId) => {
      if (rnd() < 0.45) return [];
      for (;;) {
        const section = pick(SECTIONS);
        const position = 1 + Math.floor(rnd() * 9);
        const key = `${SECTION_WORD[section]}:${position}`;
        if (used.has(key)) continue;
        used.add(key);
        return [{ itemId, section, position, size: PieceSize.NORMAL }];
      }
    });
    const { layoutToken } = await content.getEditionLayout({ editionId: ed }, EDITOR);
    await content.saveEditionLayout({ editionId: ed, layoutToken, places }, EDITOR);

    const layout = await content.getEditionLayout({ editionId: ed }, EDITOR);
    const job = (await content.buildProof({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).job?.id as string;
    // The app role never reads a job's input back (0040): the superuser does, as the worker's renderer is given it.
    const target = new URL(url as string);
    target.pathname = `/${(await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db}`;
    const owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    const { rows } = await owner.query<{ input: Parameters<typeof templateTurns>[0] }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job]).finally(() => owner.end());
    const printed = templateTurns(rows[0]!.input);

    expect(layout.pieces).toHaveLength(count);
    for (const p of layout.pieces) {
      const title = p.item?.working?.title || p.item?.live?.title || '';
      const want = printed.get(title);
      expect(want, `seed ${seed}: ${title} is in the proof`).toBeDefined();
      expect({ section: SECTION_WORD[p.printPlace?.section ?? 0], turn: p.printPlace?.turn }, `seed ${seed}: ${title}`).toEqual(want);
    }
  });
});
