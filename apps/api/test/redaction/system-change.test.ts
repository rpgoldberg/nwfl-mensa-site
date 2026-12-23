// Who may change the redaction policy inside the database (0046): an officer, through the app role's two functions; or a
// recorded decision, through redaction_system_change, which the migrator alone may run. The app role cannot make a
// system decision, by its own functions or by naming itself one. Everyone here is made up.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordAll } from '../../src/ledger/ledger.js';
import { inTransaction } from '../../src/db/tx.js';
import { type Api, startApi } from '../helpers/api.js';
import { MIGRATOR, MIGRATOR_PW, live, sqlstate, testPool, urlFor } from '../helpers/pg.js';

const PROPOSE = `SELECT id, status, proposed_by_sub FROM redaction_propose('nwflorida', $1, $2, $3, $4, $5, NULL)`;
const APPROVE = `SELECT id, status FROM redaction_approve($1, $2, $3, NULL)`;
const SYSTEM = `SELECT id, status, from_action, to_action, proposed_by_sub FROM redaction_system_change('nwflorida', $1, $2, $3, $4, $5)`;
const OFFICER = ['nwfl-members', 'nwfl-officers'];
const NOT_OFFICERS: [string, string[] | null][] = [
  ['no group', []],
  ['no list at all', null],
  ['an empty name', ['']],
  ['a guest', ['nwfl-users']],
  ['a member', ['nwfl-members']],
  ['the Admin without the officers group', ['nwfl-admin']],
  ['a seat without the officers group', ['nwfl-office-secretary']],
  ['a near name', ['nwfl-officers-2', 'NWFL-OFFICERS', 'mensa-nwfl-officers', 'officers']],
];

describe.skipIf(!live)('the redaction policy changes for an officer, or for a recorded decision', () => {
  let api: Api;
  let app: pg.Client;
  let owner: pg.Pool;

  const cells = async () => (await app.query<{ cell: string }>(`SELECT audience || ':' || category || '=' || action AS cell FROM redaction_policy ORDER BY 1`)).rows.map((row) => row.cell);
  const changes = async () => (await app.query<{ n: number }>(`SELECT count(*)::int AS n FROM redaction_change`)).rows[0]?.n;
  const auditOf = async (sub: string) =>
    (await app.query<Record<string, unknown>>(`SELECT actor_kind, action, subject_kind, subject_id, from_state, to_state, note, payload FROM audit_event WHERE actor_sub = $1 ORDER BY id`, [sub])).rows;

  beforeAll(async () => {
    api = await startApi('nwfl_system_change');
    app = api.pool as unknown as pg.Client;
    owner = testPool({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, api.db), max: 2 });
  });

  afterAll(async () => {
    await owner?.end();
    await api?.close();
  });

  describe('an officer', () => {
    it.each(NOT_OFFICERS)('refuses %s: nothing is proposed or applied', async (_who, groups) => {
      const before = [await cells(), await changes()];
      // A loosening for the public, which would wait; a tightening and a members' change, which would apply at once.
      for (const [audience, action] of [['public', 'show'], ['public', 'hide'], ['members', 'redact']]) {
        expect(await sqlstate(app, PROPOSE, [audience, 'member_phone', action, 'sub-made-up', groups])).toBe('42501');
      }
      expect([await cells(), await changes()]).toEqual(before);
    });

    it('takes a loosening from one officer and its approval from another, and from no one else', async () => {
      const proposed = (await app.query<{ id: string; status: string }>(PROPOSE, ['public', 'member_phone', 'show', 'sub-first', OFFICER])).rows[0];
      expect(proposed?.status).toBe('pending');
      for (const [who, groups] of NOT_OFFICERS) expect(await sqlstate(app, APPROVE, [proposed?.id, 'sub-second', groups]), who).toBe('42501');
      expect(await cells()).toContain('public:member_phone=redact');
      expect((await app.query<{ status: string }>(APPROVE, [proposed?.id, 'sub-second', OFFICER])).rows[0]?.status).toBe('applied');
      expect(await cells()).toContain('public:member_phone=show');
      expect((await app.query<{ status: string }>(PROPOSE, ['public', 'member_phone', 'redact', 'sub-first', OFFICER])).rows[0]?.status).toBe('applied');
    });
  });

  describe('the app role is no system', () => {
    it('cannot run a system change, nor the change underneath, and neither can the worker', async () => {
      const before = [await cells(), await changes()];
      for (const client of [app, api.worker as unknown as pg.Client]) {
        expect(await sqlstate(client, SYSTEM, ['members', 'member_address', 'redact', 'made-up-decision', 'Made-up reason'])).toBe('42501');
        expect(await sqlstate(client, `SELECT redaction_change_cell('nwflorida', 'members', 'member_address', 'redact', 'sub-x', '{}', NULL)`)).toBe('42501');
        // No membership to switch into, so no other way to the migrator's rights.
        expect(await sqlstate(client, `SET ROLE ${MIGRATOR}`)).toBe('42501');
      }
      expect([await cells(), await changes()]).toEqual(before);
    });

    it('cannot propose or approve under a system name, officers group or not', async () => {
      const waiting = (await app.query<{ id: string }>(PROPOSE, ['public', 'member_email', 'show', 'sub-first', OFFICER])).rows[0]?.id;
      for (const sub of ['system:made-up-decision', ' system:made-up', '\n\tsystem:made-up', 'SYSTEM:made-up']) {
        for (const groups of [OFFICER, []]) {
          expect(await sqlstate(app, PROPOSE, ['members', 'member_email', 'redact', sub, groups]), sub).toBe('42501');
          expect(await sqlstate(app, APPROVE, [waiting, sub, groups]), sub).toBe('42501');
        }
      }
      expect(await cells()).toContain('public:member_email=redact');
    });
  });

  describe('redaction_system_change, as the migrator', () => {
    it('applies a members change at once, in one transaction with what each audience is given, and records whose decision it was', async () => {
      const before = await cells();
      const from = before.find((cell) => cell.startsWith('members:member_address='))?.split('=')[1] as string;
      const to = from === 'show' ? 'redact' : 'show';
      const made = await inTransaction(owner, async (client) => {
        const { rows } = await client.query<{ id: string }>(SYSTEM, ['members', 'member_address', to, 'made-up-decision', 'A made-up reason in words.']);
        await recordAll(client);
        return rows[0];
      });
      expect(made).toMatchObject({ status: 'applied', from_action: from, to_action: to, proposed_by_sub: 'system:made-up-decision' });
      expect(await cells()).toEqual(before.map((cell) => (cell === `members:member_address=${from}` ? `members:member_address=${to}` : cell)));
      expect(await auditOf('system:made-up-decision')).toEqual([
        { actor_kind: 'user', action: 'redaction_set', subject_kind: 'redaction_policy', subject_id: 'nwflorida:members:member_address', from_state: from, to_state: to, note: null, payload: { change_id: made?.id } },
        {
          actor_kind: 'system',
          action: 'redaction_system_change',
          subject_kind: 'redaction_change',
          subject_id: made?.id,
          from_state: from,
          to_state: to,
          note: 'A made-up reason in words.',
          payload: { tenant: 'nwflorida', audience: 'members', category: 'member_address', decision: 'made-up-decision', status: 'applied' },
        },
      ]);
    });

    it('rolls back whole: no change and no record when the transaction ends otherwise', async () => {
      const before = [await cells(), await changes()];
      await expect(
        inTransaction(owner, async (client) => {
          await client.query(SYSTEM, ['officers', 'member_phone', 'redact', 'made-up-undone', 'Made-up reason']);
          throw new Error('made-up stop');
        }),
      ).rejects.toThrow('made-up stop');
      expect([await cells(), await changes()]).toEqual(before);
      expect(await auditOf('system:made-up-undone')).toEqual([]);
    });

    it('still leaves a loosening for the public to an officer', async () => {
      const made = (await owner.query<{ id: string; status: string }>(SYSTEM, ['public', 'private_venue', 'show', 'made-up-opening', 'Made-up reason'])).rows[0];
      expect(made?.status).toBe('pending');
      expect(await cells()).toContain('public:private_venue=redact');
      expect(await auditOf('system:made-up-opening')).toContainEqual(expect.objectContaining({ actor_kind: 'system', payload: expect.objectContaining({ status: 'pending' }) as unknown }));
      expect((await app.query<{ status: string }>(APPROVE, [made?.id, 'sub-second', OFFICER])).rows[0]?.status).toBe('applied');
    });

    it.each([
      ['no decision', '', 'Made-up reason'],
      ['a decision with other characters', 'Made up: decision', 'Made-up reason'],
      ['no decision at all', null, 'Made-up reason'],
      ['no reason', 'made-up-decision', ' '],
      ['no reason at all', 'made-up-decision', null],
      ['a reason over 2,000 characters', 'made-up-decision', 'x'.repeat(2001)],
    ])('refuses %s', async (_what, decision, reason) => {
      const before = [await cells(), await changes()];
      expect(await sqlstate(owner as unknown as pg.Client, SYSTEM, ['members', 'member_phone', 'redact', decision, reason])).toBe('22023');
      expect([await cells(), await changes()]).toEqual(before);
    });
  });
});
