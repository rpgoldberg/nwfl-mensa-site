// NEWS-RENDER R3a: the Treasurer's report and the membership figures of an issue (items 15, 16, 20, 21, 26), the
// freeze bound to the figures the Editor checked (S11), and the forms refused once the issue is frozen (B2(3)).
//   ACCESS     each form: its office holder and the Admin only; the Editor, other officers and members are refused,
//              the signed-out unauthenticated. The freeze check: the Editor and the Admin who read the members' copy.
//   TREASURER  amounts in cents; a bad sum is refused by the API (its own message, naming the ending balance), as are
//              negative deposits or checks, an amount of 10^12 cents or more, and a period with a hidden character.
//   MEMBERSHIP counts 0 or more; nothing per member.
//   FROZEN     a write to a frozen issue is refused; a write racing the freeze waits on the edition's row lock (the
//              freeze's lock) and is then refused, writing nothing.
//   AUDIT      one row per save, on the new subject, holding no amount and no count.
//   S11        the freeze takes the input hashes GetFreezeCheck gave, per audience: none, swapped or stale are refused;
//              the frozen edition stores both, each the sha256 of that audience's issue-render input.
// Every value is made up.
import { createHash } from 'node:crypto';
import { type Client, Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/auth/caller.js';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { EditionKind } from '../../src/gen/nwfl/mensa/v1/edition_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { buildIssueRender } from '../../src/render/issue-input.js';
import { type Api, as, startApi } from '../helpers/api.js';
import { freezeChecked, signedOff } from '../helpers/content.js';
import { live } from '../helpers/pg.js';

const ADMIN = as('admin-token');
const LONE_ADMIN = as('lone-admin-token');
const EDITOR = as('editor-token');
const TREASURER = as('treasurer-token');
const MEMBERSHIP = as('approver-token');
const PUB = as('pub-token');
const OFFICER = as('officer-token');
const MEMBER = as('member-token');
const GHOST = '6a1f0c8e-0000-4000-8000-000000000039';

/** 7,319.11 + 44.17 - 9.19 = 7,354.09: amounts no other value in the database shares. */
const GOOD = { periodLabel: 'Made-up period one', beginningCents: 731911n, depositsCents: 4417n, checksCents: 919n, endingCents: 735409n };
const AMOUNTS = ['731911', '4417', '919', '735409', '7319.11', '44.17', '9.19', '7354.09', '7,319.11', '7,354.09'];
const STATS = { periodLabel: 'Made-up period one', entered: 4413, exited: 2917, total: 6271 };
const COUNTS = ['4413', '2917', '6271'];

const EDITOR_CALLER: Caller = { kind: 'user', subject: 'sub-x', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'], scopes: [], audience: 'officers' };

describe.skipIf(!live)('the issue figures and the freeze bound to them (NEWS-RENDER R3a)', () => {
  let api: Api;
  let content: Client<typeof ContentService>;
  let n = 0;

  beforeAll(async () => {
    api = await startApi('nwfl_figures');
    content = api.client(ContentService);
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
            slug: `2034-${String((n % 12) + 1).padStart(2, '0')}-xtra-${n}`,
            title: `Made-up issue ${n}`,
            kind: EditionKind.XTRA,
            periodStart: { year: 2034, month: 1, day: 1 },
            periodEnd: { year: 2034, month: 1, day: 28 },
            ...(numbered ? { volume: 43, issueNumber: n } : {}),
          },
        },
        ADMIN,
      )
    ).edition?.id as string;
  };
  const stored = async (table: 'treasurer_report' | 'membership_stats', editionId: string): Promise<unknown[]> =>
    (await api.pool.query<Record<string, unknown>>(`SELECT * FROM ${table} WHERE edition_id = $1`, [editionId])).rows;
  const audits = async (editionId: string): Promise<Record<string, unknown>[]> =>
    (await api.pool.query<Record<string, unknown>>(`SELECT * FROM audit_event WHERE subject_id = $1 AND subject_kind IN ('treasurer_report', 'membership_stats') ORDER BY id`, [editionId])).rows;
  const editionRow = async (id: string): Promise<EditionRow> => (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [id])).rows[0] as EditionRow;

  describe('ACCESS', () => {
    it.each([
      ['the Treasurer', TREASURER, 'ok'],
      ['the Admin', ADMIN, 'ok'],
      ['the Admin who does not read the members\' copy (A17)', LONE_ADMIN, Code.PermissionDenied],
      ['the Editor', EDITOR, Code.PermissionDenied],
      ['the Membership Officer', MEMBERSHIP, Code.PermissionDenied],
      ['another officer', PUB, Code.PermissionDenied],
      ['a member', MEMBER, Code.PermissionDenied],
      ['the signed-out', undefined, Code.Unauthenticated],
    ])('the Treasurer\'s report: %s', async (_who, who, outcome) => {
      const ed = await edition();
      // One call at a time: a refusal is awaited as it comes (never left unhandled while another runs).
      const read = () => content.getTreasurerReport({ editionId: ed }, who);
      const write = () => content.saveTreasurerReport({ editionId: ed, report: GOOD }, who);
      if (outcome === 'ok') {
        expect((await read()).report).toBeUndefined();
        expect((await write()).report).toMatchObject(GOOD);
        expect((await content.getTreasurerReport({ editionId: ed }, who)).report).toMatchObject(GOOD);
      } else {
        await expect(read()).rejects.toMatchObject({ code: outcome });
        await expect(write()).rejects.toMatchObject({ code: outcome });
        expect(await stored('treasurer_report', ed)).toEqual([]);
      }
    });

    it.each([
      ['the Membership Officer', MEMBERSHIP, 'ok'],
      ['the Admin', ADMIN, 'ok'],
      ['the Admin who does not read the members\' copy (A17)', LONE_ADMIN, Code.PermissionDenied],
      ['the Editor', EDITOR, Code.PermissionDenied],
      ['the Treasurer', TREASURER, Code.PermissionDenied],
      ['another officer', OFFICER, Code.PermissionDenied],
      ['a member', MEMBER, Code.PermissionDenied],
      ['the signed-out', undefined, Code.Unauthenticated],
    ])('the membership figures: %s', async (_who, who, outcome) => {
      const ed = await edition();
      // One call at a time: a refusal is awaited as it comes (never left unhandled while another runs).
      const read = () => content.getMembershipStats({ editionId: ed }, who);
      const write = () => content.saveMembershipStats({ editionId: ed, stats: STATS }, who);
      if (outcome === 'ok') {
        expect((await read()).stats).toBeUndefined();
        expect((await write()).stats).toMatchObject(STATS);
        expect((await content.getMembershipStats({ editionId: ed }, who)).stats).toMatchObject(STATS);
      } else {
        await expect(read()).rejects.toMatchObject({ code: outcome });
        await expect(write()).rejects.toMatchObject({ code: outcome });
        expect(await stored('membership_stats', ed)).toEqual([]);
      }
    });

    it.each([
      ['the Editor', EDITOR, 'ok'],
      ['the Admin', ADMIN, 'ok'],
      ['the Admin who does not read the members\' copy', LONE_ADMIN, Code.PermissionDenied],
      ['the Treasurer', TREASURER, Code.PermissionDenied],
      ['a member', MEMBER, Code.PermissionDenied],
      ['the signed-out', undefined, Code.Unauthenticated],
    ])('the freeze check: %s', async (_who, who, outcome) => {
      const ed = await edition();
      const check = content.getFreezeCheck({ editionId: ed }, who);
      if (outcome === 'ok') expect((await check).membersInputSha256).toMatch(/^[0-9a-f]{64}$/);
      else await expect(check).rejects.toMatchObject({ code: outcome });
    });

    it('refuses an id that is not one, and an edition that does not exist', async () => {
      await expect(content.getTreasurerReport({ editionId: 'nope' }, TREASURER)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.saveTreasurerReport({ editionId: GHOST, report: GOOD }, TREASURER)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content.getMembershipStats({ editionId: GHOST }, MEMBERSHIP)).rejects.toMatchObject({ code: Code.NotFound });
      await expect(content.saveMembershipStats({ editionId: 'nope', stats: STATS }, MEMBERSHIP)).rejects.toMatchObject({ code: Code.InvalidArgument });
      await expect(content.getFreezeCheck({ editionId: GHOST }, EDITOR)).rejects.toMatchObject({ code: Code.NotFound });
    });
  });

  describe('TREASURER (item 15)', () => {
    it('replaces the report whole on a second save, and takes a negative balance', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      const overdrawn = { periodLabel: 'Made-up period two', beginningCents: -5000n, depositsCents: 2000n, checksCents: 0n, endingCents: -3000n };
      expect((await content.saveTreasurerReport({ editionId: ed, report: overdrawn }, ADMIN)).report).toMatchObject(overdrawn);
      expect(await stored('treasurer_report', ed)).toMatchObject([{ period_label: 'Made-up period two', beginning_cents: '-5000', ending_cents: '-3000', entered_by_sub: 'sub-admin' }]);
    });

    // The 12-15 next proof's API half.
    it('refuses a bad sum with its own message, naming the ending balance, and writes nothing', async () => {
      const ed = await edition();
      const bad = content.saveTreasurerReport({ editionId: ed, report: { ...GOOD, endingCents: 735408n } }, TREASURER);
      await expect(bad).rejects.toMatchObject({ code: Code.InvalidArgument, rawMessage: expect.stringMatching(/^The ending balance /) as unknown });
      const message = await bad.catch((error: { rawMessage: string }) => error.rawMessage);
      expect(message).toContain('$7,354.09');
      expect(await stored('treasurer_report', ed)).toEqual([]);
      expect(await audits(ed)).toEqual([]);
    });

    it.each([
      ['no report', undefined, /report/],
      ['negative deposits', { ...GOOD, depositsCents: -1n, endingCents: 730991n }, /^Deposits /],
      ['negative checks', { ...GOOD, checksCents: -1n, endingCents: 736329n }, /^Checks /],
      ['a beginning of 10^12 cents', { ...GOOD, beginningCents: 1_000_000_000_000n, endingCents: 1_000_000_003_498n }, /^The beginning balance /],
      ['an ending of -10^12 cents', { ...GOOD, beginningCents: -1_000_000_003_498n, endingCents: -1_000_000_000_000n }, /^The beginning balance /],
      ['deposits of 10^12 cents', { ...GOOD, depositsCents: 1_000_000_000_000n, endingCents: 1_000_000_730_992n }, /^Deposits /],
      ['an empty period', { ...GOOD, periodLabel: '  ' }, /^The period /],
      ['a period over 120 characters', { ...GOOD, periodLabel: 'x'.repeat(121) }, /^The period /],
      ['a period with a bidi override', { ...GOOD, periodLabel: 'Made-up ‮period' }, /^The period has a hidden character in it \(U\+202E\)/],
      ['a period with a control character', { ...GOOD, periodLabel: 'Made-up\u0007period' }, /^The period has a hidden character in it \(U\+0007\)/],
    ])('refuses %s, writing nothing', async (_why, report, message) => {
      const ed = await edition();
      await expect(content.saveTreasurerReport({ editionId: ed, ...(report ? { report } : {}) }, TREASURER)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: expect.stringMatching(message) as unknown,
      });
      expect(await stored('treasurer_report', ed)).toEqual([]);
    });
  });

  describe('MEMBERSHIP (item 16)', () => {
    it('takes a count up to 999,999 and refuses 1,000,000 (N-6)', async () => {
      const ed = await edition();
      expect((await content.saveMembershipStats({ editionId: ed, stats: { ...STATS, total: 999_999 } }, MEMBERSHIP)).stats?.total).toBe(999_999);
      await expect(content.saveMembershipStats({ editionId: ed, stats: { ...STATS, total: 1_000_000 } }, MEMBERSHIP)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: 'The total must be less than 1,000,000.',
      });
      expect((await content.getMembershipStats({ editionId: ed }, MEMBERSHIP)).stats?.total).toBe(999_999);
    });

    it('takes a period whose lines end CR LF, storing them as LF, as every other saved text (N-4)', async () => {
      const ed = await edition();
      const saved = await content.saveMembershipStats({ editionId: ed, stats: { ...STATS, periodLabel: 'Made-up first line\r\nMade-up second line' } }, MEMBERSHIP);
      expect(saved.stats?.periodLabel).toBe('Made-up first line\nMade-up second line');
    });

    it('takes zero counts, and replaces the figures whole', async () => {
      const ed = await edition();
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const zero = { periodLabel: 'Made-up period two', entered: 0, exited: 0, total: 0 };
      expect((await content.saveMembershipStats({ editionId: ed, stats: zero }, ADMIN)).stats).toMatchObject(zero);
      expect(await stored('membership_stats', ed)).toMatchObject([{ period_label: 'Made-up period two', entered: 0, exited: 0, total: 0, entered_by_sub: 'sub-admin' }]);
    });

    it.each([
      ['no figures', undefined, /figures/],
      ['a negative count of members who joined', { ...STATS, entered: -1 }, /^Members who joined /],
      ['a negative count of members who left', { ...STATS, exited: -1 }, /^Members who left /],
      ['a negative total', { ...STATS, total: -1 }, /^The total /],
      ['a period with a bidi isolate', { ...STATS, periodLabel: 'Made-up ⁦period' }, /^The period has a hidden character in it \(U\+2066\)/],
    ])('refuses %s, writing nothing', async (_why, stats, message) => {
      const ed = await edition();
      await expect(content.saveMembershipStats({ editionId: ed, ...(stats ? { stats } : {}) }, MEMBERSHIP)).rejects.toMatchObject({
        code: Code.InvalidArgument,
        rawMessage: expect.stringMatching(message) as unknown,
      });
      expect(await stored('membership_stats', ed)).toEqual([]);
    });
  });

  describe('FROZEN (B2(3))', () => {
    it('refuses both forms on a frozen issue, writing nothing', async () => {
      const ed = await edition();
      await freezeChecked(content, ed, EDITOR);
      await expect(content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: /frozen/ });
      await expect(content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP)).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: /frozen/ });
      expect(await stored('treasurer_report', ed)).toEqual([]);
      expect(await stored('membership_stats', ed)).toEqual([]);
      // Reading stays open: the officer sees what was printed.
      expect((await content.getTreasurerReport({ editionId: ed }, TREASURER)).report).toBeUndefined();
    });

    it.each([
      ['the Treasurer\'s report', 'treasurer_report' as const],
      ['the membership figures', 'membership_stats' as const],
    ])('%s: a save racing the freeze waits on the edition\'s row lock, then is refused', async (_what, table) => {
      const ed = await edition();
      const freezer = await api.pool.connect();
      try {
        await freezer.query('BEGIN');
        // What the freeze does: the edition's row lock, then the status.
        await freezer.query(`SELECT id FROM edition WHERE id = $1 FOR UPDATE`, [ed]);
        await freezer.query(`UPDATE edition SET status = 'proof' WHERE id = $1`, [ed]);
        let settled = false;
        const save = (table === 'treasurer_report' ? content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER) : content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP)).finally(() => {
          settled = true;
        });
        save.catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(settled, 'the save went ahead without waiting for the freeze').toBe(false);
        await freezer.query('COMMIT');
        await expect(save).rejects.toMatchObject({ code: Code.FailedPrecondition, rawMessage: /frozen/ });
      } finally {
        await freezer.query('ROLLBACK').catch(() => {});
        freezer.release();
      }
      expect(await stored(table, ed)).toEqual([]);
    });
  });

  describe('AUDIT (item 21)', () => {
    it('records one row per save on its own subject, with no amount and no count anywhere in it', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const rows = await audits(ed);
      expect(rows.map((r) => [r['action'], r['subject_kind'], r['subject_id'], r['actor_sub']])).toEqual([
        ['treasurer_report_save', 'treasurer_report', ed, 'sub-treasurer'],
        ['membership_stats_save', 'membership_stats', ed, 'sub-approver'],
      ]);
      // Without the row's own number, time and trace, and the edition's random id: their digits can spell a figure by chance.
      const text = JSON.stringify(rows.map((row) => ({ ...row, id: '', at: '', trace_id: '' }))).replaceAll(ed, 'EDITION');
      for (const figure of [...AMOUNTS, ...COUNTS, 'Made-up period one']) expect(text).not.toContain(figure);
      expect(rows.map((r) => r['payload'])).toEqual([{}, {}]);
    });
  });

  describe('S11: the freeze is bound to the figures the Editor checked', () => {
    it('gives the figures as printed, and a hash per audience: the members one moves with the figures, the public one does not', async () => {
      const ed = await edition();
      const before = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      expect([before.treasurer, before.membership]).toEqual([undefined, undefined]);
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const after = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      expect(after.treasurer).toMatchObject(GOOD);
      expect(after.membership).toMatchObject(STATS);
      expect(after.membersInputSha256).not.toBe(before.membersInputSha256);
      expect(after.publicInputSha256).toBe(before.publicInputSha256);
      expect(after.publicInputSha256).not.toBe(after.membersInputSha256);
    });

    it('gives no hash for an issue that cannot be built yet (no volume or issue number)', async () => {
      const check = await content.getFreezeCheck({ editionId: await edition(false) }, EDITOR);
      expect([check.membersInputSha256, check.publicInputSha256]).toEqual(['', '']);
    });

    it.each([
      ['no hashes', () => ({})],
      ['the members hash alone', (c: { m: string; p: string }) => ({ membersInputSha256: c.m })],
      ['the hashes swapped (the wrong audience)', (c: { m: string; p: string }) => ({ membersInputSha256: c.p, publicInputSha256: c.m })],
      ['the public hash in both', (c: { m: string; p: string }) => ({ membersInputSha256: c.p, publicInputSha256: c.p })],
      ['the members hash in upper case', (c: { m: string; p: string }) => ({ membersInputSha256: c.m.toUpperCase(), publicInputSha256: c.p })],
    ])('refuses a freeze with %s, freezing nothing', async (_why, hashes) => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      const check = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      await expect(content.freezeEdition({ editionId: ed, ...hashes({ m: check.membersInputSha256, p: check.publicInputSha256 }) }, EDITOR)).rejects.toMatchObject({
        code: Code.Aborted,
      });
      expect((await editionRow(ed)).status).toBe('planning');
    });

    it('refuses a freeze after the Treasurer changed the figures since the check, then freezes on a fresh check', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      const stale = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      await content.saveTreasurerReport({ editionId: ed, report: { ...GOOD, depositsCents: 4418n, endingCents: 735410n } }, TREASURER);
      await expect(
        content.freezeEdition({ editionId: ed, membersInputSha256: stale.membersInputSha256, publicInputSha256: stale.publicInputSha256 }, EDITOR),
      ).rejects.toMatchObject({ code: Code.Aborted, rawMessage: /changed since you checked it/ });
      expect((await editionRow(ed)).status).toBe('planning');
      const fresh = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      expect(fresh.treasurer?.endingCents).toBe(735410n);
      // R5b-2 (A26 S1): the Member at Large signs off the fresh pair first.
      await signedOff(content, ed, fresh, EDITOR);
      // COMPOSE C1-6: no minutes in this issue; the Editor's choice to print without them.
      await content.freezeEdition({ editionId: ed, membersInputSha256: fresh.membersInputSha256, publicInputSha256: fresh.publicInputSha256, printWithoutMinutes: true }, EDITOR);
      const { rows } = await api.pool.query(`SELECT status, frozen_members_input_sha256 AS m, frozen_public_input_sha256 AS p FROM edition WHERE id = $1`, [ed]);
      expect(rows).toEqual([{ status: 'proof', m: Buffer.from(fresh.membersInputSha256, 'hex'), p: Buffer.from(fresh.publicInputSha256, 'hex') }]);
    });

    it('stores, per audience, the sha256 of that audience\'s issue-render input as the renderer is given it', async () => {
      const ed = await edition();
      await content.saveTreasurerReport({ editionId: ed, report: GOOD }, TREASURER);
      await content.saveMembershipStats({ editionId: ed, stats: STATS }, MEMBERSHIP);
      const deps = { db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) };
      const open = await editionRow(ed);
      const digest = async (audience: 'members' | 'public'): Promise<Buffer> =>
        createHash('sha256').update(JSON.stringify((await buildIssueRender(deps, EDITOR_CALLER, open, audience)).input)).digest();
      const [members, pub] = [await digest('members'), await digest('public')];
      await freezeChecked(content, ed, EDITOR);
      const { rows } = await api.pool.query(`SELECT frozen_members_input_sha256 AS m, frozen_public_input_sha256 AS p FROM edition WHERE id = $1`, [ed]);
      expect(rows).toEqual([{ m: members, p: pub }]);
    });

    it('refuses the freeze to the Admin who does not read the members\' copy, freezing nothing', async () => {
      const ed = await edition();
      const check = await content.getFreezeCheck({ editionId: ed }, EDITOR);
      await expect(
        content.freezeEdition({ editionId: ed, membersInputSha256: check.membersInputSha256, publicInputSha256: check.publicInputSha256 }, LONE_ADMIN),
      ).rejects.toMatchObject({ code: Code.PermissionDenied, rawMessage: /members' copy/ });
      expect((await editionRow(ed)).status).toBe('planning');
    });
  });
});
