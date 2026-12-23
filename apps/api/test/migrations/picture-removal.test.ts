// The migration that lets one picture be taken down, and the store be cleared at night. The parts:
//   WRITTEN   the F3 note, the lock timeout first; what it replaces and adds, and who may call and write what.
//   APPLY     on top of the tree below it, with sets, pictures and removals in it; the undo helper takes it back.
//   DOWN      who may take which picture down, for which reasons; every text goes, in every version; once.
//   CLEAR     the clearing's call marks what 0049's rule says, as the system, and nothing else.
//   OPEN      sets open only while the app role may take a picture down.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { FACTS, enterPicture, openSets, storedPicture } from '../helpers/picture-sets.js';
import { MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, treeBelow, url, urlFor, withClient } from '../helpers/pg.js';
import { undoFrom } from '../helpers/undo.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');
const FILE = readdirSync(DIR).find((name) => name.endsWith('_picture_removal.sql')) ?? 'missing';
const NUMBER = Number.parseInt(FILE, 10);
const DENIED = '42501';
const BAD_VALUE = '22023';
const STATE = '55000';

/** Under row security, as 0037 has it, each with the reason. */
export const LISTED_REMOVAL: Record<string, string> = { picture_clearing: 'dates and counts; under the same rule as the pictures it is about', picture_stray: 'ids of pictures nobody knows' };

const TRACE = '0af7651916cd43dd8448eb211c80319c';
/** A version as an approval and a publishing leave it. */
const APPROVED = `UPDATE content_version SET status = 'approved', content_hash = sha256('x'), ready_at = now(), approved_at = now(), approved_by_sub = 'sub-treasurer', approval_kind = 'normal', approval_rule = 'two_person', public_ast = '{}', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`;

const rootOf = <T>(db: string, run: (client: pg.Client) => Promise<T>): Promise<T> => {
  const target = new URL(url as string);
  target.pathname = `/${db}`;
  return withClient(target.toString(), run);
};

describe('the migration as written', () => {
  const sql = (): string => readFileSync(path.join(DIR, FILE), 'utf8');
  it('carries the F3 note, waits 5 s at most for a lock, and adds no key, rule or domain', () => {
    for (const said of [/F3/, /LISTED/, /[Nn]o foreign key/, /[Tt]riggers/, /domain/, /[Dd]efaults/]) expect(sql()).toMatch(said);
    const body = sql().replace(/--[^\n]*/g, '');
    expect(body.trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(body).not.toMatch(/\bREFERENCES\b|\bFOREIGN KEY\b|CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)/i);
    expect([...body.matchAll(/CREATE OR REPLACE FUNCTION (\w+)/g)].map((m) => m[1])).toEqual(['picture_entry_guard', 'picture_sets_open']);
  });

  it('gives the right to take a picture down in a statement of its own, the last', () => {
    expect(sql().trim().split('\n').at(-1)).toBe('GRANT EXECUTE ON FUNCTION picture_take_down(uuid, text, text, text[], text) TO nwfl;');
  });
});

describe.skipIf(!live)('pictures taken down and cleared', () => {
  let api: Api;
  let owner: pg.Client;
  let worker: pg.Client;
  let pub: string;
  let treasurer: string;
  let n = 0;
  const PUB = ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'];
  const TREASURER = ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer'];
  const REASONS = ['asked', 'no_yes', 'private_detail', 'rights', 'wrong_picture', 'other'];

  const outcome = async (db: pg.Pool | pg.Client, sql: string, values: unknown[] = []): Promise<string> => {
    try {
      await db.query(sql, values);
      return 'ok';
    } catch (error) {
      return String((error as { code?: string }).code);
    }
  };
  const DOWN = `SELECT picture_take_down($1, $2, $3, $4, '${TRACE}') AS done`;
  const down = (id: string, groups: string[] | null, reason: string | null = 'asked', sub: string | null = 'sub-x') => outcome(api.pool, DOWN, [id, reason, sub, groups]);
  const row = async <T = unknown>(sql: string, values: unknown[]): Promise<T> => (await api.pool.query(sql, values)).rows[0] as T;
  const set = async (count = 1): Promise<{ item: string; version: string; pictures: string[] }> => {
    n += 1;
    const item = await insertId(api.pool, `INSERT INTO content_item (kind, slug, office_id, state) VALUES ('picture_set', $1, $2, 'draft') RETURNING id`, [`removal-${n}`, pub]);
    const version = await insertId(api.pool, `INSERT INTO content_version (item_id, n, title, status, visibility, target_newsletter, target_email, created_by_sub, acting_office_id) VALUES ($1, 1, 'Made-up set', 'draft', 'public', false, false, 'sub-pub', $2) RETURNING id`, [item, pub]);
    await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [item, version]);
    const pictures: string[] = [];
    for (let at = 1; at <= count; at += 1) {
      const id = await storedPicture(api.pool, item);
      await enterPicture(api.pool, item, id, at, { rights: 'agreed', credit: 'Robin Sample' });
      pictures.push(id);
    }
    return { item, version, pictures };
  };
  /** A state no step makes in one go, written past the triggers. */
  const past = (sql: string, values: unknown[]) => rootOf(api.db, async (c) => { await c.query(`SET session_replication_role = replica`); await c.query(sql, values); });
  const publish = async (made: { item: string; version: string }, state = 'published') => {
    await past(APPROVED, [made.version]);
    await past(`UPDATE content_item SET state = $3::text, live_version_id = $2, working_version_id = NULL, withdrawn_at = CASE WHEN $3::text = 'withdrawn' THEN now() END WHERE id = $1`, [made.item, made.version, state]);
  };
  const texts = async (id: string) => (await api.pool.query(`SELECT caption, alt_text, credit, crop FROM picture_entry WHERE picture_id = $1`, [id])).rows as unknown[];

  beforeAll(async () => {
    api = await startApi('nwfl_picremoval');
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, api.db) });
    worker = new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, api.db) });
    await owner.connect();
    await worker.connect();
    pub = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    treasurer = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'elected') RETURNING id`);
  }, 120_000);
  beforeEach(() => openSets(api.db));
  afterAll(async () => {
    await owner?.end();
    await worker?.end();
    await api?.close();
  });

  describe('APPLY', () => {
    it('applies on top of the tree below it, once, adds its two tables, and can be taken back by the tests', async () => {
      const db = await freshDatabase('nwfl_picremoval_up');
      try {
        const names = () => withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), async (c) => (await c.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname));
        const below = await migrate(db, await treeBelow(`${db}-below`, NUMBER));
        expect(below.code, below.stderr).toBe(0);
        const before = await names();
        const up = await migrate(db, await treeBelow(`${db}-up`, NUMBER + 1));
        expect(up.code, up.stderr).toBe(0);
        expect((await names()).filter((name) => !before.includes(name))).toEqual(Object.keys(LISTED_REMOVAL).sort());
        await withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), async (c) => {
          const { rows } = await c.query(`SELECT c.relname, c.relrowsecurity AND c.relforcerowsecurity AS forced, p.polname FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid WHERE c.relname IN ('picture_clearing', 'picture_stray') ORDER BY 1`);
          expect(rows).toEqual(['picture_clearing', 'picture_stray'].map((relname) => ({ relname, forced: true, polname: 'lgn4_grants_only' })));
        });
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
        await dropDatabase(db);
      }
    });

    it('gives the app role the two calls and what the clearing writes, and nobody else anything', async () => {
      const { rows } = await owner.query<{ fn: string; who: string }>(`SELECT p.proname AS fn, a.grantee::regrole::text AS who FROM pg_proc p, aclexplode(p.proacl) a WHERE p.proname IN ('picture_take_down', 'picture_clear_unused', 'picture_set_clear', 'picture_sets_open') ORDER BY 1, 2`);
      expect(rows.map((r) => `${r.fn} ${r.who}`)).toEqual(['picture_clear_unused nwfl', 'picture_clear_unused nwfl_migrator', 'picture_set_clear nwfl_migrator', 'picture_sets_open nwfl_migrator', 'picture_take_down nwfl', 'picture_take_down nwfl_migrator']);
      for (const table of Object.keys(LISTED_REMOVAL)) expect(await outcome(worker, `SELECT 1 FROM ${table}`), table).toBe(DENIED);
      expect(await outcome(api.pool, `UPDATE picture_clearing SET night = night`)).toBe(DENIED);
      expect(await outcome(api.pool, `DELETE FROM picture_clearing`)).toBe(DENIED);
      expect(await outcome(api.pool, `UPDATE picture_stray SET first_night = first_night`)).toBe(DENIED);
      const { item, pictures } = await set();
      expect(await outcome(api.pool, `SELECT picture_set_clear($1, 'system:x', '{}', NULL)`, [item])).toBe(DENIED);
      expect(await outcome(api.pool, `UPDATE picture SET removed_at = now(), removed_by_sub = 'x', removal = 'taken_down' WHERE id = $1`, [pictures[0]])).toBe(DENIED);
      expect(await outcome(worker, DOWN, [pictures[0], 'asked', 'sub-x', ['nwfl-admin']])).toBe(DENIED);
      // When a delete last failed is the api's to write, and nobody else's.
      const failed = `UPDATE picture SET erase_failed_at = now() WHERE id = $1`;
      expect([await outcome(api.pool, failed, [pictures[0]]), await outcome(worker, failed, [pictures[0]])]).toEqual(['ok', DENIED]);
    });
  });

  describe('DOWN', () => {
    it.each<[string, string[], string]>([
      ["the set's office", PUB, 'pub'],
      ['the Admin', ['nwfl-admin'], 'none'],
      ['the Webmaster', ['nwfl-webmaster'], 'none'],
      ['an Admin with another office', ['nwfl-admin', ...TREASURER], 'treasurer'],
    ])('%s takes any picture of the set down, in every state of the set, for every reason', async (_who, groups, as) => {
      const states = ['draft', 'ready', 'approved', 'published', 'withdrawn', 'draft'];
      for (const [at, reason] of REASONS.entries()) {
        const made = await set();
        const id = made.pictures[0]!;
        const state = states[at]!;
        if (state === 'ready') await past(`UPDATE content_version SET status = 'ready', content_hash = sha256('x'), ready_at = now() WHERE id = $1`, [made.version]);
        if (state === 'approved') await past(APPROVED, [made.version]);
        if (state === 'published' || state === 'withdrawn') await publish(made, state);
        expect(await down(id, groups, reason), `${state} ${reason}`).toBe('ok');
        expect(await row(`SELECT removal, removed_by_sub FROM picture WHERE id = $1`, [id])).toEqual({ removal: 'taken_down', removed_by_sub: 'sub-x' });
        expect(await texts(id)).toEqual([{ caption: null, alt_text: null, credit: null, crop: 'center' }]);
        expect((await api.pool.query(`SELECT trace_id, actor_kind, actor_sub, acting_office_id, action, item_id, from_state, to_state, note, payload FROM audit_event WHERE subject_kind = 'picture' AND subject_id = $1`, [id])).rows).toEqual([
          { trace_id: TRACE, actor_kind: 'user', actor_sub: 'sub-x', acting_office_id: as === 'pub' ? pub : as === 'treasurer' ? treasurer : null, action: 'picture_taken_down', item_id: made.item, from_state: 'stored', to_state: 'removed', note: null, payload: { reason, versions: 1 } },
        ]);
      }
    });

    it('whoever holds another office: a published one alone, for the three reasons about a person', async () => {
      for (const reason of REASONS) {
        const made = await set();
        await publish(made);
        expect(await down(made.pictures[0]!, TREASURER, reason), reason).toBe(['asked', 'no_yes', 'private_detail'].includes(reason) ? 'ok' : DENIED);
      }
      const draft = await set();
      expect(await down(draft.pictures[0]!, TREASURER)).toBe(DENIED);
      const withdrawn = await set();
      await publish(withdrawn, 'withdrawn');
      expect(await down(withdrawn.pictures[0]!, TREASURER)).toBe(DENIED);
      // Published, but the picture is not in what is shown.
      const made = await set();
      await publish(made);
      const waiting = await storedPicture(api.pool, made.item);
      expect(await down(waiting, TREASURER)).toBe(DENIED);
    });

    it('nobody else, and no one is told whether there is such a picture', async () => {
      const made = await set();
      await publish(made);
      const id = made.pictures[0]!;
      for (const groups of [null, [], ['nwfl-members'], ['nwfl-members', 'nwfl-officers'], ['nwfl-office-treasurer'], ['nwfl-officers', 'nwfl-office-made-up']]) {
        expect(await down(id, groups), String(groups)).toBe(DENIED);
        expect(await down(randomUUID(), groups), String(groups)).toBe(DENIED);
      }
      expect(await down(randomUUID(), TREASURER)).toBe(DENIED);
      expect(await down(randomUUID(), PUB)).toBe(DENIED);
      expect(await down(randomUUID(), ['nwfl-admin'])).toBe(BAD_VALUE);
      for (const nobody of [null, '', ' ', '\u200b']) expect(await down(id, ['nwfl-admin'], 'asked', nobody)).toBe(DENIED);
      for (const reason of [null, '', 'ASKED', 'taken_down', 'she asked']) expect(await down(id, ['nwfl-admin'], reason)).toBe(BAD_VALUE);
      expect(await texts(id)).toEqual([expect.objectContaining({ caption: FACTS['caption'], credit: 'Robin Sample' })]);
    });

    it('takes the texts out of every version, leaves the other pictures theirs, and changes nothing the second time', async () => {
      const made = await set(2);
      const [gone, kept] = made.pictures as [string, string];
      await publish(made);
      const next = await insertId(api.pool, `INSERT INTO content_version (item_id, n, title, status, visibility, target_newsletter, target_email, created_by_sub, acting_office_id) VALUES ($1, 2, 'Made-up set', 'draft', 'public', false, false, 'sub-pub', $2) RETURNING id`, [made.item, pub]);
      await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [made.item, next]);
      await api.pool.query(`SELECT picture_set_carry($1, $2, 'sub-pub', $3, NULL)`, [made.version, next, PUB]);
      const done = async (reason: string) => (await row<{ done: boolean }>(DOWN, [gone, reason, 'sub-pub', PUB])).done;
      expect(await done('no_yes')).toBe(true);
      expect(await texts(gone)).toEqual([1, 2].map((): unknown => expect.objectContaining({ caption: null, alt_text: null, credit: null })));
      expect(await texts(kept)).toEqual([1, 2].map((): unknown => expect.objectContaining({ caption: FACTS['caption'], alt_text: FACTS['alt_text'], credit: 'Robin Sample' })));
      const was = await row<object>(`SELECT to_jsonb(p) AS p FROM picture p WHERE id = $1`, [gone]);
      expect(await done('other')).toBe(false);
      expect(await row<object>(`SELECT to_jsonb(p) AS p FROM picture p WHERE id = $1`, [gone])).toEqual(was);
      expect((await api.pool.query(`SELECT payload FROM audit_event WHERE subject_id = $1`, [gone])).rows).toEqual([{ payload: { reason: 'no_yes', versions: 2 } }]);
    });

    it('two at once: one does it, and one row says so', async () => {
      const made = await set();
      await publish(made);
      const both = await Promise.all([PUB, TREASURER].map(async (groups) => (await row<{ done: boolean }>(DOWN, [made.pictures[0], 'asked', 'sub-x', groups])).done));
      expect(both.sort()).toEqual([false, true]);
      expect((await api.pool.query(`SELECT 1 FROM audit_event WHERE subject_id = $1`, [made.pictures[0]])).rowCount).toBe(1);
    });

    it('takes the texts of one the clearing removed before, says so, and leaves the removal as it was', async () => {
      const made = await set();
      const id = made.pictures[0]!;
      await past(`UPDATE picture SET removed_at = '2026-01-01', removed_by_sub = 'system:x', removal = 'replaced' WHERE id = $1`, [id]);
      expect((await row<{ done: boolean }>(DOWN, [id, 'asked', 'sub-pub', PUB])).done).toBe(false);
      expect(await texts(id)).toEqual([expect.objectContaining({ caption: null, credit: null })]);
      expect(await row(`SELECT removal, removed_by_sub FROM picture WHERE id = $1`, [id])).toEqual({ removal: 'replaced', removed_by_sub: 'system:x' });
      expect((await api.pool.query(`SELECT action, payload FROM audit_event WHERE subject_id = $1`, [id])).rows).toEqual([{ action: 'picture_texts_blanked', payload: { reason: 'asked', versions: 1 } }]);
    });

    it("lets nothing else past the freeze: a removed picture's texts, all of them, by the owner alone", async () => {
      const made = await set(2);
      const [gone, shown] = made.pictures as [string, string];
      await publish(made);
      await past(`UPDATE picture SET removed_at = now(), removed_by_sub = 'system:x', removal = 'unused' WHERE id = $1`, [gone]);
      const all = `caption = NULL, alt_text = NULL, credit = NULL`;
      expect(await outcome(api.pool, `UPDATE picture_entry SET ${all} WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await outcome(owner, `UPDATE picture_entry SET caption = NULL, alt_text = NULL WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await outcome(owner, `UPDATE picture_entry SET ${all}, crop = 'top' WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await outcome(owner, `UPDATE picture_entry SET ${all} WHERE picture_id = $1`, [shown])).toBe(STATE);
      expect(await outcome(owner, `UPDATE picture_entry SET ${all} WHERE picture_id = $1`, [gone])).toBe('ok');
      const draft = await set();
      await down(draft.pictures[0]!, PUB);
      for (const back of [`caption = 'Back'`, `alt_text = 'Back again, in words'`, `credit = 'Robin Sample'`]) for (const db of [api.pool, owner]) expect(await outcome(db, `UPDATE picture_entry SET ${back} WHERE picture_id = $1`, [draft.pictures[0]]), back).toBe(STATE);
    });
  });

  it('CLEAR: marks what no version under way shows, as the system, and leaves the rest', async () => {
    const made = await set();
    await publish(made);
    const old = await storedPicture(api.pool, made.item);
    const fresh = await storedPicture(api.pool, made.item);
    await past(`UPDATE picture SET created_at = now() - interval '25 hours' WHERE id = $1`, [old]);
    expect(await row(`SELECT picture_clear_unused($1, '${TRACE}') AS n`, [made.item])).toEqual({ n: 1 });
    expect((await api.pool.query(`SELECT id FROM picture WHERE item_id = $1 AND removed_at IS NULL ORDER BY id`, [made.item])).rows).toEqual([made.pictures[0]!, fresh].sort().map((id) => ({ id })));
    expect((await api.pool.query(`SELECT actor_kind, actor_sub, action, trace_id, payload FROM audit_event WHERE subject_id = $1`, [old])).rows).toEqual([{ actor_kind: 'system', actor_sub: 'system:picture-clearing', action: 'picture_cleared', trace_id: TRACE, payload: { removal: 'unused' } }]);
    expect(await outcome(api.pool, `SELECT picture_clear_unused($1, NULL)`, [randomUUID()])).toBe(BAD_VALUE);
  });

  it('OPEN: sets open only while the app role may take a picture down, and can always be closed', async () => {
    const TAKE = 'FUNCTION picture_take_down(uuid, text, text, text[], text)';
    await openSets(api.db, false);
    await owner.query(`REVOKE EXECUTE ON ${TAKE} FROM nwfl`);
    try {
      await expect(openSets(api.db)).rejects.toMatchObject({ code: STATE, message: 'sets stay closed until the api can take a picture down' });
      await openSets(api.db, false);
    } finally {
      await owner.query(`GRANT EXECUTE ON ${TAKE} TO nwfl`);
    }
    await openSets(api.db);
    expect(await row(`SELECT picture_sets_are_open() AS open`, [])).toEqual({ open: true });
  });

  it('can be taken back by the undo helper, and applied again', async () => {
    const db = await freshDatabase('nwfl_picremoval_undo');
    try {
      expect((await migrate(db)).code).toBe(0);
      await rootOf(db, (root) => undoFrom(root, NUMBER));
      const again = await migrate(db);
      expect(again.code, again.stderr).toBe(0);
    } finally {
      await dropDatabase(db);
    }
  });
});
