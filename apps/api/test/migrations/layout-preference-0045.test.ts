// 0045 (COMPOSE C2-2, C2-7, C2-11): layout_preference, the layout choices the Editor keeps for later issues, and the
// choice each pin followed when its issue was frozen. In order:
//   AS WRITTEN  the F3 note in its header, the lock timeout first, no trigger, rule, domain, function or key action.
//   APPLY       fresh and on top of 0044, recorded once; exactly the one table, NOT_LISTED with its reason (no RLS), and
//               exactly its columns: no title, text, person or amount; a pin made before it has no choice.
//   RULES       one choice for a kind and one for a kind from an office; fixed words; ranks 1-7999; a pin holds a whole
//               choice or none, and never beside a place of its own; a frozen pin's choice never changes.
//   GRANTS      the app role reads, adds, changes and removes a choice, never whose it is; the worker has none of it.
//   F3          its key NO ACTION both ways; no trigger, rule or domain; created_at now() its only default.
// Every value is made up.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, treeBelow, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0045_layout_preference.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY = '23503';
const NOT_PERMITTED = '42501';
const FROZEN = '55000';
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

/** The table 0045 adds, left without RLS, with the reason (rls-0037's NOT_LISTED rule). */
export const NOT_LISTED_0045: Record<string, string> = {
  layout_preference: 'ids, a rank and fixed words only: no title, text, person or amount',
};

describe('0045 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note in its header: row security, key actions, triggers, domain CHECKs and defaults', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    for (const said of [/F3/, /NOT_LISTED/, /NO ACTION/, /no trigger/i, /domain/i, /created_at/, /edition_item/]) expect(header).toMatch(said);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain, function or ON DELETE / ON UPDATE action, changes no row, and alters edition_item and the audit subjects alone', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|FUNCTION|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s/i);
    expect(body).not.toMatch(/ALTER\s+TABLE\s+(?!(edition_item|audit_event)\b)/i);
    expect(body.match(/ALTER\s+TABLE\s+audit_event[^;]*/gi)?.every((change) => /CONSTRAINT audit_event_subject_kind_check/.test(change))).toBe(true);
    expect(body).not.toMatch(/\b(UPDATE\s+\w+\s+SET|DELETE\s+FROM|INSERT\s+INTO)\b/i);
  });
});

describe.skipIf(!live)('schema after COMPOSE C2 (0045)', () => {
  let fresh: string;
  let upgraded: string;
  let app: pg.Pool;
  let worker: pg.Client;
  let owner: pg.Client;
  let office: string;
  let oldPin: string;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (client: pg.Pool | pg.Client): Promise<string> => {
    n += 1;
    return (
      await one<{ id: string }>(
        client,
        `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 45, $2, 'Made-up issue', 'regular', '2035-02-01', '2035-03-31', 'collecting') RETURNING id`,
        [`2036-${String(n).padStart(2, '0')}`, n],
      )
    ).id;
  };
  /** A piece with a version, ready to pin. */
  const piece = async (client: pg.Pool | pg.Client, officeId: string): Promise<{ item: string; version: string }> => {
    n += 1;
    const item = (await one<{ id: string }>(client, `INSERT INTO content_item (slug, kind, office_id) VALUES ($1, 'article', $2) RETURNING id`, [`pref-${n}`, officeId])).id;
    const version = (
      await one<{ id: string }>(
        client,
        `INSERT INTO content_version (item_id, n, title, visibility, body_ast, created_by_sub, acting_office_id) VALUES ($1, 1, 'Made-up piece', 'public', '{"blocks":[]}', 'sub-author', $2) RETURNING id`,
        [item, officeId],
      )
    ).id;
    return { item, version };
  };
  const ADD = `INSERT INTO layout_preference (id, kind, office_id, section, rank, size) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5)`;
  const PIN = `INSERT INTO edition_item (edition_id, item_id, version_id, section, position, size, choice_section, choice_rank, choice_size) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_pref0045_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`migrate failed: ${all.stderr}`);
    upgraded = await freshDatabase('nwfl_pref0045_up');
    const at44 = await migrate(upgraded, await treeBelow(`${upgraded}-at44`, 45));
    if (at44.code !== 0) throw new Error(`migrate to 0044 failed: ${at44.stderr}`);
    const early = new pg.Client({ connectionString: urlFor(APP, APP_PW, upgraded) });
    await early.connect();
    try {
      office = (await one<{ id: string }>(early, `INSERT INTO office (slug, title, kind) VALUES ('secretary', 'Secretary', 'elected') RETURNING id`)).id;
      oldPin = await edition(early);
      const { item, version } = await piece(early, office);
      await early.query(`INSERT INTO edition_item (edition_id, item_id, version_id) VALUES ($1, $2, $3)`, [oldPin, item, version]);
    } finally {
      await early.end();
    }
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate 0044 -> head failed: ${up.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
    worker = new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, upgraded) });
    await worker.connect();
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await worker?.end();
    for (const db of [fresh, upgraded]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  it('applies fresh and on top of 0044, recorded once; a pin made before it has no choice', async () => {
    for (const db of [fresh, upgraded]) {
      const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
      await client.connect();
      try {
        expect((await client.query(`SELECT filename FROM schema_migrations WHERE filename LIKE '0045_%'`)).rows).toEqual([{ filename: FILE }]);
      } finally {
        await client.end();
      }
    }
    expect(await one(app, `SELECT section, choice_section, choice_rank, choice_size FROM edition_item WHERE edition_id = $1`, [oldPin])).toEqual({
      section: null,
      choice_section: null,
      choice_rank: null,
      choice_size: null,
    });
  });

  it('adds exactly the one table, NOT_LISTED with its reason, and exactly its columns', async () => {
    const names = async (client: pg.Client): Promise<string[]> =>
      (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
    const at44 = await freshDatabase('nwfl_pref0045_at44');
    try {
      const run = await migrate(at44, await treeBelow(`${at44}-tree`, 45));
      expect(run.code, run.stderr).toBe(0);
      const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, at44) });
      await client.connect();
      try {
        const before = new Set(await names(client));
        const to45 = await migrate(at44, await treeBelow(`${at44}-tree45`, 46));
        expect(to45.code, to45.stderr).toBe(0);
        expect((await names(client)).filter((t) => !before.has(t))).toEqual(Object.keys(NOT_LISTED_0045));
      } finally {
        await client.end();
      }
    } finally {
      await dockerExec(['sh', '-c', `rm -rf /tmp/${at44}-*`]);
      await dropDatabase(at44);
    }
    expect(await one(owner, `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'layout_preference'`)).toEqual({ relrowsecurity: false, relforcerowsecurity: false });
    const { rows } = await owner.query<{ c: string; t: string }>(
      `SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'layout_preference' ORDER BY ordinal_position`,
    );
    expect(rows.map((r) => `${r.c} ${r.t}`)).toEqual(['id uuid', 'kind text', 'office_id uuid', 'section text', 'rank smallint', 'size text', 'created_at timestamp with time zone']);
  });

  it('keeps one choice for a kind and one for a kind from an office, in fixed words and ranks 1-7999', async () => {
    expect(await sqlstate(app, ADD, ['minutes', null, 'front', 1, 'normal'])).toBe('ok');
    expect(await sqlstate(app, ADD, ['minutes', null, 'end', 2, 'normal'])).toBe(UNIQUE_VIOLATION);
    expect(await sqlstate(app, ADD, ['minutes', office, 'end', 7999, 'large'])).toBe('ok');
    expect(await sqlstate(app, ADD, ['minutes', office, 'end', 3, 'large'])).toBe(UNIQUE_VIOLATION);
    expect(await sqlstate(app, ADD, ['article', '6a1f0c8e-0000-4000-8000-000000000045', 'end', 3, 'large'])).toBe(FOREIGN_KEY);
    for (const bad of [
      ['poem', null, 'front', 1, 'normal'],
      ['article', null, 'back', 1, 'normal'],
      ['article', null, 'front', 0, 'normal'],
      ['article', null, 'front', 8000, 'normal'],
      ['article', null, 'front', 1, 'huge'],
    ]) {
      expect(await sqlstate(app, ADD, bad), JSON.stringify(bad)).toBe(CHECK_VIOLATION);
    }
  });

  it('a pin holds a whole choice or none, never beside its own place; a frozen pin\'s choice never changes', async () => {
    const ed = await edition(app);
    const pin = async (place: unknown[]): Promise<string> => {
      const { item, version } = await piece(app, office);
      return sqlstate(app, PIN, [ed, item, version, ...place]);
    };
    expect(await pin([null, null, null, 'front', 4001, 'small'])).toBe('ok');
    expect(await pin(['end', 1, 'normal', null, null, null])).toBe('ok');
    expect(await pin([null, null, null, null, null, null])).toBe('ok');
    expect(await pin([null, null, null, 'front', null, 'small'])).toBe(CHECK_VIOLATION);
    expect(await pin(['end', 2, 'normal', 'front', 1, 'small'])).toBe(CHECK_VIOLATION);
    expect(await pin([null, null, null, 'back', 1, 'small'])).toBe(CHECK_VIOLATION);
    expect(await pin([null, null, null, 'front', 0, 'small'])).toBe(CHECK_VIOLATION);
    expect(await pin([null, null, null, 'front', 1, 'huge'])).toBe(CHECK_VIOLATION);
    await app.query(`UPDATE edition SET status = 'proof' WHERE id = $1`, [ed]);
    expect(await sqlstate(app, `UPDATE edition_item SET choice_section = 'end' WHERE edition_id = $1 AND choice_section IS NOT NULL`, [ed])).toBe(FROZEN);
  });

  it('lets the app role read, add, change and remove a choice, never whose it is; the worker has none of it', async () => {
    expect(await sqlstate(app, `UPDATE layout_preference SET section = 'notes', rank = 5, size = 'small' WHERE office_id IS NULL`)).toBe('ok');
    for (const column of ['id', 'kind', 'office_id', 'created_at']) expect(await sqlstate(app, `UPDATE layout_preference SET ${column} = ${column}`), column).toBe(NOT_PERMITTED);
    expect(await sqlstate(app, `DELETE FROM layout_preference WHERE office_id IS NULL`)).toBe('ok');
    expect(await sqlstate(app, `TRUNCATE layout_preference`)).toBe(NOT_PERMITTED);
    expect(await sqlstate(worker, `SELECT 1 FROM layout_preference`)).toBe(NOT_PERMITTED);
  });

  it('audits a saved choice as a subject, every earlier subject still, and nothing else', async () => {
    const audit = (kind: string) => sqlstate(app, `INSERT INTO audit_event (actor_kind, actor_groups, action, subject_kind, subject_id) VALUES ('system', '{}', 'made_up', $1, 'x')`, [kind]);
    for (const kind of ['layout_preference', 'content_item', 'content_version', 'stored_file', 'edition', 'event_series', 'event_occurrence', 'venue', 'office', 'office_term', 'member_account', 'signup_request',
      'redaction_policy', 'redaction_change', 'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list', 'treasurer_report', 'membership_stats']) expect(await audit(kind), kind).toBe('ok');
    expect(await audit('poem')).toBe(CHECK_VIOLATION);
  });

  it('F3: its key NO ACTION both ways, no trigger, rule or domain, created_at now() its only default', async () => {
    const at = `'layout_preference'::regclass`;
    expect((await owner.query(`SELECT confdeltype::text AS del, confupdtype::text AS upd, confrelid::regclass::text AS ref FROM pg_constraint WHERE contype = 'f' AND conrelid = ${at}`)).rows).toEqual([
      { del: 'a', upd: 'a', ref: 'office' },
    ]);
    expect((await owner.query(`SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgrelid = ${at}`)).rowCount).toBe(0);
    expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class = ${at}`)).rowCount).toBe(0);
    expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    const { rows } = await owner.query(
      `SELECT a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE d.adrelid = ${at} OR (d.adrelid = 'edition_item'::regclass AND a.attname LIKE 'choice_%')`,
    );
    expect(rows).toEqual([{ col: 'created_at', def: 'now()' }]);
  });
});
