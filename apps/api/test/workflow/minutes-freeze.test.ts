// COMPOSE C1-5 and C1-6: an issue without its minutes. In order:
//   C1-5  PROOF   a proof of an open issue without minutes prints "Minutes to come" where they would go (the front
//                 section, after every other front piece, before the tables), in both copies, with a note; with
//                 minutes (waiting or in) it prints them instead. The sign-off copies, the freeze's snapshot, a proof
//                 of the frozen issue and its finals NEVER contain those words.
//   C1-6  FREEZE  without minutes in it (none, or only waiting ones), the freeze is refused unless the Editor sends the
//                 extra choice "print without minutes" (checked by the API, whatever the page sends); with minutes in
//                 it the choice changes nothing. A request from a page that cannot send the choice gets a plain
//                 refusal naming it. Minutes published between the check and the freeze make the freeze stale.
// Every name, text and amount is made up.
import { type Client, Code } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Audience } from '../../src/gen/nwfl/mensa/v1/common_pb.js';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { MINUTES_TO_COME } from '../../src/render/issue-input.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { signedOff } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

const ADMIN = as('admin-token');
const EDITOR = as('editor-token');
const TREASURER = as('treasurer-token');
const PUB = as('pub-token');
const WEBMASTER = as('webmaster-token');
const WORDS = 'Minutes to come';

interface Piece {
  title: string;
  section: string;
  position: number;
  tree: unknown;
}
interface Input {
  pieces: Piece[];
  treasurer: { section: string; position: number } | null;
}

describe.skipIf(!live)('COMPOSE C1-5 and C1-6: an issue without its minutes', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let office: string;
  let owner: pg.Client;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_c1_minutes');
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    // The app role never reads a job's input or the snapshot back (0040): the superuser does.
    const target = new URL(url as string);
    target.pathname = `/${(await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
  });

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  const edition = async (): Promise<string> => {
    n += 1;
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `2045-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year: 2045, month: 1, day: 1 },
            periodEnd: { year: 2045, month: 2, day: 28 },
            volume: 51,
            issueNumber: n,
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  };
  const piece = async (editionId: string, kind: ContentKind, how: 'published' | 'ready' = 'published'): Promise<string> => {
    n += 1;
    const title = `Made-up piece ${n}`;
    const itemId = (await content.createItem({ kind, officeId: office, slug: `c1-min-${n}`, title }, PUB)).item?.id as string;
    await content.saveDraft({ itemId, title, bodyMarkup: `Made-up text ${n}.` }, PUB);
    const hash = (await content.markReady({ itemId, editionId, targets: { website: true, newsletter: true, email: false } }, PUB)).item?.working?.contentHash as Uint8Array;
    if (how === 'published') {
      await content.approve({ itemId, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId, contentHash: hash }, WEBMASTER);
    }
    return itemId;
  };
  const proofInput = async (editionId: string, audience: Audience): Promise<Input> => {
    const job = (await content.buildProof({ editionId, audience }, EDITOR)).job?.id as string;
    return (await owner.query<{ input: Input }>(`SELECT input FROM render_payload WHERE job_id = $1`, [job])).rows[0]!.input;
  };
  /** Everything the site keeps of an issue's copies: every job's input and notes, and the freeze's snapshot. */
  const kept = async (editionId: string): Promise<string> =>
    JSON.stringify([
      (await owner.query(`SELECT j.kind, p.input, p.warnings FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind <> 'proof'`, [editionId])).rows,
      (await owner.query(`SELECT input FROM edition_snapshot WHERE edition_id = $1`, [editionId])).rows,
    ]);
  const pair = async (editionId: string) => {
    const check = await content.getFreezeCheck({ editionId }, EDITOR);
    return { membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256 };
  };
  const status = async (editionId: string): Promise<string> => (await api.pool.query<{ status: string }>(`SELECT status FROM edition WHERE id = $1`, [editionId])).rows[0]!.status;

  describe('C1-5: "Minutes to come" in a proof, never in a final', () => {
    it('a proof without minutes prints the words where the minutes go, in both copies, with a note', async () => {
      const ed = await edition();
      await piece(ed, ContentKind.PRESIDENT_REPORT);
      await piece(ed, ContentKind.ANNOUNCEMENT);
      await piece(ed, ContentKind.ARTICLE);
      await content.saveTreasurerReport({ editionId: ed, report: { periodLabel: 'Made-up', beginningCents: 100n, depositsCents: 0n, checksCents: 0n, endingCents: 100n } }, TREASURER);
      for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) {
        const input = await proofInput(ed, audience);
        const front = input.pieces.filter((p) => p.section === 'front').sort((a, b) => a.position - b.position);
        // Last in the front section, as minutes are (print order), and before the tables.
        expect(front.map((p) => p.title)).toEqual([expect.stringMatching(/^Made-up piece/), expect.stringMatching(/^Made-up piece/), 'Minutes']);
        expect(front[2]).toMatchObject({ tree: { blocks: [{ type: 'paragraph', children: [{ type: 'text', text: MINUTES_TO_COME }] }] } });
        if (input.treasurer !== null) expect(front[2]!.position).toBeLessThan(input.treasurer.position);
        expect(JSON.stringify(input).split(WORDS)).toHaveLength(2);
      }
      const job = (await content.buildProof({ editionId: ed, audience: Audience.MEMBERS }, EDITOR)).job;
      expect(job?.warnings.map((w) => w.code)).toContain('minutes-to-come');
    });

    it('a finished proof built while the issue had no minutes is never given as the frozen issue', async () => {
      const ed = await edition();
      await piece(ed, ContentKind.ARTICLE);
      const open = (await content.buildProof({ editionId: ed, audience: Audience.PUBLIC }, EDITOR)).job?.id as string;
      // As the worker leaves a finished proof (no renderer here).
      await owner.query(
        `WITH j AS (UPDATE render_job SET status = 'done', pages = 1, size_bytes = 8, sha256 = sha256(convert_to('%PDF-1.7', 'UTF8')), finished_at = now() WHERE id = $1 RETURNING id)
         UPDATE render_payload p SET pdf = convert_to('%PDF-1.7', 'UTF8') FROM j WHERE p.job_id = j.id`,
        [open],
      );
      const p = await pair(ed);
      await signedOff(content, ed, p, EDITOR);
      await content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: true }, EDITOR);
      expect((await content.getProof({ editionId: ed, jobId: open }, EDITOR)).job).toMatchObject({ outOfDate: true, kept: false });
    });

    it('a proof with minutes, waiting or in, prints them and not the words', async () => {
      const ed = await edition();
      const minutes = await piece(ed, ContentKind.MINUTES, 'ready');
      expect(JSON.stringify(await proofInput(ed, Audience.MEMBERS))).not.toContain(WORDS);
      const hash = (await content.getWorkingItem({ itemId: minutes }, PUB)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId: minutes, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId: minutes, contentHash: hash }, WEBMASTER);
      expect(JSON.stringify(await proofInput(ed, Audience.PUBLIC))).not.toContain(WORDS);
    });

    it('the sign-off copies, the snapshot, a frozen proof and the finals of an issue frozen without minutes never hold the words', async () => {
      const ed = await edition();
      await piece(ed, ContentKind.ARTICLE);
      await piece(ed, ContentKind.MINUTES, 'ready');
      expect(JSON.stringify(await proofInput(ed, Audience.MEMBERS))).not.toContain(WORDS);
      const p = await pair(ed);
      await signedOff(content, ed, p, EDITOR);
      await content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: true }, EDITOR);
      expect(await status(ed)).toBe('proof');
      for (const audience of [Audience.MEMBERS, Audience.PUBLIC]) expect(JSON.stringify(await proofInput(ed, audience))).not.toContain(WORDS);
      const all = await kept(ed);
      expect(all).toMatch(/"signoff"/);
      expect(all).toMatch(/"final"/);
      expect(all).not.toContain(WORDS);
      expect(all).not.toContain('minutes-to-come');
    });
  });

  describe('C1-6: freezing without minutes needs the extra choice', () => {
    it('refuses a freeze without minutes, or with only waiting ones, unless the choice is sent; nothing is frozen', async () => {
      const ed = await edition();
      await piece(ed, ContentKind.ARTICLE);
      let p = await pair(ed);
      await signedOff(content, ed, p, EDITOR);
      // As a page that cannot send the choice sends it: the field left out.
      const refused = await content.freezeEdition({ editionId: ed, ...p }, EDITOR).catch((error: { code: Code; rawMessage: string }) => error);
      expect(refused).toMatchObject({ code: Code.FailedPrecondition });
      expect((refused as { rawMessage: string }).rawMessage).toBe(
        'the issue has no minutes in it, and an issue without minutes is frozen only when "Print without minutes" is ticked on the freeze page',
      );
      await content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: false }, EDITOR).then(
        () => expect.unreachable(),
        (error: { code: Code }) => expect(error.code).toBe(Code.FailedPrecondition),
      );
      expect(await status(ed)).toBe('planning');
      expect((await api.pool.query(`SELECT 1 FROM edition_item WHERE edition_id = $1`, [ed])).rowCount).toBe(0);

      // Minutes that only wait for approval are not printed by the freeze: the same.
      await piece(ed, ContentKind.MINUTES, 'ready');
      p = await pair(ed);
      await signedOff(content, ed, p, EDITOR);
      await expect(content.freezeEdition({ editionId: ed, ...p }, EDITOR)).rejects.toMatchObject({ code: Code.FailedPrecondition });
      expect(await status(ed)).toBe('planning');

      const done = await content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: true }, EDITOR);
      expect(done.edition?.id).toBe(ed);
      expect(await status(ed)).toBe('proof');
      const audit = (await api.pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE subject_id = $1 AND action = 'freeze'`, [ed])).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0]?.payload).toMatchObject({ without_minutes: true });
    });

    it('with minutes in it the choice is not needed, and changes nothing', async () => {
      for (const choice of [false, true]) {
        const ed = await edition();
        await piece(ed, ContentKind.MINUTES);
        const p = await pair(ed);
        await signedOff(content, ed, p, EDITOR);
        await content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: choice }, EDITOR);
        expect(await status(ed)).toBe('proof');
        const audit = (await api.pool.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM audit_event WHERE subject_id = $1 AND action = 'freeze'`, [ed])).rows;
        expect(audit).toHaveLength(1);
        expect(audit[0]?.payload).toMatchObject({ without_minutes: false });
      }
    });

    // Sequential, not concurrent: the change runs between the check and the freeze. A change during the freeze waits on
    // publication_ledger_lock(), which the freeze holds (editions.ts).
    it('in sequence: minutes published after the check make the freeze stale, choice or not; minutes taken out likewise', async () => {
      const ed = await edition();
      await piece(ed, ContentKind.ARTICLE);
      const p = await pair(ed);
      await signedOff(content, ed, p, EDITOR);
      await piece(ed, ContentKind.MINUTES);
      await expect(content.freezeEdition({ editionId: ed, ...p, printWithoutMinutes: true }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });
      expect(await status(ed)).toBe('planning');

      const other = await edition();
      const minutes = await piece(other, ContentKind.MINUTES);
      const q = await pair(other);
      await signedOff(content, other, q, EDITOR);
      await content.withdraw({ itemId: minutes }, WEBMASTER);
      await expect(content.freezeEdition({ editionId: other, ...q }, EDITOR)).rejects.toMatchObject({ code: Code.Aborted });
      expect(await status(other)).toBe('planning');
    });
  });
});
