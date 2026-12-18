// NEWS-RENDER R3a, FIX-R3a-1 (A17): the freeze freezes exactly what the Editor checked.
//   CHECK      GetFreezeCheck hashes the issue AS IT WOULD BE FROZEN: the edition's pieces and every standing page at
//              its live version (not an officers-only one), all read in one snapshot; a figure saved while the check
//              runs changes neither the figures it shows nor its hashes.
//   STANDING   a standing page republished, or added, after the check: the freeze with that check is refused.
//   PINS       the freeze pins first, then hashes each copy from what it pinned, in the same transaction: a piece
//              is never pinned unchecked (held, then natural races); the figure forms still wait on the edition's row
//              lock and are then refused (B2(3)). R5b-2 (A26 S4): the freeze takes publication_ledger_lock() before
//              the edition's row, as the sign-off and Publish do, so a publish (which takes that lock) racing a freeze
//              held at its pins now waits for the freeze, which pins the checked version, and publishes after it.
//              Each freeze here is signed off first (A26 S1: the made-up Member at Large signs the checked pair).
//   STORED     the stored hashes are the check's, and the frozen issue's input hashes to them, standing pages too.
//   ACCESS     the lone Editor (the editor seat with no member standing) is refused the check and the freeze.
//   LONG       an issue whose dates cover more than 3 months is refused, saying what to change.
//   PUBLIC     the public copy's build never reads the figures' tables.
// R3A_RACE_RUNS sets how many times each race runs (default 12). Every value is made up.
import { createHash } from 'node:crypto';
import { type Client, Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TokenVerifier } from '../../src/auth/caller.js';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { deriveForApproval } from '../../src/content/tree.js';
import type { Db } from '../../src/db/pool.js';
import { calendarSource } from '../../src/events/service.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { CALENDAR_TOO_LONG, issueInputFor, issueInputHashes } from '../../src/render/issue-input.js';
import { type Api, as, fakeVerifier, insertId, startApi } from '../helpers/api.js';
import { publishItem, signedOff } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';

const RUNS = Number(process.env['R3A_RACE_RUNS'] ?? '12');
const EDITOR = as('editor-token');
const TREASURER = as('treasurer-token');
const MEMBERSHIP = as('approver-token');
const LONE_EDITOR = { headers: { authorization: 'Bearer lone-editor-token' } };
const verifier: TokenVerifier = {
  verify: (token: string) =>
    token === 'lone-editor-token' ? Promise.resolve({ client: 'site', subject: 'sub-lone-editor', groups: ['nwfl-office-editor'], scopes: [] } as never) : fakeVerifier.verify(token),
};
const GOOD = { periodLabel: 'Made-up binding period', beginningCents: 731911n, depositsCents: 4417n, checksCents: 919n, endingCents: 735409n };
const STATS = { periodLabel: 'Made-up binding period', entered: 4413, exited: 2917, total: 6271 };
const para = (text: string) => ({ blocks: [{ type: 'paragraph', children: [{ type: 'text', text, bold: false, italic: false }] }] });

describe.skipIf(!live)('FIX-R3a-1: the freeze freezes exactly what the Editor checked (A17)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let office = '';
  let dbName = '';
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_freeze_bind', { verifier });
    content = api.client(ContentService);
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    dbName = (await api.pool.query<{ d: string }>('SELECT current_database() AS d')).rows[0]?.d as string;
  });
  afterAll(async () => {
    await api?.close();
  });

  const edition = async (end = { year: 2036, month: 1, day: 28 }): Promise<string> => {
    n += 1;
    return (
      await content.saveEdition(
        {
          edition: {
            slug: `2036-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up bound issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year: 2036, month: 1, day: 1 },
            periodEnd: end,
            volume: 45,
            issueNumber: n,
          },
        },
        as('admin-token'),
      )
    ).edition?.id as string;
  };
  const row = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;
  const calendar = () => calendarSource(api.pool, createStructuredLogger({ sink: () => {} }));
  const printed = async (id: string, audience: 'members' | 'public'): Promise<string> => JSON.stringify((await issueInputFor(api.pool, calendar(), await row(id), audience)).input);
  const pins = async (id: string): Promise<Array<{ item_id: string; version_id: string }>> =>
    (await api.pool.query<{ item_id: string; version_id: string }>(`SELECT item_id, version_id FROM edition_item WHERE edition_id = $1 ORDER BY item_id`, [id])).rows;
  const codeOf = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return 'OK';
    } catch (error) {
      return error instanceof ConnectError ? Code[error.code] : `THROW ${String(error)}`;
    }
  };
  const freezeWith = async (id: string, check: { membersInputSha256: string; publicInputSha256: string }, who = EDITOR) => {
    await signedOff(content, id, check, who);
    // COMPOSE C1-6: these issues carry no minutes; the Editor's choice to print without them.
    return content.freezeEdition({ editionId: id, membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256, printWithoutMinutes: true }, who);
  };
  const superClient = async (): Promise<pg.Client> => {
    const target = new URL(url as string);
    target.pathname = `/${dbName}`;
    const client = new pg.Client({ connectionString: target.toString() });
    await client.connect();
    return client;
  };
  /** Waits until a statement starting `prefix` waits on a lock; its text, or '' after 10 s. */
  const waitingAt = async (watcher: pg.Client, like: string): Promise<string> => {
    for (let i = 0; i < 400; i++) {
      const { rows } = await watcher.query<{ q: string }>(`SELECT left(query, 80) AS q FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = $1 AND query LIKE $2`, [dbName, like]);
      if (rows[0]) return rows[0].q;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return '';
  };
  const article = (id: string, text: string) => publishItem(api.pool, { slug: `bind-art-${(n += 1)}`, officeId: office, title: 'A Made-up Bound Article', editionId: id, body: para(text) });
  const standing = async (text: string, section: 'cover' | 'back', position: number, visibility: 'public' | 'officers' = 'public') => {
    const page = await publishItem(api.pool, { slug: `bind-page-${(n += 1)}`, kind: 'page', officeId: office, title: `Made-up Standing ${n}`, body: para(text), visibility });
    await api.pool.query(`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, $2, $3)`, [page.itemId, section, position]);
    return page;
  };
  /** A new approved version of `itemId`, published as content/workflow.ts publishVersion does (in one transaction) when `publish` is called. */
  const nextVersion = async (itemId: string, oldVersion: string, number: number, text: string, editionId: string | null) => {
    const body = para(text);
    const title = 'A Made-up Republished Piece';
    const derived = deriveForApproval({ title, summary: null, visibility: 'public', body });
    const id = await insertId(
      api.pool,
      `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id, target_newsletter, edition_id)
       VALUES ($1, $2, $3, 'public', $4, 'sub-author', $5, true, $6) RETURNING id`,
      [itemId, number, title, JSON.stringify(body), office, editionId],
    );
    await api.pool.query(`UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [id, createHash('sha256').update(JSON.stringify(body)).digest()]);
    await api.pool.query(
      `UPDATE content_version SET status = 'cleared', approved_at = now(), approved_by_sub = 'sub-webmaster', approval_kind = 'normal',
         public_ast = $2, search_public = to_tsvector('english', $3), search_members = to_tsvector('english', $4) WHERE id = $1`,
      [id, JSON.stringify(derived.publicAst), derived.publicText, derived.membersText],
    );
    return {
      id,
      publish: async (): Promise<void> => {
        const client = await api.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query(`UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`, [id]);
          await client.query(`UPDATE content_item SET live_version_id = $2, updated_at = now() WHERE id = $1`, [itemId, id]);
          await client.query(`UPDATE content_version SET status = 'superseded' WHERE id = $1`, [oldVersion]);
          await client.query('COMMIT');
        } finally {
          client.release();
        }
      },
    };
  };
  // Each standing page is printed in every issue: each test clears the ones before it.
  const clearStanding = () => api.pool.query('DELETE FROM standing_piece');

  describe('CHECK and STANDING (B-1)', () => {
    it('hashes the standing pages as they would be frozen: the check moves when one is republished', async () => {
      await clearStanding();
      const id = await edition();
      await article(id, 'Bound article text.');
      const page = await standing('Made-up checked standing text.', 'cover', 1);
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      const v2 = await nextVersion(page.itemId, page.versionId, 2, 'Made-up text republished after the check.', null);
      await v2.publish();
      const again = await content.getFreezeCheck({ editionId: id }, EDITOR);
      expect(again.membersInputSha256).not.toBe(check.membersInputSha256);
      expect(again.publicInputSha256).not.toBe(check.publicInputSha256);
    });

    it('refuses the freeze with a check made before a standing page was republished, freezing nothing', async () => {
      await clearStanding();
      const id = await edition();
      await article(id, 'Bound article text.');
      const page = await standing('Made-up checked standing text.', 'cover', 1);
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      await (await nextVersion(page.itemId, page.versionId, 2, 'Made-up text republished after the check.', null)).publish();
      await expect(freezeWith(id, check)).rejects.toMatchObject({ code: Code.Aborted, rawMessage: /changed since you checked it/ });
      expect((await row(id)).status).toBe('planning');
      expect(await pins(id)).toEqual([]);
    });

    it('refuses the freeze with a check made before a standing page was added, freezing nothing; an officers-only one changes nothing', async () => {
      await clearStanding();
      const id = await edition();
      await article(id, 'Bound article text.');
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      await standing('Made-up officers-only standing text.', 'back', 2, 'officers');
      expect((await content.getFreezeCheck({ editionId: id }, EDITOR)).membersInputSha256).toBe(check.membersInputSha256);
      await standing('Made-up standing page added after the check.', 'back', 1);
      await expect(freezeWith(id, check)).rejects.toMatchObject({ code: Code.Aborted });
      expect((await row(id)).status).toBe('planning');
      expect(await pins(id)).toEqual([]);
      const fresh = await content.getFreezeCheck({ editionId: id }, EDITOR);
      expect((await freezeWith(id, fresh)).pinnedItems).toBe(2);
      expect(await printed(id, 'members')).toContain('Made-up standing page added after the check.');
      expect(await printed(id, 'members')).not.toContain('officers-only');
    });

    it('shows the figures and gives the hashes of one snapshot: a save committed while the check runs is in neither', async () => {
      await clearStanding();
      const id = await edition();
      await content.saveTreasurerReport({ editionId: id, report: GOOD }, TREASURER);
      const before = await content.getFreezeCheck({ editionId: id }, EDITOR);
      const holder = await superClient();
      const watcher = await superClient();
      try {
        // Hold the check where it reads the standing pages: after it read the figures it shows, before it hashed them.
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE standing_piece IN ACCESS EXCLUSIVE MODE');
        const held = content.getFreezeCheck({ editionId: id }, EDITOR);
        held.catch(() => {});
        expect(await waitingAt(watcher, '%standing_piece%')).not.toBe('');
        await content.saveTreasurerReport({ editionId: id, report: { ...GOOD, depositsCents: 4418n, endingCents: 735410n } }, TREASURER);
        await holder.query('COMMIT');
        const seen = await held;
        expect(seen.treasurer?.endingCents).toBe(735409n);
        expect([seen.membersInputSha256, seen.publicInputSha256]).toEqual([before.membersInputSha256, before.publicInputSha256]);
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
        await watcher.end();
      }
      expect((await content.getFreezeCheck({ editionId: id }, EDITOR)).treasurer?.endingCents).toBe(735410n);
    });
  });

  describe('PINS (B-2)', () => {
    it('holds a republish behind a freeze held at its pins: the checked version is pinned, never the unchecked one', async () => {
      await clearStanding();
      const id = await edition();
      const art = await article(id, 'Made-up checked version one.');
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      const v2 = await nextVersion(art.itemId, art.versionId, 2, 'Made-up unchecked version two.', id);
      const holder = await superClient();
      const watcher = await superClient();
      let outcome: string;
      try {
        await holder.query('BEGIN');
        await holder.query('LOCK TABLE edition_item IN ACCESS EXCLUSIVE MODE');
        const freeze = codeOf(freezeWith(id, check));
        expect(await waitingAt(watcher, 'INSERT INTO edition_item%')).not.toBe('');
        // The publish waits on the ledger lock the held freeze took first (R5b-2), so it cannot slip in.
        const publishing = v2.publish();
        expect(await waitingAt(watcher, 'UPDATE content_item SET live_version_id%')).not.toBe('');
        await holder.query('COMMIT');
        outcome = await freeze;
        await publishing;
      } finally {
        await holder.query('ROLLBACK').catch(() => {});
        await holder.end();
        await watcher.end();
      }
      expect(outcome).toBe('OK');
      expect((await row(id)).status).toBe('proof');
      // The version the Editor checked (and the Member at Large signed) is pinned; version two, published after the
      // freeze, is not.
      expect(await pins(id)).toEqual([{ item_id: art.itemId, version_id: art.versionId }]);
    });

    it(`never pins an unchecked version when a publish races the freeze (${RUNS} natural runs)`, async () => {
      await clearStanding();
      const tally: Record<string, number> = {};
      for (let i = 0; i < RUNS; i++) {
        const id = await edition();
        const art = await article(id, 'Made-up race version one.');
        const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
        const v2 = await nextVersion(art.itemId, art.versionId, 2, 'Made-up race version two.', id);
        const freeze = codeOf(freezeWith(id, check));
        await new Promise((resolve) => setTimeout(resolve, (i * 7) % 60));
        await v2.publish();
        const f = await freeze;
        const pinned = (await pins(id))[0]?.version_id;
        const key = f !== 'OK' ? `refused ${f}` : pinned === art.versionId ? 'frozen with the checked version' : 'BAD frozen with an unchecked version';
        tally[key] = (tally[key] ?? 0) + 1;
        if (f !== 'OK') expect([(await row(id)).status, (await pins(id)).length]).toEqual(['planning', 0]);
      }
      process.stdout.write(`R3A natural publish race (${RUNS}): ${JSON.stringify(tally)}\n`);
      expect(tally['BAD frozen with an unchecked version'] ?? 0).toBe(0);
    }, 900_000);

    it(`keeps the figure forms behind the freeze's row lock (B2(3), ${RUNS} runs): nothing saved after a freeze, a freeze after a save refused`, async () => {
      await clearStanding();
      const tally: Record<string, number> = {};
      for (let i = 0; i < RUNS; i++) {
        const id = await edition();
        await content.saveTreasurerReport({ editionId: id, report: GOOD }, TREASURER);
        await content.saveMembershipStats({ editionId: id, stats: STATS }, MEMBERSHIP);
        const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
        const freeze = codeOf(freezeWith(id, check));
        await new Promise((resolve) => setTimeout(resolve, i % 6));
        const saveT = codeOf(content.saveTreasurerReport({ editionId: id, report: { ...GOOD, depositsCents: 4418n + BigInt(i), endingCents: 735410n + BigInt(i) } }, TREASURER));
        const saveM = codeOf(content.saveMembershipStats({ editionId: id, stats: { ...STATS, total: 7000 + i } }, MEMBERSHIP));
        const [f, t, m] = await Promise.all([freeze, saveT, saveM]);
        const e = (await api.pool.query<{ status: string; m: Buffer | null }>(`SELECT status, frozen_members_input_sha256 AS m FROM edition WHERE id = $1`, [id])).rows[0];
        const tr = (await api.pool.query<{ ending_cents: string }>(`SELECT ending_cents FROM treasurer_report WHERE edition_id = $1`, [id])).rows[0];
        const ms = (await api.pool.query<{ total: number }>(`SELECT total FROM membership_stats WHERE edition_id = $1`, [id])).rows[0];
        let key: string;
        if (f === 'OK') {
          const kept = tr?.ending_cents === '735409' && ms?.total === 6271 && t !== 'OK' && m !== 'OK';
          const bound = e?.m?.equals((await issueInputHashes(api.pool, calendar(), await row(id)))?.members as Buffer) === true;
          key = kept && bound ? 'frozen, then both saves refused' : 'BAD';
        } else key = f === 'Aborted' && e?.status === 'planning' ? 'a save first, then the freeze refused' : `BAD ${f} ${e?.status}`;
        tally[key] = (tally[key] ?? 0) + 1;
      }
      process.stdout.write(`R3A B2(3) race (${RUNS}): ${JSON.stringify(tally)}\n`);
      expect(Object.keys(tally).filter((k) => k.startsWith('BAD'))).toEqual([]);
    }, 900_000);
  });

  describe('STORED (N-3)', () => {
    it('stores the check\'s hashes, and the frozen issue, standing pages and figures included, hashes to them', async () => {
      await clearStanding();
      const id = await edition();
      await article(id, 'Made-up stored article.');
      await standing('Made-up stored cover page.', 'cover', 1);
      await standing('Made-up stored back page.', 'back', 1);
      await content.saveTreasurerReport({ editionId: id, report: GOOD }, TREASURER);
      await content.saveMembershipStats({ editionId: id, stats: STATS }, MEMBERSHIP);
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      expect((await freezeWith(id, check)).pinnedItems).toBe(3);
      const stored = (await api.pool.query<{ m: Buffer; p: Buffer }>(`SELECT frozen_members_input_sha256 AS m, frozen_public_input_sha256 AS p FROM edition WHERE id = $1`, [id])).rows[0];
      expect([stored?.m.toString('hex'), stored?.p.toString('hex')]).toEqual([check.membersInputSha256, check.publicInputSha256]);
      const frozen = await issueInputHashes(api.pool, calendar(), await row(id));
      expect([frozen?.members.toString('hex'), frozen?.public.toString('hex')]).toEqual([check.membersInputSha256, check.publicInputSha256]);
      expect(await printed(id, 'members')).toContain('Made-up stored cover page.');
    });
  });

  describe('ACCESS (S-1) and LONG (S-2)', () => {
    it('refuses the lone Editor (no member standing) the check and the freeze, freezing nothing', async () => {
      const id = await edition();
      await expect(content.getFreezeCheck({ editionId: id }, LONE_EDITOR)).rejects.toMatchObject({ code: Code.PermissionDenied });
      const check = await content.getFreezeCheck({ editionId: id }, EDITOR);
      await expect(freezeWith(id, check, LONE_EDITOR)).rejects.toMatchObject({ code: Code.PermissionDenied });
      expect((await row(id)).status).toBe('planning');
    });

    it('refuses an issue whose dates cover more than 3 months, saying what to change', async () => {
      const id = await edition({ year: 2036, month: 4, day: 30 });
      const told = { code: Code.FailedPrecondition, rawMessage: CALENDAR_TOO_LONG };
      // A18: one rule and one message, shared with the proof (R5a).
      expect(CALENDAR_TOO_LONG).toBe("The issue's dates cover more than 3 months; shorten them.");
      await expect(content.getFreezeCheck({ editionId: id }, EDITOR)).rejects.toMatchObject(told);
      await expect(freezeWith(id, { membersInputSha256: '', publicInputSha256: '' })).rejects.toMatchObject(told);
      expect((await row(id)).status).toBe('planning');
    });
  });

  describe('PUBLIC (N-2)', () => {
    it("the public copy's build never reads the figures' tables; the members copy's does", async () => {
      const id = await edition();
      const seen: string[] = [];
      const spy = {
        query: ((text: string, values?: unknown[]) => {
          seen.push(text);
          return api.pool.query(text, values);
        }) as Db['query'],
      };
      await issueInputFor(spy, calendarSource(spy, createStructuredLogger({ sink: () => {} })), await row(id), 'public');
      expect(seen.length).toBeGreaterThan(3);
      expect(seen.filter((sql) => /treasurer_report|membership_stats/.test(sql))).toEqual([]);
      seen.length = 0;
      await issueInputFor(spy, calendarSource(spy, createStructuredLogger({ sink: () => {} })), await row(id), 'members');
      expect(seen.filter((sql) => /treasurer_report|membership_stats/.test(sql)).length).toBe(2);
    });
  });
});
