// The picture sets' migration (event pictures): sets, pictures, their facts and places, and removal. Its number is
// read from its file name, so it can be renumbered without touching this file. In order:
//   AS WRITTEN  the F3 note in its header, the lock timeout first, no key action, rule or domain, no row of ours changed.
//   APPLY       fresh and on top of the tree below it, once; exactly five tables, each under 0037's row security.
//   GRANTS      what the app role may write, column by column; the worker reaches none of it.
//   PICTURE     an id is used once and never leaves; reserved, stored with all five copies, removed, erased.
//   CLOSED      sets start closed, and only the schema's owner opens them, audited; closed, none moves on and none is served.
//   READY       every fact answered, or the version does not become ready; asked again at approval and at publishing.
//   RULES       people who have not said yes, names under a public picture: each answer is one row the Admin switches, never a second migration.
//   FREEZE      nothing about a picture changes from "ready" on, but the blanking of a removed picture's texts.
//   NEWSLETTER  a set never goes to the newsletter, an edition, its layout, every issue or email; its kind never changes.
//   CARRY       a version made from the live one keeps its pictures, but for a removed one.
//   REMOVAL     take down (any officer, at once, for good), blank, and the clearing of pictures nothing shows any more.
//   SERVED      who is given a picture, failing closed.
//   RACES       two sessions at once: a freeze, a take-down and a carry wait for each other; READ COMMITTED only.
//   F3          keys, triggers, defaults; a failing CHECK shows no row, to the app role or the owner.
// Every name, text and id here is made up.
import { createClient, createRouterTransport } from '@connectrpc/connect';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PictureStoreService } from '../../src/gen/media/pictures/v1/picture_store_pb.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, treeBelow, url, urlFor, withClient } from '../helpers/pg.js';
import { BLANK, KEPT, SYMBOLS } from '../helpers/seen-texts.js';
import { seenText } from '../../src/platform/seen.js';
import { png } from '../helpers/made-up-pictures.js';
import { REMOVALS, grantRemovals } from '../helpers/picture-grants.js';
import { FakePictureStore, putParts } from '../helpers/picture-store.js';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');
const FILE = readdirSync(DIR).find((name) => name.endsWith('_picture_sets.sql')) ?? 'missing_picture_sets.sql';
const NUMBER = Number.parseInt(FILE, 10);
/** The file that writes three of its functions again (picture-removal.test.ts). Here they are as this one made them. */
const NEXT = Number.parseInt(readdirSync(DIR).find((name) => name.endsWith('_picture_removal.sql')) as string, 10);

const CHECK = '23514';
const NOT_NULL = '23502';
const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const DENIED = '42501';
const STATE = '55000';
const BAD_VALUE = '22023';

/** The tables it adds, all under row security (rls-0037's LISTED rule), each with the reason. */
export const LISTED_PICTURES: Record<string, string> = {
  picture: "an officer's sub: who sent it and who removed it",
  picture_entry: 'the caption, the alternative text and the credit an officer types',
  picture_place: 'ids and fixed words; under the same rule as the entry it belongs to',
  picture_rendition: 'sizes and hashes; under the same rule as the picture it belongs to',
  picture_rule: "the Admin's sub",
};
const TABLES = Object.keys(LISTED_PICTURES).sort();

describe('the picture sets migration as written', () => {
  const sql = (): string => readFileSync(path.join(DIR, FILE), 'utf8');
  const executable = (): string => sql().replace(/--[^\n]*/g, '');

  it('carries the F3 note in its header: row security, key actions, triggers, domain CHECKs and defaults', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    for (const said of [/F3/, /LISTED/, /NO ACTION/, /[Tt]riggers/, /[Nn]o domain/, /[Dd]efaults/, /people who have not said yes/, /may a public text name/]) expect(header).toMatch(said);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no key action, rule or domain, and alters only its own tables, the item kinds and the audit subjects', () => {
    const body = executable();
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT|NO)/i);
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(RULE|DOMAIN)/i);
    // It replaces no function of an earlier file.
    expect(body).not.toMatch(/OR\s+REPLACE/i);
    const altered = [...body.matchAll(/ALTER\s+TABLE\s+(\w+)\s+(\w+\s+\w+(?:\s+\w+)?)/gi)].map((m) => [m[1]!, m[2]!.replace(/\s+/g, ' ')] as const).filter(([table]) => !TABLES.includes(table));
    expect(altered).toEqual([
      ['content_item', 'DROP CONSTRAINT content_item_kind_check'],
      ['content_item', 'ADD CONSTRAINT content_item_kind_check'],
      ['audit_event', 'DROP CONSTRAINT audit_event_subject_kind_check'],
      ['audit_event', 'ADD CONSTRAINT audit_event_subject_kind_check'],
    ]);
  });
});

/** A session's outcome: 'ok', or the SQLSTATE; `message` keeps the words. */
interface Outcome {
  code: string;
  message: string;
  detail: string | undefined;
}
const run = async (db: pg.Pool | pg.Client | pg.PoolClient, sql: string, values: unknown[] = []): Promise<Outcome> => {
  try {
    await db.query(sql, values);
    return { code: 'ok', message: '', detail: undefined };
  } catch (error) {
    const e = error as pg.DatabaseError;
    return { code: e.code ?? 'no-code', message: e.message, detail: e.detail };
  }
};
const code = async (db: pg.Pool | pg.Client | pg.PoolClient, sql: string, values: unknown[] = []): Promise<string> => (await run(db, sql, values)).code;

describe.skipIf(!live)('the picture sets migration, live', () => {
  let api: Api;
  let pool: pg.Pool;
  let owner: pg.Client;
  let worker: pg.Client;
  let office: string;
  let series: string;
  let n = 0;

  const one = async <T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T> => (await pool.query<T>(sql, values)).rows[0] as T;

  /** Every fact answered, as an officer who asked everyone would answer it. */
  const FACTS: Record<string, unknown> = {
    caption: 'Lunch in Pensacola, October 2026',
    alt_text: 'Six people talking around a long table by a window',
    taken_month: '2026-10-01',
    people: 'nobody',
    names_in_text: 'none',
    child: 'no',
    taken_at_home: 'no',
    private_details: 'none',
    rights: 'own',
    audience: 'public',
  };
  const AGREED = { people: 'all_agreed', consent_how: 'in_person', consent_on: '2026-10-05' };

  const reserve = async (item: string, id: string = randomUUID()): Promise<string> => {
    await pool.query(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, $3, 1000, 'sub-pub')`, [id, item, randomBytes(32)]);
    return id;
  };
  const COPIES: Array<[string, string, number]> = [
    ['webp_512', 'image/webp', 512],
    ['webp_1024', 'image/webp', 1024],
    ['webp_1600', 'image/webp', 1600],
    ['jpeg_1024', 'image/jpeg', 1024],
    ['jpeg_2048', 'image/jpeg', 2048],
  ];
  const COPY = `INSERT INTO picture_rendition (picture_id, rendition, mime_type, width, height, size_bytes, sha256) VALUES ($1, $2, $3, $4, $5, 900, $6)`;
  const copies = async (id: string, which = COPIES): Promise<void> => {
    for (const [rendition, mime, edge] of which) await pool.query(COPY, [id, rendition, mime, edge, Math.round(edge * 0.75), randomBytes(32)]);
  };
  const STORED = `UPDATE picture SET stored_at = now(), pipeline_version = 'made-up-1' WHERE id = $1`;
  const picture = async (item: string): Promise<string> => {
    const id = await reserve(item);
    await copies(id);
    await pool.query(STORED, [id]);
    return id;
  };
  const enter = (db: pg.Pool | pg.Client | pg.PoolClient, item: string, version: string, id: string, position: number, facts: Record<string, unknown> = {}): Promise<Outcome> => {
    const all = { ...FACTS, ...facts };
    const names = Object.keys(all);
    return run(db, `INSERT INTO picture_entry (version_id, picture_id, item_id, position, ${names.join(', ')}) VALUES ($1, $2, $3, $4, ${names.map((_, at) => `$${at + 5}`).join(', ')})`, [
      version,
      id,
      item,
      position,
      ...Object.values(all),
    ]);
  };
  interface Set {
    item: string;
    version: string;
    pictures: string[];
  }
  const emptySet = async (visibility = 'public', kind = 'picture_set'): Promise<Set> => {
    n += 1;
    const item = await insertId(pool, `INSERT INTO content_item (slug, kind, office_id) VALUES ($1, $2, $3) RETURNING id`, [`set-${n}`, kind, office]);
    const version = await insertId(pool, `INSERT INTO content_version (item_id, n, title, visibility, created_by_sub, acting_office_id) VALUES ($1, 1, $2, $3, 'sub-pub', $4) RETURNING id`, [
      item,
      `Made-up lunch ${n}`,
      visibility,
      office,
    ]);
    await pool.query(`INSERT INTO content_version_editor (version_id, subject) VALUES ($1, 'sub-pub')`, [version]);
    await pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [item, version]);
    return { item, version, pictures: [] };
  };
  /** A draft set with `count` pictures, every fact answered but for what `facts` changes. */
  const set = async (count = 1, facts: Record<string, unknown> = {}, visibility = 'public'): Promise<Set> => {
    const made = await emptySet(visibility);
    for (let at = 1; at <= count; at += 1) {
      const id = await picture(made.item);
      const entered = await enter(pool, made.item, made.version, id, at, facts);
      if (entered.code !== 'ok') throw new Error(`${entered.code}: ${entered.message}`);
      made.pictures.push(id);
    }
    return made;
  };
  const ready = (version: string, db: pg.Pool | pg.Client | pg.PoolClient = pool): Promise<Outcome> => run(db, `UPDATE content_version SET status = 'ready', content_hash = $2, ready_at = now() WHERE id = $1`, [version, randomBytes(32)]);
  const clear = (version: string): Promise<Outcome> =>
    run(pool, `UPDATE content_version SET status = 'cleared', approved_at = now(), approved_by_sub = 'sub-treasurer', approval_kind = 'normal', public_ast = '{"blocks":[]}' WHERE id = $1`, [version]);
  const publish = async (made: Set, steps = true): Promise<void> => {
    for (const step of steps ? [await ready(made.version), await clear(made.version)] : []) if (step.code !== 'ok') throw new Error(`${step.code}: ${step.message}`);
    // One transaction, the live version repointed before the old one is superseded, as Publish does it.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`, [made.version]);
      const was = (await client.query<{ state: string; live: string | null }>(`SELECT state, live_version_id AS live FROM content_item WHERE id = $1`, [made.item])).rows[0]!;
      if (was.state === 'draft') await client.query(`UPDATE content_item SET state = 'ready' WHERE id = $1`, [made.item]);
      await client.query(`UPDATE content_item SET state = 'published', live_version_id = $2, working_version_id = NULL, withdrawn_at = NULL WHERE id = $1`, [made.item, made.version]);
      if (was.live !== null) await client.query(`UPDATE content_version SET status = 'superseded' WHERE id = $1`, [was.live]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  const published = async (count = 1, facts: Record<string, unknown> = {}, visibility = 'public'): Promise<Set> => {
    const made = await set(count, facts, visibility);
    await publish(made);
    return made;
  };
  const problems = async (version: string, visibility = 'public'): Promise<string[]> =>
    (await pool.query<{ problem: string }>(`SELECT problem FROM picture_set_problems($1, $2) ORDER BY 1`, [version, visibility])).rows.map((row) => row.problem);

  const OFFICER = ['nwfl-members', 'nwfl-officers'];
  const PUB = [...OFFICER, 'nwfl-office-publications'];
  const TAKE_DOWN = `SELECT picture_take_down($1, $2, $3, $4, $5, NULL) AS done`;
  const takeDown = async (id: string, blank = false): Promise<boolean> => (await one<{ done: boolean }>(TAKE_DOWN, [id, blank, null, 'sub-officer', OFFICER])).done;
  const CARRY = `SELECT picture_set_carry($1, $2, $3, $4, NULL) AS n`;
  /** Opens or closes the sets, as the owner: the system step a release takes. */
  const setsOpen = (open: boolean): Promise<unknown> => owner.query(`SELECT picture_sets_open($1, 'system:made-up-release', NULL)`, [open]);
  const RULE = `SELECT picture_rule_set($1, $2, $3, $4, NULL)`;
  const rule = (people: string, names: string): Promise<unknown> => pool.query(RULE, [people, names, 'sub-admin', ['nwfl-members', 'nwfl-admin']]);
  /** The next version of a published set, as newVersion makes one. */
  const nextVersion = async (made: Set, sub = 'sub-pub'): Promise<string> => {
    const version = await insertId(
      pool,
      `INSERT INTO content_version (item_id, n, title, visibility, created_by_sub, acting_office_id) SELECT item_id, n + 1, title, visibility, $2, acting_office_id FROM content_version WHERE id = $1 RETURNING id`,
      [made.version, sub],
    );
    await pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [made.item, version]);
    return version;
  };
  const entries = async (version: string) =>
    (await pool.query(`SELECT to_jsonb(e) - 'version_id' - 'position' AS facts, position FROM picture_entry e WHERE version_id = $1 ORDER BY e.position`, [version])).rows as { facts: Record<string, unknown>; position: number }[];
  /** A state no step can make, written as the superuser with the triggers off. */
  const pastTheGuards = async (sql: string, values: unknown[]): Promise<void> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    await withClient(target.toString(), async (c) => {
      await c.query(`SET session_replication_role = replica`);
      await c.query(sql, values);
    });
  };
  const served = async (id: string, audience: string): Promise<boolean> => (await one<{ ok: boolean }>(`SELECT picture_servable($1, $2) AS ok`, [id, audience])).ok;

  beforeAll(async () => {
    api = await startApi('nwfl_pictures', { below: NEXT });
    pool = api.pool;
    await grantRemovals(api.db);
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, api.db) });
    worker = new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, api.db) });
    await owner.connect();
    await worker.connect();
    office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'elected') RETURNING id`);
    series = await insertId(pool, `INSERT INTO event_series (slug, title, category, recurrence, area, starts_on) VALUES ('made-up-lunch', 'Made-up lunch', 'lunch', 'FREQ=MONTHLY;BYDAY=2FR', 'elsewhere', '2026-01-09') RETURNING id`);
  }, 120_000);
  beforeEach(async () => {
    await setsOpen(true);
    await rule('agreed_only', 'none');
  });
  afterAll(async () => {
    await owner?.end();
    await worker?.end();
    await api?.close();
  });

  describe('APPLY', () => {
    it('applies on top of the tree below it, once, and adds exactly its five tables', async () => {
      const db = await freshDatabase('nwfl_pictures_up');
      try {
        const names = (): Promise<string[]> =>
          withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), async (c) => (await c.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname));
        const below = await migrate(db, await treeBelow(`${db}-below`, NUMBER));
        expect(below.code, below.stderr).toBe(0);
        const before = new Set(await names());
        const up = await migrate(db, await treeBelow(`${db}-up`, NUMBER + 1));
        expect(up.code, up.stderr).toBe(0);
        expect((await names()).filter((name) => !before.has(name))).toEqual(TABLES);
        await withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), async (c) => {
          expect((await c.query(`SELECT filename FROM schema_migrations WHERE filename = $1`, [FILE])).rowCount).toBe(1);
          // The stricter answer to both open questions, until the Admin records another.
          expect((await c.query(`SELECT people, names, sets_open, set_by_sub FROM picture_rule`)).rows).toEqual([{ people: 'agreed_only', names: 'none', sets_open: false, set_by_sub: null }]);
        });
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
        await dropDatabase(db);
      }
    });

    it.each([
      ['content_item', 'content_item_kind_check', 'kind', `ARRAY['article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page', 'poem']`],
      ['content_item', 'content_item_kind_check', 'kind', `ARRAY['article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document']`],
      ['audit_event', 'audit_event_subject_kind_check', 'subject_kind', `ARRAY['content_item', 'poem']`],
    ])('stops, and leaves nothing, when the list in %s is not the one it adds to', async (table, name, column, words) => {
      const db = await freshDatabase('nwfl_pictures_list');
      try {
        expect((await migrate(db, await treeBelow(`${db}-below`, NUMBER))).code).toBe(0);
        await withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), (c) => c.query(`ALTER TABLE ${table} DROP CONSTRAINT ${name}, ADD CONSTRAINT ${name} CHECK (${column} = ANY (${words})) NOT VALID`));
        const up = await migrate(db, await treeBelow(`${db}-up`, NUMBER + 1));
        expect(up.code).not.toBe(0);
        expect(`${up.stdout}${up.stderr}`).toContain(`${name} is not the list this file adds to`);
        await withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), async (c) => expect((await c.query(`SELECT to_regclass('picture') AS t`)).rows).toEqual([{ t: null }]));
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
        await dropDatabase(db);
      }
    });

    it("forces row security on all five, each with 0037's one policy", async () => {
      const { rows } = await owner.query(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, p.polname, p.polcmd::text AS cmd, p.polpermissive, p.polroles::text AS roles, pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS chk
           FROM pg_class c LEFT JOIN pg_policy p ON p.polrelid = c.oid WHERE c.relname = ANY ($1) ORDER BY 1`,
        [TABLES],
      );
      expect(rows).toEqual(TABLES.map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true, polname: 'lgn4_grants_only', cmd: '*', polpermissive: true, roles: '{0}', qual: 'true', chk: 'true' })));
    });
  });

  describe('GRANTS', () => {
    it('lets the app role write exactly these columns, and delete only what a draft is made of', async () => {
      const { rows } = await owner.query<{ t: string; p: string; cols: string }>(
        `SELECT table_name AS t, privilege_type AS p, string_agg(column_name, ',' ORDER BY column_name) AS cols FROM information_schema.column_privileges
          WHERE grantee = 'nwfl' AND table_name = ANY ($1) AND privilege_type <> 'SELECT' GROUP BY 1, 2 ORDER BY 1, 2`,
        [TABLES],
      );
      const facts = 'alt_text,audience,caption,child,consent_how,consent_office_id,consent_on,credit,crop,names_in_text,people,position,private_details,rights,series_id,taken_at_home,taken_month';
      expect(rows.map((r) => `${r.t} ${r.p} ${r.cols}`)).toEqual([
        'picture INSERT created_by_sub,id,item_id,upload_bytes,upload_sha256',
        'picture UPDATE pipeline_version,store_erased_at,stored_at',
        `picture_entry INSERT ${[...facts.split(','), 'item_id', 'picture_id', 'version_id'].sort().join(',')}`,
        `picture_entry UPDATE ${facts}`,
        'picture_place INSERT picture_id,place,series_id,version_id',
        'picture_rendition INSERT height,mime_type,picture_id,rendition,sha256,size_bytes,width',
      ]);
      const whole = await owner.query<{ t: string; p: string }>(`SELECT table_name AS t, privilege_type AS p FROM information_schema.table_privileges WHERE grantee = 'nwfl' AND table_name = ANY ($1) ORDER BY 1, 2`, [TABLES]);
      expect(whole.rows.map((r) => `${r.t} ${r.p}`)).toEqual(['picture SELECT', 'picture_entry DELETE', 'picture_entry SELECT', 'picture_place DELETE', 'picture_place SELECT', 'picture_rendition SELECT', 'picture_rule SELECT']);
    });

    it('gives the app role no take-down and no clearing until the api calls them', async () => {
      const fresh = await freshDatabase('nwfl_pictures_acl');
      try {
        expect((await migrate(fresh, await treeBelow(`${fresh}-below`, NEXT))).code).toBe(0);
        const may = (role: string, password: string): Promise<boolean[]> =>
          withClient(urlFor(role, password, fresh), async (c) => (await c.query<{ ok: boolean }>(`SELECT has_function_privilege(current_user, f, 'EXECUTE') AS ok FROM unnest($1::text[]) f`, [[...REMOVALS, 'picture_servable(uuid, text)']])).rows.map((r) => r.ok));
        expect(await may(APP, APP_PW)).toEqual([false, false, true]);
        expect(await may(MIGRATOR, MIGRATOR_PW)).toEqual([true, true, true]);
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${fresh}-*`]);
        await dropDatabase(fresh);
      }
    });

    it('gives the worker nothing, and nobody but the app role a call', async () => {
      for (const table of TABLES) expect(await code(worker, `SELECT 1 FROM ${table}`), table).toBe(DENIED);
      const { rows } = await owner.query<{ fn: string; acl: string }>(
        `SELECT p.proname AS fn, coalesce(array_to_string(ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a ORDER BY 1), ','), '') AS acl
           FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND (p.proname LIKE 'picture%' OR p.proname LIKE '%picture_set%') ORDER BY 1`,
      );
      const called = ['picture_draft_only', 'picture_read_committed', 'picture_rule_refuses', 'picture_rule_set', 'picture_servable', 'picture_set_carry', 'picture_set_clear', 'picture_set_problems', 'picture_set_step', 'picture_sets_are_open', 'picture_sets_hold', 'picture_take_down', 'picture_text_letters'];
      expect(rows.length).toBeGreaterThan(called.length);
      for (const { fn, acl } of rows) expect(`${fn} ${acl}`).toBe(`${fn} ${called.includes(fn) ? 'nwfl,nwfl_migrator' : 'nwfl_migrator'}`);
    });
  });

  describe('PICTURE', () => {
    it('is kept for a picture set only, under a chosen id that no other picture ever had', async () => {
      const made = await emptySet();
      const article = await emptySet('public', 'article');
      const id = await reserve(made.item);
      await expect(reserve(made.item, id)).rejects.toMatchObject({ code: UNIQUE });
      await expect(reserve(article.item)).rejects.toMatchObject({ code: STATE });
      await expect(reserve(randomUUID())).rejects.toMatchObject({ code: STATE });
    });

    it('never leaves: no role deletes or empties it, so a removed id cannot come back', async () => {
      const made = await set();
      const id = made.pictures[0]!;
      await takeDown(id);
      expect(await code(pool, `DELETE FROM picture WHERE id = $1`, [id])).toBe(DENIED);
      expect(await code(owner, `DELETE FROM picture WHERE id = $1`, [id])).toBe(STATE);
      expect(await code(owner, `TRUNCATE picture CASCADE`)).toBe(STATE);
      await expect(reserve(made.item, id)).rejects.toMatchObject({ code: UNIQUE });
      expect(await code(pool, `UPDATE picture SET stored_at = now() WHERE id = $1`, [id])).toBe(STATE);
      expect(await code(owner, `UPDATE picture SET removed_at = NULL, removed_by_sub = NULL, removal = NULL WHERE id = $1`, [id])).toBe(STATE);
    });

    it('is stored only with all five copies, dated as it happens, and once', async () => {
      const made = await emptySet();
      const id = await reserve(made.item);
      expect(await code(pool, STORED, [id])).toBe(STATE);
      await copies(id, COPIES.slice(0, 4));
      expect(await code(pool, STORED, [id])).toBe(STATE);
      await copies(id, COPIES.slice(4));
      expect(await code(pool, `UPDATE picture SET stored_at = now() WHERE id = $1`, [id])).toBe(CHECK);
      expect(await code(pool, `UPDATE picture SET stored_at = now() - interval '1 hour', pipeline_version = 'x' WHERE id = $1`, [id])).toBe(STATE);
      expect(await code(pool, STORED, [id])).toBe('ok');
      expect(await code(pool, STORED, [id])).toBe(STATE);
      expect(await code(pool, `UPDATE picture SET pipeline_version = 'other' WHERE id = $1`, [id])).toBe(STATE);
    });

    it('keeps its copies as the store gave them: a known name, its own type, never larger than its edge, none added or changed later', async () => {
      const made = await emptySet();
      const id = await reserve(made.item);
      const add = (rendition: string, mime: string, width: number, height: number) => code(pool, COPY, [id, rendition, mime, width, height, randomBytes(32)]);
      expect(await add('webp_9999', 'image/webp', 10, 10)).toBe(CHECK);
      expect(await add('webp_512', 'image/jpeg', 10, 10)).toBe(CHECK);
      expect(await add('webp_512', 'image/webp', 513, 10)).toBe(CHECK);
      expect(await add('webp_512', 'image/webp', 10, 513)).toBe(CHECK);
      expect(await add('webp_512', 'image/webp', 0, 10)).toBe(CHECK);
      for (const [rendition, mime, edge] of COPIES) expect(await add(rendition, mime, 10, edge + 1), rendition).toBe(CHECK);
      expect(await add('webp_512', 'image/webp', 512, 384)).toBe('ok');
      expect(await add('webp_512', 'image/webp', 512, 384)).toBe(UNIQUE);
      await copies(id, COPIES.slice(1));
      await pool.query(STORED, [id]);
      expect(await add('webp_1024', 'image/webp', 10, 10)).toBe(STATE);
      expect(await code(owner, `UPDATE picture_rendition SET width = 1 WHERE picture_id = $1`, [id])).toBe(STATE);
      expect(await code(owner, `DELETE FROM picture_rendition WHERE picture_id = $1`, [id])).toBe(STATE);
      expect(await code(owner, `TRUNCATE picture_rendition`)).toBe(STATE);
      const removed = await reserve(made.item);
      await takeDown(removed);
      expect(await code(pool, COPY, [removed, 'webp_512', 'image/webp', 5, 5, randomBytes(32)])).toBe(STATE);
    });

    it('keeps what it was sent as: no role changes the id, the set, the hash or who sent it', async () => {
      const made = await set();
      const other = await emptySet();
      for (const [column, value] of [['id', randomUUID()], ['item_id', other.item], ['upload_sha256', randomBytes(32)], ['upload_bytes', 5], ['created_by_sub', 'sub-x'], ['created_at', '2020-01-01']] as const) {
        expect(await code(pool, `UPDATE picture SET ${column} = $2 WHERE id = $1`, [made.pictures[0], value]), column).toBe(DENIED);
        expect(await code(owner, `UPDATE picture SET ${column} = $2 WHERE id = $1`, [made.pictures[0], value]), column).toBe(STATE);
      }
      expect(await code(owner, `INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub, stored_at, pipeline_version) VALUES (gen_random_uuid(), $1, $2, 5, 'x', now(), 'x')`, [made.item, randomBytes(32)])).toBe(STATE);
      for (const [bytes, hash] of [[0, 32], [20 * 1024 * 1024 + 1, 32], [5, 31]] as const) {
        expect(await code(pool, `INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES (gen_random_uuid(), $1, $2, $3, 'x')`, [made.item, randomBytes(hash), bytes])).toBe(CHECK);
      }
    });

    it('is marked erased only after it is removed, once, as it happens', async () => {
      const made = await set();
      const id = made.pictures[0]!;
      const erased = `UPDATE picture SET store_erased_at = now() WHERE id = $1`;
      expect(await code(pool, erased, [id])).toBe(STATE);
      await takeDown(id);
      expect(await code(pool, `UPDATE picture SET store_erased_at = now() + interval '1 day' WHERE id = $1`, [id])).toBe(STATE);
      expect(await code(pool, erased, [id])).toBe('ok');
      expect(await code(pool, erased, [id])).toBe(STATE);
    });
  });

  describe('CLOSED', () => {
    const CLOSED = { code: STATE, message: 'picture sets are not open yet' };

    it('lets a set be prepared, but no version of it become ready, approved or published', async () => {
      const [fresh, sent, cleared] = [await set(1), await set(1), await set(1)];
      await ready(sent.version);
      await ready(cleared.version);
      await clear(cleared.version);
      await setsOpen(false);
      expect(await ready(fresh.version)).toMatchObject(CLOSED);
      expect(await clear(sent.version)).toMatchObject(CLOSED);
      expect(await run(pool, `UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`, [cleared.version])).toMatchObject(CLOSED);
      // A send-back, a discard, a new draft and a new picture need no opening.
      expect(await code(pool, `UPDATE content_version SET status = 'draft' WHERE id = $1`, [sent.version])).toBe('ok');
      expect(await code(pool, `UPDATE content_version SET status = 'discarded' WHERE id = $1`, [fresh.version])).toBe('ok');
      await set(1);
      const article = await emptySet('public', 'article');
      expect((await ready(article.version)).code).toBe('ok');
      await setsOpen(true);
      expect((await clear(cleared.version)).code).toBe(STATE);
      expect((await ready(sent.version)).code).toBe('ok');
    });

    it('lets no withdrawn set be published again while closed', async () => {
      const made = await published(1);
      await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [made.item]);
      const again = `UPDATE content_item SET state = 'published', withdrawn_at = NULL WHERE id = $1`;
      await setsOpen(false);
      expect(await run(pool, again, [made.item])).toMatchObject(CLOSED);
      // Anything else about the item is free, and so is every other kind.
      expect(await code(pool, `UPDATE content_item SET updated_at = now() WHERE id = $1`, [made.item])).toBe('ok');
      const article = await emptySet('public', 'article');
      await publish(article);
      expect(await code(pool, `UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [article.item])).toBe('ok');
      expect(await code(pool, again, [article.item])).toBe('ok');
      await setsOpen(true);
      expect(await code(pool, again, [made.item])).toBe('ok');
      expect(await served(made.pictures[0]!, 'public')).toBe(true);
    });

    it('serves nothing while closed, and the same again once opened; a picture is still taken down', async () => {
      const made = await published(2);
      const [a, b] = made.pictures as [string, string];
      const all = async () => [await served(a, 'public'), await served(a, 'members'), await served(b, 'public')];
      expect(await all()).toEqual([true, true, true]);
      await setsOpen(false);
      expect(await all()).toEqual([false, false, false]);
      expect(await takeDown(b)).toBe(true);
      await setsOpen(true);
      expect(await all()).toEqual([true, true, false]);
    });

    it('is opened by the owner alone: not by the app role, whatever groups it names, nor by the Admin\'s own switch', async () => {
      await setsOpen(false);
      expect(await code(pool, `SELECT picture_sets_open(true, 'system:x', NULL)`)).toBe(DENIED);
      expect(await code(worker, `SELECT picture_sets_open(true, 'system:x', NULL)`)).toBe(DENIED);
      expect(await code(pool, `UPDATE picture_rule SET sets_open = true`)).toBe(DENIED);
      await rule('not_needed', 'none');
      await rule('agreed_only', 'none');
      expect(await one(`SELECT sets_open, picture_sets_are_open() AS said FROM picture_rule`)).toEqual({ sets_open: false, said: false });
    });

    it('stays closed while the app role may not take a picture down, and can always be closed', async () => {
      const refused = { code: STATE, message: 'sets stay closed until the api can take a picture down' };
      const open = (value: boolean) => run(owner, `SELECT picture_sets_open($1, 'system:made-up-release', NULL)`, [value]);
      const TAKE = 'FUNCTION picture_take_down(uuid, boolean, uuid, text, text[], text)';
      await setsOpen(false);
      await owner.query(`REVOKE EXECUTE ON ${TAKE} FROM nwfl`);
      try {
        expect(await open(true)).toMatchObject(refused);
        expect((await owner.query(`SELECT picture_sets_are_open() AS open`)).rows).toEqual([{ open: false }]);
        expect((await open(false)).code).toBe('ok');
        await owner.query(`GRANT EXECUTE ON ${TAKE} TO nwfl`);
        expect((await open(true)).code).toBe('ok');
        // Taken back while open: closing still works, and opening again does not.
        await owner.query(`REVOKE EXECUTE ON ${TAKE} FROM nwfl`);
        expect((await open(false)).code).toBe('ok');
        expect(await open(true)).toMatchObject(refused);
      } finally {
        await owner.query(`GRANT EXECUTE ON ${TAKE} TO nwfl`);
      }
    });

    it('is audited each time it changes, as the system, and changes no answer to the two questions', async () => {
      await rule('not_needed', 'first_names_agreed');
      const last = async () => (await pool.query(`SELECT actor_kind, actor_sub, action, from_state, to_state FROM audit_event WHERE subject_kind = 'picture_rule' AND action LIKE 'picture_sets_%' ORDER BY id DESC LIMIT 1`)).rows[0] as unknown;
      const count = async () => (await pool.query(`SELECT 1 FROM audit_event WHERE action LIKE 'picture_sets_%'`)).rowCount;
      await setsOpen(false);
      expect(await last()).toEqual({ actor_kind: 'system', actor_sub: 'system:made-up-release', action: 'picture_sets_closed', from_state: 'open', to_state: 'closed' });
      const before = await count();
      await setsOpen(false);
      expect(await count()).toBe(before);
      await setsOpen(true);
      expect(await last()).toEqual({ actor_kind: 'system', actor_sub: 'system:made-up-release', action: 'picture_sets_opened', from_state: 'closed', to_state: 'open' });
      expect(await one(`SELECT people, names FROM picture_rule`)).toEqual({ people: 'not_needed', names: 'first_names_agreed' });
      for (const [open, by] of [[true, 'sub-admin'], [true, ''], [true, null], [null, 'system:x']]) expect(await code(owner, `SELECT picture_sets_open($1, $2, NULL)`, [open, by])).toBe(BAD_VALUE);
    });

    it('is closed if its row is gone', async () => {
      const id = (await published(1)).pictures[0]!;
      await owner.query('BEGIN');
      try {
        await owner.query(`DELETE FROM picture_rule`);
        expect((await owner.query(`SELECT picture_sets_are_open() AS open, picture_servable($1, 'members') AS ok`, [id])).rows).toEqual([{ open: false, ok: false }]);
      } finally {
        await owner.query('ROLLBACK');
      }
    });
  });

  describe('READY', () => {
    it('takes a set whose every fact is answered', async () => {
      const made = await set(3);
      expect(await problems(made.version)).toEqual([]);
      expect(await ready(made.version)).toMatchObject({ code: 'ok' });
      expect((await clear(made.version)).code).toBe('ok');
    });

    it.each<[string, Record<string, unknown>]>([
      ['caption_missing', { caption: null }],
      ['alt_text_missing', { alt_text: null }],
      ['alt_text_missing', { alt_text: ' Too few  ' }],
      ['alt_text_repeats_caption', { alt_text: ' lunch in pensacola, OCTOBER 2026 ' }],
      ['people_not_sure', { people: 'not_sure' }],
      ['people_not_agreed', { people: 'not_all_agreed' }],
      ['consent_not_recorded', { people: 'all_agreed' }],
      ['names_not_sure', { names_in_text: 'not_sure' }],
      ['names_not_allowed', { names_in_text: 'first_names_agreed' }],
      ['child_not_sure', { child: 'not_sure' }],
      ['child_shown', { child: 'yes' }],
      ['home_not_sure', { taken_at_home: 'not_sure' }],
      ['private_details_not_sure', { private_details: 'not_sure' }],
      ['private_details_shown', { private_details: 'some' }],
      ['rights_not_sure', { rights: 'not_sure' }],
      ['credit_missing', { rights: 'agreed' }],
      ['month_missing', { taken_month: null }],
      ['month_in_future', { taken_month: '2126-01-01' }],
      ['alt_text_missing', { alt_text: 'Six people' }],
      ['alt_text_missing', { alt_text: '\u{1f600}'.repeat(12) }],
      ['alt_text_repeats_caption', { alt_text: 'Lunch\u200b in Pensacola\u2014October 2026!' }],
    ])('refuses %s, in that fixed word and no other text', async (problem, facts) => {
      const made = await set(1, facts);
      expect(await problems(made.version)).toEqual([problem]);
      const refused = await ready(made.version);
      expect(refused).toMatchObject({ code: STATE, message: `the picture set is not complete: ${problem}` });
      expect(refused.detail).toBeUndefined();
    });

    describe('a text is what a reader can see of it', () => {
      const letters = async (text: string): Promise<string> => (await one<{ t: string }>(`SELECT picture_text_letters($1) AS t`, [text])).t;

      it.each(BLANK.filter(([, text]) => text !== ''))('%s: no caption, no description, no credit', async (_what, text) => {
        const long = text.repeat(12).slice(0, 120);
        const made = await set(1, { caption: text, alt_text: long, rights: 'agreed', credit: text });
        expect(await problems(made.version)).toEqual(['alt_text_missing', 'caption_missing', 'credit_missing']);
        expect((await ready(made.version)).code).toBe(STATE);
      });

      it.each(['\t', '\n', '\r', '\u200b', '\u202e', ' '])('nor %j', async (text) => {
        expect(await problems((await set(1, { caption: text, alt_text: text.repeat(12), rights: 'agreed', credit: text })).version)).toEqual(['alt_text_missing', 'caption_missing', 'credit_missing']);
      });

      it('counts the letters and digits of every script, and not symbols', async () => {
        for (const [what, text] of KEPT) expect((await letters(text)).length > 0, what).toBe(!SYMBOLS.has(what));
        expect(await letters(' Caf\u00e9, No. 5\u200b ')).toBe('caf\u00e9no5');
        expect((await one<{ t: string }>(`SELECT picture_text_letters(NULL) AS t`)).t).toBe('');
      });

      it('finds no letter in any character the api calls unseen', async () => {
        // Every code point but NUL and the surrogates, 4,096 at a time.
        const wrong: string[] = [];
        for (let from = 0; from < 0x110000; from += 4096) {
          const points = Array.from({ length: 4096 }, (_, at) => from + at).filter((cp) => cp !== 0 && (cp < 0xd800 || cp > 0xdfff));
          if (points.length === 0) continue;
          const { rows } = await pool.query<{ cp: number }>(`SELECT cp FROM unnest($1::int[]) cp WHERE picture_text_letters(chr(cp)) <> ''`, [points]);
          for (const { cp } of rows) if (seenText(String.fromCodePoint(cp)) === null) wrong.push(cp.toString(16));
        }
        expect(wrong).toEqual([]);
      }, 60_000);
    });

    it('starts a picture with every question open: what is not answered is "not sure"', async () => {
      const made = await emptySet();
      const id = await picture(made.item);
      expect(await code(pool, `INSERT INTO picture_entry (version_id, picture_id, item_id, position) VALUES ($1, $2, $3, 1)`, [made.version, id, made.item])).toBe(NOT_NULL);
      await pool.query(`INSERT INTO picture_entry (version_id, picture_id, item_id, position, audience) VALUES ($1, $2, $3, 1, 'public')`, [made.version, id, made.item]);
      expect(await problems(made.version)).toEqual([
        'alt_text_missing', 'caption_missing', 'child_not_sure', 'home_not_sure', 'month_missing', 'names_not_sure', 'people_not_sure', 'private_details_not_sure', 'rights_not_sure',
      ]);
    });

    it('takes a picture taken at a home, one that others took and agreed to, and one where everyone said yes', async () => {
      const made = await set(1, { taken_at_home: 'yes', rights: 'agreed', credit: 'Pat Example', ...AGREED, consent_office_id: office });
      expect(await problems(made.version)).toEqual([]);
    });

    it('wants the whole record of a yes: how, when (never later than today) and which office', async () => {
      const whole = { ...AGREED, consent_office_id: office };
      for (const less of [{ consent_how: null }, { consent_on: null }, { consent_office_id: null }, { consent_on: '2126-01-01' }]) {
        expect(await problems((await set(1, { ...whole, ...less })).version)).toEqual(['consent_not_recorded']);
      }
    });

    it('refuses an empty set, a picture the store does not have, a removed one, and a set for officers', async () => {
      expect(await problems((await emptySet()).version)).toEqual(['no_pictures']);
      expect((await ready((await emptySet()).version)).code).toBe(STATE);
      const waiting = await emptySet();
      await enter(pool, waiting.item, waiting.version, await reserve(waiting.item), 1);
      expect(await problems(waiting.version)).toEqual(['not_stored']);
      const taken = await set(2);
      await takeDown(taken.pictures[0]!, true);
      expect(await problems(taken.version)).toEqual(['removed']);
      expect((await ready(taken.version)).code).toBe(STATE);
      const officers = await set(1, { audience: 'members' }, 'officers');
      expect((await ready(officers.version)).message).toBe('the picture set is not complete: officers_only');
    });

    it('refuses a public picture in a members-only set, also when the set becomes one in the same step', async () => {
      const made = await set(1, {}, 'members');
      expect((await ready(made.version)).message).toBe('the picture set is not complete: public_in_members_set');
      const turned = await set(1);
      expect(await run(pool, `UPDATE content_version SET visibility = 'members', status = 'ready', content_hash = $2 WHERE id = $1`, [turned.version, randomBytes(32)])).toMatchObject({
        code: STATE,
        message: 'the picture set is not complete: public_in_members_set',
      });
      expect((await ready((await set(1, { audience: 'members' }, 'members')).version)).code).toBe('ok');
    });

    it('asks again at approval and at publishing: a picture taken down stops the approval, not the publishing', async () => {
      const first = await set(2);
      await ready(first.version);
      await takeDown(first.pictures[0]!);
      expect(await clear(first.version)).toMatchObject({ code: STATE, message: 'the picture set is not complete: removed' });
      const PUBLISH = `UPDATE content_version SET status = 'approved', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`;
      const second = await set(2);
      await ready(second.version);
      await clear(second.version);
      await takeDown(second.pictures[0]!, true);
      expect(await code(pool, PUBLISH, [second.version])).toBe('ok');
      // Nothing left to show: no publishing either.
      const emptied = await set(1);
      await ready(emptied.version);
      await clear(emptied.version);
      await takeDown(emptied.pictures[0]!);
      expect(await run(pool, PUBLISH, [emptied.version])).toMatchObject({ code: STATE, message: 'the picture set is not complete: no_pictures' });
      // The rule became stricter between the approval and the publishing.
      await rule('not_needed', 'none');
      const third = await set(1, { people: 'not_all_agreed' });
      await ready(third.version);
      await clear(third.version);
      await rule('agreed_only', 'none');
      expect(await code(pool, PUBLISH, [third.version])).toBe(STATE);
      // A send-back and a discard are always possible.
      expect(await code(pool, `UPDATE content_version SET status = 'draft', approved_at = NULL, approved_by_sub = NULL, approval_kind = NULL, public_ast = NULL, approval_rule = NULL WHERE id = $1`, [third.version])).toBe('ok');
      expect(await code(pool, `UPDATE content_version SET status = 'discarded' WHERE id = $1`, [third.version])).toBe('ok');
    });

    it('asks the same of a withdrawn set that is published again', async () => {
      const made = await published(1);
      await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [made.item]);
      await takeDown(made.pictures[0]!);
      expect(await run(pool, `UPDATE content_item SET state = 'published', withdrawn_at = NULL WHERE id = $1`, [made.item])).toMatchObject({ code: STATE, message: 'the picture set is not complete: no_pictures' });
    });

    it('takes no month and no day that cannot be', async () => {
      const made = await emptySet();
      const id = await picture(made.item);
      for (const facts of [
        ...['-infinity', 'infinity', '0001-01-01', '0044-03-01 BC', '1899-12-01', '2026-10-02'].map((taken_month) => ({ taken_month })),
        ...['-infinity', 'infinity', '0001-01-01', '1899-12-31'].map((consent_on) => ({ ...AGREED, consent_office_id: office, consent_on })),
      ]) expect((await enter(pool, made.item, made.version, id, 1, facts)).code, JSON.stringify(facts)).toBe(CHECK);
      expect((await enter(pool, made.item, made.version, id, 1, { ...AGREED, consent_office_id: office, taken_month: '1900-01-01', consent_on: '1900-01-01' })).code).toBe('ok');
      expect(await problems(made.version)).toEqual([]);
    });

    it('holds a set to 20 pictures, each in its own place in the order, which one statement can change', async () => {
      const made = await set(2);
      const extra = await picture(made.item);
      expect((await enter(pool, made.item, made.version, extra, 21)).code).toBe(CHECK);
      expect((await enter(pool, made.item, made.version, extra, 0)).code).toBe(CHECK);
      expect((await enter(pool, made.item, made.version, extra, 2)).code).toBe(UNIQUE);
      expect((await enter(pool, made.item, made.version, made.pictures[0]!, 3)).code).toBe(UNIQUE);
      expect(await code(pool, `UPDATE picture_entry SET position = 3 - position WHERE version_id = $1`, [made.version])).toBe('ok');
      expect((await entries(made.version)).map((e) => e.facts['picture_id'])).toEqual([...made.pictures].reverse());
    });

    it('takes fixed words, short texts and the first of a month, and a picture and a version of the same set', async () => {
      const made = await emptySet();
      const id = await picture(made.item);
      for (const bad of [{ people: 'some' }, { names_in_text: 'yes' }, { child: 'maybe' }, { taken_at_home: '' }, { private_details: 'x' }, { rights: 'web' }, { audience: 'officers' }, { crop: 'middle' }, { consent_how: 'by_phone' },
        { caption: '' }, { caption: 'x'.repeat(201) }, { alt_text: 'x'.repeat(201) }, { credit: 'x'.repeat(121) }, { taken_month: '2026-10-02' }]) {
        expect((await enter(pool, made.item, made.version, id, 1, bad)).code, JSON.stringify(bad)).toBe(CHECK);
      }
      const other = await set();
      expect((await enter(pool, made.item, made.version, other.pictures[0]!, 1)).code).toBe(FOREIGN_KEY);
      expect((await enter(pool, other.item, made.version, other.pictures[0]!, 1)).code).toBe(FOREIGN_KEY);
      expect((await enter(pool, made.item, made.version, id, 1, { crop: 'top_left', series_id: series })).code).toBe('ok');
    });

    it('gives a place to one picture of the set: an event place names its series, no other does', async () => {
      const made = await set(2);
      const place = (id: string, where: string, of: string | null = null) => code(pool, `INSERT INTO picture_place (version_id, picture_id, place, series_id) VALUES ($1, $2, $3, $4)`, [made.version, id, where, of]);
      const [a, b] = made.pictures as [string, string];
      expect(await place(randomUUID(), 'home')).toBe(FOREIGN_KEY);
      for (const where of ['home', 'about_first', 'about_second', 'join']) expect(await place(a, where), where).toBe('ok');
      expect(await place(b, 'home')).toBe(UNIQUE);
      expect(await place(b, 'news')).toBe(CHECK);
      expect(await place(b, 'event')).toBe(CHECK);
      expect(await place(b, 'join', series)).toBe(CHECK);
      expect(await place(b, 'event', series)).toBe('ok');
      expect(await place(a, 'event', series)).toBe(UNIQUE);
      // A picture leaves a draft only once its places do.
      expect(await code(pool, `DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [made.version, b])).toBe(FOREIGN_KEY);
      expect(await code(pool, `DELETE FROM picture_place WHERE version_id = $1 AND picture_id = $2`, [made.version, b])).toBe('ok');
      expect(await code(pool, `DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [made.version, b])).toBe('ok');
    });
  });

  describe('RULES: people who have not said yes, and names, whatever the answer', () => {
    /** Whether a public and a members picture with these facts can be made ready. */
    const passes = async (facts: Record<string, unknown>): Promise<string> => {
      const results = [];
      for (const audience of ['public', 'members']) results.push((await problems((await set(1, { ...facts, audience })).version)).length === 0 ? audience : '-');
      return results.join(' ');
    };

    it('a) only when everyone said yes; b) without asking; c) members only until they do', async () => {
      const table: Record<string, string[]> = {};
      for (const people of ['agreed_only', 'not_needed', 'members_until_agreed']) {
        await rule(people, 'none');
        table[people] = [await passes({ people: 'nobody' }), await passes({ ...AGREED, consent_office_id: office }), await passes({ people: 'not_all_agreed' }), await passes({ people: 'not_sure' })];
      }
      expect(table).toEqual({
        agreed_only: ['public members', 'public members', '- -', '- -'],
        not_needed: ['public members', 'public members', 'public members', '- -'],
        members_until_agreed: ['public members', 'public members', '- members', '- -'],
      });
    });

    it('a) no names under a public picture; b) first names with a yes', async () => {
      expect(await passes({ names_in_text: 'first_names_agreed' })).toBe('- members');
      await rule('agreed_only', 'first_names_agreed');
      expect(await passes({ names_in_text: 'first_names_agreed' })).toBe('public members');
      expect(await passes({ names_in_text: 'not_sure' })).toBe('- -');
    });

    it('is switched by the Admin alone, audited, in known words; nobody writes it directly', async () => {
      const before = (await pool.query(`SELECT 1 FROM audit_event WHERE subject_kind = 'picture_rule'`)).rowCount as number;
      await rule('not_needed', 'none');
      await rule('not_needed', 'none');
      const { rows } = await pool.query(`SELECT actor_sub, action, from_state, to_state FROM audit_event WHERE subject_kind = 'picture_rule' ORDER BY id OFFSET $1`, [before]);
      expect(rows).toEqual([{ actor_sub: 'sub-admin', action: 'picture_rule_set', from_state: 'agreed_only,none', to_state: 'not_needed,none' }]);
      const admin = ['nwfl-admin'];
      expect(await code(pool, RULE, ['not_needed', 'none', 'sub-officer', OFFICER])).toBe(DENIED);
      expect(await code(pool, RULE, ['not_needed', 'none', 'sub-x', null])).toBe(DENIED);
      expect(await code(pool, RULE, ['not_needed', 'none', '', admin])).toBe(DENIED);
      for (const [people, names] of [['maybe', 'none'], ['not_needed', 'all'], [null, 'none'], ['not_needed', null]]) expect(await code(pool, RULE, [people, names, 'sub-admin', admin])).toBe(BAD_VALUE);
      expect(await code(pool, `UPDATE picture_rule SET people = 'not_needed'`)).toBe(DENIED);
      expect(await code(owner, `INSERT INTO picture_rule (id, people, names) VALUES (2, 'not_needed', 'none')`)).toBe(CHECK);
    });

    it('falls back to the strictest answer if its row is gone', async () => {
      await rule('not_needed', 'first_names_agreed');
      const made = await set(1, { people: 'not_all_agreed', names_in_text: 'first_names_agreed' });
      expect(await problems(made.version)).toEqual([]);
      await owner.query('BEGIN');
      try {
        await owner.query(`DELETE FROM picture_rule`);
        expect((await owner.query(`SELECT problem FROM picture_set_problems($1, 'public') ORDER BY 1`, [made.version])).rows.map((r) => (r as { problem: string }).problem)).toEqual(['names_not_allowed', 'people_not_agreed']);
      } finally {
        await owner.query('ROLLBACK');
      }
    });
  });

  describe('FREEZE', () => {
    const CHANGES: Record<string, unknown> = {
      position: 9,
      caption: 'Another caption',
      alt_text: 'Another description of it',
      taken_month: '2026-09-01',
      people: 'not_all_agreed',
      consent_how: 'by_email',
      consent_on: '2026-10-06',
      consent_office_id: null,
      names_in_text: 'first_names_agreed',
      child: 'yes',
      taken_at_home: 'yes',
      private_details: 'some',
      rights: 'agreed',
      credit: 'Pat Example',
      crop: 'top_left',
      audience: 'members',
      series_id: null,
    };
    const attempts = async (made: Set, db: pg.Pool | pg.Client): Promise<Record<string, string>> => {
      const [first] = made.pictures as [string];
      const out: Record<string, string> = {};
      for (const [column, value] of Object.entries(CHANGES)) {
        const to = value ?? (column === 'series_id' ? series : office);
        out[column] = await code(db, `UPDATE picture_entry SET ${column} = $3 WHERE version_id = $1 AND picture_id = $2`, [made.version, first, to]);
      }
      const spare = await picture(made.item);
      out['added'] = (await enter(db, made.item, made.version, spare, 15)).code;
      out['place added'] = await code(db, `INSERT INTO picture_place (version_id, picture_id, place) VALUES ($1, $2, 'join')`, [made.version, first]);
      out['place taken'] = await code(db, `DELETE FROM picture_place WHERE version_id = $1 AND place = 'home'`, [made.version]);
      out['taken out'] = await code(db, `DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [made.version, made.pictures[1]]);
      return out;
    };

    it('names every fact there is: a new column must join the test', async () => {
      const { rows } = await owner.query<{ c: string }>(`SELECT column_name AS c FROM information_schema.columns WHERE table_name = 'picture_entry' AND column_name NOT IN ('version_id', 'picture_id', 'item_id') ORDER BY 1`);
      expect(rows.map((r) => r.c)).toEqual(Object.keys(CHANGES).sort());
    });

    it('refuses every change from "ready" on, to the app role and the owner, and allows each in a draft', async () => {
      const made = await set(2);
      await pool.query(`INSERT INTO picture_place (version_id, picture_id, place) VALUES ($1, $2, 'home')`, [made.version, made.pictures[0]]);
      await ready(made.version);
      const all = (value: string) => Object.fromEntries([...Object.keys(CHANGES), 'added', 'place added', 'place taken', 'taken out'].map((key) => [key, value]));
      expect(await attempts(made, pool)).toEqual(all(STATE));
      expect(await attempts(made, owner)).toEqual(all(STATE));
      await clear(made.version);
      expect(await attempts(made, pool)).toEqual(all(STATE));
      await pool.query(`UPDATE content_version SET status = 'draft', approved_at = NULL, approved_by_sub = NULL, approval_kind = NULL, public_ast = NULL, approval_rule = NULL WHERE id = $1`, [made.version]);
      expect(await attempts(made, pool)).toEqual(all('ok'));
    });

    it('refuses it on a published and a replaced version, and moving a picture between versions', async () => {
      const made = await set(2);
      await pool.query(`INSERT INTO picture_place (version_id, picture_id, place) VALUES ($1, $2, 'home')`, [made.version, made.pictures[0]]);
      await publish(made);
      const live = await attempts(made, owner);
      expect(Object.keys(live)).toHaveLength(21);
      expect(new Set(Object.values(live))).toEqual(new Set([STATE]));
      const second = await nextVersion(made);
      await pool.query(CARRY, [made.version, second, 'sub-pub', PUB]);
      await publish({ ...made, version: second });
      expect(new Set(Object.values(await attempts(made, owner)))).toEqual(new Set([STATE]));
      const next = await nextVersion({ ...made, version: second });
      expect(await code(owner, `UPDATE picture_entry SET version_id = $2 WHERE version_id = $1`, [made.version, next])).toBe(STATE);
      expect(await code(owner, `TRUNCATE picture_entry CASCADE`)).toBe(STATE);
    });

    it("lets a removed picture's texts be blanked, whole, and nothing else of it; a shown one's never", async () => {
      const made = await published(2);
      const [gone, shown] = made.pictures as [string, string];
      const blank = `UPDATE picture_entry SET caption = NULL, alt_text = NULL WHERE picture_id = $1`;
      expect(await code(pool, blank, [gone])).toBe(STATE);
      await takeDown(gone);
      expect(await code(pool, `UPDATE picture_entry SET caption = NULL WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await code(owner, `UPDATE picture_entry SET caption = NULL WHERE picture_id = $1`, [gone])).toBe(STATE);
      for (const db of [pool, owner]) expect(await code(db, `UPDATE picture_entry SET caption = NULL, alt_text = NULL, people = 'nobody', crop = 'top' WHERE picture_id = $1`, [gone])).toBe(STATE);
      // Not by the app role itself: only through picture_take_down, which records it.
      expect(await code(pool, blank, [gone])).toBe(STATE);
      expect(await code(owner, blank, [gone])).toBe('ok');
      expect(await code(pool, `UPDATE picture_entry SET caption = 'Back again' WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await code(pool, blank, [shown])).toBe(STATE);
    });

    it('takes no new text for a removed picture, nor the picture itself, in a draft', async () => {
      const made = await set(2);
      const [gone] = made.pictures as [string];
      await takeDown(gone, true);
      expect(await code(pool, `UPDATE picture_entry SET caption = 'Back again' WHERE picture_id = $1`, [gone])).toBe(STATE);
      expect(await code(pool, `UPDATE picture_entry SET position = position + 5 WHERE version_id = $1`, [made.version])).toBe('ok');
      expect(await code(pool, `DELETE FROM picture_entry WHERE picture_id = $1`, [gone])).toBe('ok');
      expect((await enter(pool, made.item, made.version, gone, 12)).code).toBe(STATE);
    });
  });

  describe('NEWSLETTER AND EMAIL', () => {
    const held = `SELECT target_website, target_newsletter, target_email, edition_id FROM content_version WHERE id = $1`;
    const OFF = { target_website: true, target_newsletter: false, target_email: false, edition_id: null };
    let edition: string;
    beforeAll(async () => {
      edition = await insertId(pool, `INSERT INTO edition (slug, title, kind, period_start, period_end, status) VALUES ('2036-01', 'Made-up issue', 'regular', '2036-01-01', '2036-02-28', 'collecting') RETURNING id`);
    });

    it('starts every version of a set with both off, whatever was asked', async () => {
      const made = await emptySet();
      expect(await one(held, [made.version])).toEqual(OFF);
      const asked = await insertId(
        pool,
        `INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id, target_newsletter, target_email, edition_id) VALUES ($1, 2, 'Again', 'sub-pub', $2, true, true, $3) RETURNING id`,
        [made.item, office, edition],
      );
      expect(await one(held, [asked])).toEqual(OFF);
    });

    it("refuses each at every later step: the officer's choice and the approver's alike", async () => {
      const made = await set();
      const tries = async (): Promise<string[]> => [
        await code(pool, `UPDATE content_version SET target_newsletter = true WHERE id = $1`, [made.version]),
        await code(pool, `UPDATE content_version SET target_email = true WHERE id = $1`, [made.version]),
        await code(pool, `UPDATE content_version SET edition_id = $2 WHERE id = $1`, [made.version, edition]),
      ];
      expect(await tries()).toEqual([STATE, STATE, STATE]);
      expect(await code(pool, `UPDATE content_version SET status = 'ready', content_hash = $2, target_newsletter = true WHERE id = $1`, [made.version, randomBytes(32)])).toBe(STATE);
      await ready(made.version);
      expect(await tries()).toEqual([STATE, STATE, STATE]);
    });

    it('takes no set into an issue by its other ways in: a pin, a place in its layout, or every issue', async () => {
      const made = await published(1);
      const article = await emptySet('public', 'article');
      const ways = (item: string, version: string, position: number): Array<[string, unknown[]]> => [
        [`INSERT INTO edition_item (edition_id, item_id, version_id) VALUES ($1, $2, $3)`, [edition, item, version]],
        [`INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'front', $3)`, [edition, item, position]],
        [`INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', $2)`, [item, position]],
      ];
      for (const [sql, values] of ways(made.item, made.version, 1)) {
        expect(await code(pool, sql, values), sql).toBe(STATE);
        expect(await code(owner, sql, values), sql).toBe(STATE);
      }
      for (const [sql, values] of ways(article.item, article.version, 1)) expect(await code(pool, sql, values), sql).toBe('ok');
      for (const table of ['edition_item', 'edition_layout', 'standing_piece']) expect(await code(owner, `UPDATE ${table} SET item_id = $2 WHERE item_id = $1`, [article.item, made.item]), table).toBe(STATE);
    });

    it('nor in the statement that makes it: a piece not there yet is refused', async () => {
      const made = (kind: string, rest: string) => `WITH i AS (INSERT INTO content_item (id, slug, kind, office_id) VALUES ($1, 'at-once-' || $1::uuid, '${kind}', $2)) ${rest}`;
      const ways = [
        `INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 9)`,
        `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ('${edition}', $1, 'front', 9)`,
        `INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id) VALUES ($1, 1, 'At once', 'sub-pub', $2)`,
        `, v AS (INSERT INTO content_version (id, item_id, n, title, created_by_sub, acting_office_id) VALUES (gen_random_uuid(), $1, 1, 'At once', 'sub-pub', $2) RETURNING id) INSERT INTO edition_item (edition_id, item_id, version_id) SELECT '${edition}', $1, v.id FROM v`,
      ];
      for (const db of [pool, owner]) for (const rest of ways) expect(await run(db, made('picture_set', rest).replace(')) ,', ')),'), [randomUUID(), office]), rest).toMatchObject({ code: FOREIGN_KEY, message: 'the piece is not there yet' });
      expect((await pool.query(`SELECT 1 FROM content_item WHERE slug LIKE 'at-once-%'`)).rowCount).toBe(0);
      // A pin of its own, its version being there already.
      const there = await emptySet();
      expect(await run(pool, `INSERT INTO edition_item (edition_id, item_id, version_id) VALUES ($1, $2, $3)`, [edition, there.item, there.version])).toMatchObject({ message: 'a picture set does not go into an issue' });
    });

    it('leaves every other kind as it was', async () => {
      const article = await emptySet('public', 'article');
      expect(await one(held, [article.version])).toEqual({ ...OFF, target_newsletter: true });
      expect(await code(pool, `UPDATE content_version SET target_email = true, edition_id = $2 WHERE id = $1`, [article.version, edition])).toBe('ok');
      expect((await ready(article.version)).code).toBe('ok');
    });

    it('cannot be got around: a set stays a set, and no piece becomes one, nor lends it a version', async () => {
      const made = await emptySet();
      const article = await emptySet('public', 'article');
      expect(await code(pool, `UPDATE content_item SET kind = 'article' WHERE id = $1`, [made.item])).toBe(STATE);
      expect(await code(owner, `UPDATE content_item SET kind = 'picture_set' WHERE id = $1`, [article.item])).toBe(STATE);
      expect(await code(pool, `UPDATE content_item SET kind = 'document' WHERE id = $1`, [article.item])).toBe('ok');
      await pool.query(`UPDATE content_item SET working_version_id = NULL WHERE id = $1`, [article.item]);
      expect(await code(pool, `UPDATE content_version SET item_id = $2, n = 7 WHERE id = $1`, [article.version, made.item])).toBe(STATE);
    });
  });

  describe('CARRY', () => {
    it('gives the new version the same pictures, facts and places, in order, but a removed one', async () => {
      const made = await set(3, { ...AGREED, consent_office_id: office, crop: 'bottom_right', credit: 'Pat Example', series_id: series });
      const [a, b, c] = made.pictures as [string, string, string];
      await pool.query(`INSERT INTO picture_place (version_id, picture_id, place, series_id) VALUES ($1, $2, 'home', NULL), ($1, $3, 'join', NULL), ($1, $4, 'event', $5)`, [made.version, a, b, c, series]);
      await publish(made);
      const kept = await entries(made.version);
      await takeDown(b);
      const next = await nextVersion(made);
      expect((await one<{ n: number }>(CARRY, [made.version, next, 'sub-pub', PUB])).n).toBe(2);
      expect(await entries(next)).toEqual([{ facts: kept[0]!.facts, position: 1 }, { facts: kept[2]!.facts, position: 2 }]);
      expect((await pool.query(`SELECT picture_id, place, series_id FROM picture_place WHERE version_id = $1 ORDER BY place`, [next])).rows).toEqual([
        { picture_id: c, place: 'event', series_id: series },
        { picture_id: a, place: 'home', series_id: null },
      ]);
      expect(await one(`SELECT actor_sub, subject_id, payload FROM audit_event WHERE action = 'picture_set_carry' AND subject_id = $1`, [next])).toEqual({
        actor_sub: 'sub-pub',
        subject_id: next,
        payload: { from_version: made.version, pictures: 2, removed: 1 },
      });
    });

    it('refuses every other use of it, and writes nothing then', async () => {
      const made = await published(1);
      const other = await published(1);
      const next = await nextVersion(made);
      const refused = (from: string | null, to: string | null, sub: string | null = 'sub-pub', groups: string[] | null = PUB) => code(pool, CARRY, [from, to, sub, groups]);
      expect(await refused(made.version, next, null)).toBe(DENIED);
      expect(await refused(made.version, next, 'sub-pub', OFFICER)).toBe(DENIED);
      expect(await refused(made.version, next, 'sub-pub', [...OFFICER, 'nwfl-office-treasurer'])).toBe(DENIED);
      expect(await refused(made.version, next, 'sub-pub', null)).toBe(DENIED);
      expect(await refused(other.version, next)).toBe(BAD_VALUE);
      expect(await refused(null, next)).toBe(BAD_VALUE);
      expect(await refused(made.version, null)).toBe(BAD_VALUE);
      expect(await refused(made.version, made.version)).toBe(STATE);
      expect(await refused(made.version, next, 'sub-else')).toBe(STATE);
      expect(await entries(next)).toEqual([]);
      expect(await refused(made.version, next, 'sub-pub', ['nwfl-admin'])).toBe('ok');
      expect(await refused(made.version, next)).toBe(STATE);
      const article = await emptySet('public', 'article');
      expect(await refused(article.version, article.version)).toBe(BAD_VALUE);
    });

    it('a set edited after publishing, and one taken down and restored, keep their pictures; a forgotten carry is refused', async () => {
      const made = await published(3);
      const [a, b, c] = made.pictures as [string, string, string];
      const live = async (): Promise<string[]> =>
        (await pool.query<{ id: string }>(`SELECT e.picture_id AS id FROM content_item i JOIN picture_entry e ON e.version_id = i.live_version_id WHERE i.id = $1 ORDER BY e.position`, [made.item])).rows.map((r) => r.id);

      const edited = await nextVersion(made);
      expect(await ready(edited)).toMatchObject({ code: STATE, message: 'the picture set is not complete: no_pictures' });
      await pool.query(CARRY, [made.version, edited, 'sub-pub', PUB]);
      await publish({ ...made, version: edited });
      expect(await live()).toEqual([a, b, c]);

      await takeDown(b);
      await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [made.item]);
      expect(await served(a, 'public')).toBe(false);
      const restored = await nextVersion({ ...made, version: edited });
      await pool.query(CARRY, [edited, restored, 'sub-pub', PUB]);
      await publish({ ...made, version: restored });
      expect(await live()).toEqual([a, c]);
      expect([await served(a, 'public'), await served(b, 'public'), await served(c, 'public')]).toEqual([true, false, true]);
    });
  });

  describe('REMOVAL', () => {
    it('takes one picture down at once, for any officer, the Admin or the Webmaster, with who and as which office', async () => {
      for (const groups of [OFFICER, ['nwfl-admin'], ['nwfl-webmaster']]) {
        const made = await published(2);
        const id = made.pictures[0]!;
        expect(await served(id, 'public')).toBe(true);
        expect((await one<{ done: boolean }>(TAKE_DOWN, [id, false, null, 'sub-x', groups])).done).toBe(true);
        expect(await served(id, 'public')).toBe(false);
        expect(await served(made.pictures[1]!, 'public')).toBe(true);
      }
      const made = await published(1);
      const id = made.pictures[0]!;
      await pool.query(TAKE_DOWN, [id, false, office, 'sub-pub', PUB]);
      expect(await one(`SELECT removal, removed_by_sub, store_erased_at FROM picture WHERE id = $1`, [id])).toEqual({ removal: 'taken_down', removed_by_sub: 'sub-pub', store_erased_at: null });
      expect(await one(`SELECT actor_kind, actor_sub, acting_office_id, action, subject_kind, item_id, from_state, to_state, note, payload FROM audit_event WHERE subject_id = $1`, [id])).toEqual({
        actor_kind: 'user', actor_sub: 'sub-pub', acting_office_id: office, action: 'picture_taken_down', subject_kind: 'picture', item_id: made.item, from_state: 'stored', to_state: 'removed', note: null, payload: { blanked: false },
      });
    });

    it('refuses a member, nobody, an office not held, and an unknown picture', async () => {
      const id = (await published(1)).pictures[0]!;
      expect(await code(pool, TAKE_DOWN, [id, false, null, 'sub-member', ['nwfl-members']])).toBe(DENIED);
      expect(await code(pool, TAKE_DOWN, [id, false, null, 'sub-x', null])).toBe(DENIED);
      for (const nobody of [null, '', ' ', '\t', '\u00a0', '\u200b', '-']) {
        expect(await code(pool, TAKE_DOWN, [id, false, null, nobody, OFFICER]), JSON.stringify(nobody)).toBe(DENIED);
        expect(await code(pool, RULE, ['not_needed', 'none', nobody, ['nwfl-admin']])).toBe(DENIED);
        expect(await code(pool, `SELECT picture_set_clear($1, $2, $3, NULL)`, [randomUUID(), nobody, ['nwfl-admin']])).toBe(DENIED);
        expect(await code(pool, CARRY, [randomUUID(), randomUUID(), nobody, PUB])).toBe(DENIED);
        expect(await code(owner, `SELECT picture_sets_open(false, $1, NULL)`, [nobody === null ? null : `system:${nobody}`])).toBe(BAD_VALUE);
      }
      const item = (await emptySet()).item;
      expect(await code(pool, `INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, $3, 5, ' ')`, [randomUUID(), item, randomBytes(32)])).toBe(CHECK);
      expect(await code(pool, TAKE_DOWN, [id, false, office, 'sub-x', OFFICER])).toBe(DENIED);
      expect(await code(pool, TAKE_DOWN, [id, false, randomUUID(), 'sub-x', OFFICER])).toBe(DENIED);
      expect(await code(pool, TAKE_DOWN, [randomUUID(), false, null, 'sub-x', OFFICER])).toBe(BAD_VALUE);
      expect(await code(pool, TAKE_DOWN, [null, false, null, 'sub-x', OFFICER])).toBe(BAD_VALUE);
      expect(await served(id, 'public')).toBe(true);
    });

    it('blanks its caption and description in every version when asked, also later; again changes nothing', async () => {
      const made = await published(2);
      const [gone, shown] = made.pictures as [string, string];
      const next = await nextVersion(made);
      await pool.query(CARRY, [made.version, next, 'sub-pub', PUB]);
      const texts = async (id: string) => (await pool.query<{ caption: string | null; alt_text: string | null }>(`SELECT caption, alt_text FROM picture_entry WHERE picture_id = $1`, [id])).rows;
      expect(await takeDown(gone)).toBe(true);
      expect(await texts(gone)).toEqual([{ caption: FACTS['caption'], alt_text: FACTS['alt_text'] }, { caption: FACTS['caption'], alt_text: FACTS['alt_text'] }]);
      const at = await one<{ removed_at: Date }>(`SELECT removed_at FROM picture WHERE id = $1`, [gone]);
      expect(await takeDown(gone, true)).toBe(false);
      expect(await texts(gone)).toEqual([{ caption: null, alt_text: null }, { caption: null, alt_text: null }]);
      expect(await texts(shown)).toHaveLength(2);
      expect((await texts(shown))[0]).toEqual({ caption: FACTS['caption'], alt_text: FACTS['alt_text'] });
      expect(await takeDown(gone, true)).toBe(false);
      expect(await one(`SELECT removed_at FROM picture WHERE id = $1`, [gone])).toEqual(at);
      expect((await pool.query(`SELECT action, payload FROM audit_event WHERE subject_id = $1 ORDER BY id`, [gone])).rows).toEqual([
        { action: 'picture_taken_down', payload: { blanked: false } },
        { action: 'picture_texts_blanked', payload: { versions: 2 } },
      ]);
    });

    it('is dated when it happens, whoever writes it', async () => {
      const [a, b] = (await set(2)).pictures as [string, string];
      const by = (at: string) => `UPDATE picture SET removed_at = ${at}, removed_by_sub = 'sub-x', removal = 'taken_down' WHERE id = $1`;
      expect(await code(owner, by(`now() - interval '1 day'`), [a])).toBe(STATE);
      expect(await code(owner, by(`now() + interval '1 day'`), [a])).toBe(STATE);
      expect(await code(owner, by('now()'), [b])).toBe('ok');
    });

    it('stops a picture that is still on its way: it cannot become stored after', async () => {
      const made = await emptySet();
      const id = await reserve(made.item);
      await copies(id);
      await takeDown(id);
      expect(await code(pool, STORED, [id])).toBe(STATE);
    });

    it('stays removed when a late put succeeds in the store after the removal: the id is never used again', async () => {
      const store = new FakePictureStore();
      const client = createClient(PictureStoreService, createRouterTransport(store.routes('nwfl')));
      const bytes = png(40, 30);
      // Three starts: a picture the database had as stored, one whose first answer was lost, and one lost with its copies written.
      for (const start of ['stored', 'answer lost', 'copies written']) {
        const known = start === 'stored';
        const made = await emptySet();
        const id = await reserve(made.item);
        if (!known) store.loseNextAnswer = 'put';
        const first = client.putPicture(putParts(id, bytes));
        if (known) await first;
        else await expect(first).rejects.toMatchObject({ rawMessage: 'UNAVAILABLE' });
        if (start !== 'answer lost') await copies(id);
        if (known) {
          await pool.query(STORED, [id]);
          await enter(pool, made.item, made.version, id, 1);
          await publish(made);
          expect(await served(id, 'public')).toBe(true);
        }
        await takeDown(id);
        expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(6);
        await pool.query(`UPDATE picture SET store_erased_at = now() WHERE id = $1`, [id]);
        const removed = await one(`SELECT to_jsonb(p) AS row FROM picture p WHERE id = $1`, [id]);

        // The store has forgotten the erase, and the late put lands.
        store.restart();
        expect((await client.putPicture(putParts(id, bytes))).renditions).toHaveLength(5);

        expect(await code(pool, STORED, [id])).toBe(STATE);
        expect(await code(pool, COPY, [id, 'webp_512', 'image/webp', 5, 5, randomBytes(32)])).toBe(STATE);
        await expect(reserve(made.item, id)).rejects.toMatchObject({ code: UNIQUE });
        const other = await emptySet();
        await expect(reserve(other.item, id)).rejects.toMatchObject({ code: UNIQUE });
        expect((await enter(pool, made.item, known ? await nextVersion(made) : made.version, id, 1)).code).toBe(STATE);
        expect([await served(id, 'public'), await served(id, 'members')]).toEqual([false, false]);
        expect(await one(`SELECT to_jsonb(p) AS row FROM picture p WHERE id = $1`, [id])).toEqual(removed);
        // What the nightly comparison needs: the store lists it, the database says removed, and a second erase clears it.
        const { pictureIds } = await client.listPictures({});
        expect((await pool.query<{ id: string }>(`SELECT id FROM picture WHERE id = ANY ($1) AND removed_at IS NOT NULL`, [pictureIds])).rows).toEqual([{ id }]);
        expect((await client.deletePicture({ pictureId: id })).objectsDeleted).toBe(6);
        expect(store.objects.size).toBe(0);
      }
    });

    it("is cleared by the set's office, the Admin or the system, and by nobody else", async () => {
      const CLEAR = `SELECT picture_id AS id FROM picture_set_clear($1, $2, $3, NULL)`;
      const made = await emptySet();
      for (const [sub, groups] of [
        ['sub-member', ['nwfl-members']],
        ['sub-treasurer', [...OFFICER, 'nwfl-office-treasurer']],
        ['sub-webmaster', [...OFFICER, 'nwfl-webmaster']],
        ['sub-x', []],
        ['sub-x', null],
        ['system', null],
        ['system:', null],
        ['system: ', null],
        ['not system:pictures', null],
      ] as const) {
        expect(await code(pool, CLEAR, [made.item, sub, groups]), JSON.stringify([sub, groups])).toBe(DENIED);
      }
      const cleared = async (sub: string, groups: string[] | null) => {
        const id = await reserve(made.item);
        await pastTheGuards(`UPDATE picture SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
        expect((await pool.query(CLEAR, [made.item, sub, groups])).rows).toEqual([{ id }]);
        return one(`SELECT actor_kind, actor_sub, actor_groups FROM audit_event WHERE subject_id = $1`, [id]);
      };
      expect(await cleared('sub-pub', PUB)).toEqual({ actor_kind: 'user', actor_sub: 'sub-pub', actor_groups: PUB });
      expect(await cleared('sub-admin', ['nwfl-admin'])).toEqual({ actor_kind: 'user', actor_sub: 'sub-admin', actor_groups: ['nwfl-admin'] });
      expect(await cleared('system:nightly', null)).toEqual({ actor_kind: 'system', actor_sub: 'system:nightly', actor_groups: [] });
    });

    it('keeps what any version still under way shows, wherever the item points, and not what a discarded one did', async () => {
      const clearSet = async (item: string): Promise<string[]> => (await pool.query<{ id: string }>(`SELECT picture_id AS id FROM picture_set_clear($1, 'system:pictures', NULL, NULL)`, [item])).rows.map((r) => r.id);
      const age = (item: string) => pastTheGuards(`UPDATE picture SET created_at = now() - interval '3 days' WHERE item_id = $1`, [item]);
      const made = await published(1);
      const next = await nextVersion(made);
      await pool.query(CARRY, [made.version, next, 'sub-pub', PUB]);
      const added = await picture(made.item);
      await enter(pool, made.item, next, added, 2);
      await age(made.item);
      for (const step of [() => Promise.resolve({ code: 'ok' }), () => ready(next), () => clear(next)]) {
        expect((await step()).code).toBe('ok');
        // Approved and waiting, or not even that: the item no longer names it as the one in work.
        await pool.query(`UPDATE content_item SET working_version_id = NULL WHERE id = $1`, [made.item]);
        expect(await clearSet(made.item)).toEqual([]);
        await pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [made.item, next]);
      }
      await publish({ item: made.item, version: next, pictures: [] }, false);
      expect(await served(added, 'public')).toBe(true);
      expect(await clearSet(made.item)).toEqual([]);

      const third = await nextVersion({ ...made, version: next });
      const dropped = await picture(made.item);
      await enter(pool, made.item, third, dropped, 1);
      await age(made.item);
      expect(await clearSet(made.item)).toEqual([]);
      expect(await code(pool, `UPDATE content_version SET status = 'discarded' WHERE id = $1`, [third])).toBe('ok');
      expect(await clearSet(made.item)).toEqual([dropped]);
    });

    it('clears what nothing shows any more: replaced at once, unused after a day; never one that is live or in work', async () => {
      const clearSet = async (item: string): Promise<string[]> =>
        (await pool.query<{ id: string }>(`SELECT picture_id AS id FROM picture_set_clear($1, 'system:pictures', NULL, NULL) ORDER BY 1`, [item])).rows.map((r) => r.id);
      const age = (id: string) => pastTheGuards(`UPDATE picture SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
      const made = await published(2);
      const [a, b] = made.pictures as [string, string];
      const next = await nextVersion(made);
      await pool.query(CARRY, [made.version, next, 'sub-pub', PUB]);
      const added = await picture(made.item);
      await enter(pool, made.item, next, added, 3);
      const unused = await picture(made.item);
      const neverSent = await reserve(made.item);
      await pool.query(`DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [next, b]);
      expect(await clearSet(made.item)).toEqual([]);
      await publish({ item: made.item, version: next, pictures: [] });
      expect(await clearSet(made.item)).toEqual([b]);
      await age(unused);
      await age(neverSent);
      expect(await clearSet(made.item)).toEqual([unused, neverSent].sort());
      expect(await clearSet(made.item)).toEqual([]);
      const { rows } = await pool.query<{ id: string; removal: string | null }>(`SELECT id, removal FROM picture WHERE item_id = $1`, [made.item]);
      expect(Object.fromEntries(rows.map((r) => [r.id, r.removal]))).toEqual({ [a]: null, [added]: null, [b]: 'replaced', [unused]: 'unused', [neverSent]: 'unused' });
      expect(await one(`SELECT actor_kind, actor_sub, action, to_state, payload FROM audit_event WHERE subject_id = $1`, [b])).toEqual({
        actor_kind: 'system', actor_sub: 'system:pictures', action: 'picture_cleared', to_state: 'removed', payload: { removal: 'replaced' },
      });
      // A set that was taken down can be restored, so its pictures stay.
      await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [made.item]);
      expect(await clearSet(made.item)).toEqual([]);
      expect(await code(pool, `SELECT picture_set_clear($1, 'system:pictures', NULL, NULL)`, [randomUUID()])).toBe(BAD_VALUE);
    });
  });

  describe('SERVED', () => {
    it('a public picture of a published set to everyone; a members one to members only', async () => {
      const made = await emptySet();
      const [open, closed] = [await picture(made.item), await picture(made.item)];
      await enter(pool, made.item, made.version, open, 1);
      await enter(pool, made.item, made.version, closed, 2, { audience: 'members' });
      expect([await served(open, 'public'), await served(open, 'members')]).toEqual([false, false]);
      await publish(made);
      expect([await served(open, 'public'), await served(open, 'members'), await served(closed, 'public'), await served(closed, 'members')]).toEqual([true, true, false, true]);
      const spare = await picture(made.item);
      expect([await served(spare, 'members'), await served(randomUUID(), 'public'), await served(open, 'officers'), await served(open, 'anyone')]).toEqual([false, false, false, false]);
      await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [made.item]);
      expect([await served(open, 'public'), await served(closed, 'members')]).toEqual([false, false]);
    });

    it('only what the live version shows: neither a picture of the draft nor one the live version dropped', async () => {
      const made = await published(2);
      const [kept, dropped] = made.pictures as [string, string];
      const next = await nextVersion(made);
      await pool.query(CARRY, [made.version, next, 'sub-pub', PUB]);
      const added = await picture(made.item);
      await enter(pool, made.item, next, added, 3);
      await pool.query(`DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [next, dropped]);
      const all = async () => {
        const answers: boolean[] = [];
        for (const id of [kept, dropped, added]) for (const audience of ['public', 'members']) answers.push(await served(id, audience));
        return answers;
      };
      expect(await all()).toEqual([true, true, true, true, false, false]);
      await publish({ item: made.item, version: next, pictures: [] });
      expect(await all()).toEqual([true, true, false, false, true, true]);
    });

    it('nothing of a set that is not for the website, and only to members of a members-only set', async () => {
      const off = await set(1);
      await pool.query(`UPDATE content_version SET target_website = false WHERE id = $1`, [off.version]);
      await publish(off);
      expect([await served(off.pictures[0]!, 'public'), await served(off.pictures[0]!, 'members')]).toEqual([false, false]);
      const members = await published(1, { audience: 'members' }, 'members');
      expect([await served(members.pictures[0]!, 'public'), await served(members.pictures[0]!, 'members')]).toEqual([false, true]);
      // Were a public picture ever in such a set, or in an officers' one, the set would still decide.
      const wrong = await published(1);
      const under = async (visibility: string) => {
        await pastTheGuards(`UPDATE content_version SET visibility = $2, target_newsletter = false WHERE id = $1`, [wrong.version, visibility]);
        return [await served(wrong.pictures[0]!, 'public'), await served(wrong.pictures[0]!, 'members')];
      };
      expect([await under('members'), await under('officers')]).toEqual([[false, true], [false, false]]);
    });

    it('nothing the rule no longer allows, from the moment it is switched', async () => {
      await rule('not_needed', 'first_names_agreed');
      const people = (await published(1, { people: 'not_all_agreed' })).pictures[0]!;
      const named = (await published(1, { names_in_text: 'first_names_agreed' })).pictures[0]!;
      const both = async (id: string) => [await served(id, 'public'), await served(id, 'members')];
      expect([await both(people), await both(named)]).toEqual([[true, true], [true, true]]);
      await rule('members_until_agreed', 'none');
      expect([await both(people), await both(named)]).toEqual([[false, true], [false, true]]);
      await rule('agreed_only', 'none');
      expect(await both(people)).toEqual([false, false]);
    });

    it("nothing while the site's privacy setting for pictures is not \"show\", or is missing, or a mark hides the piece", async () => {
      const made = await published(1);
      const id = made.pictures[0]!;
      const asked = async (): Promise<boolean> => (await owner.query<{ ok: boolean }>(`SELECT picture_servable($1, 'public') AS ok`, [id])).rows[0]!.ok;
      expect(await asked()).toBe(true);
      for (const action of ['blur', 'hide']) {
        await owner.query('BEGIN');
        try {
          await owner.query(`UPDATE redaction_policy SET action = $1 WHERE audience = 'public' AND category = 'image'`, [action]);
          expect(await asked(), action).toBe(false);
        } finally {
          await owner.query('ROLLBACK');
        }
      }
      await owner.query('BEGIN');
      try {
        await owner.query(`DELETE FROM redaction_policy WHERE audience = 'public' AND category = 'image'`);
        expect(await asked()).toBe(false);
      } finally {
        await owner.query('ROLLBACK');
      }
      await pool.query(`SELECT redaction_mark_add('content_item', $1, NULL, NULL, 'member_phone', 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [made.item]);
      expect(await served(id, 'public')).toBe(false);
    });
  });

  describe('RACES', () => {
    /** Runs `second` on its own session while `first`'s transaction is open; says whether it waited, then lets it go. */
    const during = async (first: (c: pg.PoolClient) => Promise<unknown>, second: (c: pg.PoolClient) => Promise<Outcome>): Promise<{ waited: boolean; outcome: Outcome }> => {
      const [a, b] = [await pool.connect(), await pool.connect()];
      try {
        await a.query('BEGIN');
        await first(a);
        let settled = false;
        const running = second(b).finally(() => (settled = true));
        await new Promise((resolve) => setTimeout(resolve, 300));
        const waited = !settled;
        await a.query('COMMIT');
        return { waited, outcome: await running };
      } finally {
        a.release();
        b.release();
      }
    };

    it('a fact changed while the version is made ready waits, and is then refused', async () => {
      const made = await set(1);
      const { waited, outcome } = await during((a) => ready(made.version, a), (b) => run(b, `UPDATE picture_entry SET people = 'not_sure' WHERE version_id = $1`, [made.version]));
      expect([waited, outcome.code]).toEqual([true, STATE]);
    });

    it('a version made ready while a fact is being changed waits, and is then judged by the new fact', async () => {
      const made = await set(1);
      const { waited, outcome } = await during((a) => a.query(`UPDATE picture_entry SET people = 'not_sure' WHERE version_id = $1`, [made.version]), (b) => ready(made.version, b));
      expect([waited, outcome.message]).toEqual([true, 'the picture set is not complete: people_not_sure']);
    });

    it('a take-down with blanking waits for a carry, and blanks what it carried', async () => {
      const made = await published(1);
      const next = await nextVersion(made);
      const { waited, outcome } = await during((a) => a.query(CARRY, [made.version, next, 'sub-pub', PUB]), (b) => run(b, TAKE_DOWN, [made.pictures[0], true, null, 'sub-officer', OFFICER]));
      expect([waited, outcome.code]).toEqual([true, 'ok']);
      expect((await pool.query(`SELECT caption, alt_text FROM picture_entry WHERE picture_id = $1`, [made.pictures[0]])).rows).toEqual([{ caption: null, alt_text: null }, { caption: null, alt_text: null }]);
    });

    it('a take-down with blanking waits for a first text being written, and blanks it', async () => {
      // No text yet: the take-down would find nothing to blank here, were it not for the lock on the picture.
      const made = await set(1, { caption: null, alt_text: null });
      const { waited, outcome } = await during(
        (a) => a.query(`UPDATE picture_entry SET caption = 'A late caption' WHERE version_id = $1`, [made.version]),
        (b) => run(b, TAKE_DOWN, [made.pictures[0], true, null, 'sub-officer', OFFICER]),
      );
      expect([waited, outcome.code]).toEqual([true, 'ok']);
      expect((await entries(made.version))[0]!.facts['caption']).toBeNull();
    });

    it('a picture put back into a draft while the clearing runs is kept', async () => {
      const made = await published(2);
      const back = made.pictures[1]!;
      const next = await nextVersion(made);
      await pool.query(CARRY, [made.version, next, 'sub-pub', PUB]);
      await pool.query(`DELETE FROM picture_entry WHERE version_id = $1 AND picture_id = $2`, [next, back]);
      await publish({ item: made.item, version: next, pictures: [] });
      const third = await nextVersion({ ...made, version: next });
      const { waited, outcome } = await during((a) => enter(a, made.item, third, back, 5), (b) => run(b, `SELECT picture_set_clear($1, 'system:pictures', NULL, NULL)`, [made.item]));
      expect([waited, outcome.code]).toEqual([true, 'ok']);
      expect((await one<{ removed_at: Date | null }>(`SELECT removed_at FROM picture WHERE id = $1`, [back])).removed_at).toBeNull();
    });

    it('a take-down waits for whoever holds the set, before it touches the picture', async () => {
      const made = await published(1);
      const { waited, outcome } = await during(
        (a) => a.query(`SELECT 1 FROM content_item WHERE id = $1 FOR UPDATE`, [made.item]),
        async (b) => run(b, TAKE_DOWN, [made.pictures[0], false, null, 'sub-officer', OFFICER]),
      );
      expect([waited, outcome.code]).toEqual([true, 'ok']);
    });

    it('a closing waits for a step under way, and a step for a closing: none ends open after the close', async () => {
      const made = await set(1);
      const close = `SELECT picture_sets_open(false, 'system:made-up-release', NULL)`;
      const asOwner = (): Promise<Outcome> => run(owner, close);
      expect(await during((a) => ready(made.version, a), asOwner)).toMatchObject({ waited: true, outcome: { code: 'ok' } });
      await setsOpen(true);
      await owner.query('BEGIN');
      await owner.query(close);
      let settled = false;
      const clearing = clear(made.version).finally(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(settled).toBe(false);
      await owner.query('COMMIT');
      expect(await clearing).toMatchObject({ code: STATE, message: 'picture sets are not open yet' });
    });

    describe.each(['REPEATABLE READ', 'SERIALIZABLE'])('at %s, where a decision could rest on an old picture of the rows', (level) => {
      const REFUSED = { code: STATE, message: 'picture sets are changed at READ COMMITTED only' };
      /** Runs `step` in a transaction that saw the database before `meanwhile` changed it. */
      const after = async (meanwhile: () => Promise<unknown>, step: (c: pg.PoolClient) => Promise<Outcome>): Promise<Outcome> => {
        const client = await pool.connect();
        try {
          await client.query(`BEGIN ISOLATION LEVEL ${level}`);
          await client.query(`SELECT 1 FROM content_item LIMIT 1`);
          await meanwhile();
          return await step(client);
        } finally {
          await client.query('ROLLBACK');
          client.release();
        }
      };
      const nothing = () => Promise.resolve();

      it('no step of a set is taken', async () => {
        const made = await set(1);
        expect(await after(() => pool.query(`UPDATE picture_entry SET child = 'yes' WHERE version_id = $1`, [made.version]), (c) => ready(made.version, c))).toMatchObject(REFUSED);
        const other = await published(1);
        await pool.query(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [other.item]);
        expect(await after(nothing, (c) => run(c, `UPDATE content_item SET state = 'published', withdrawn_at = NULL WHERE id = $1`, [other.item]))).toMatchObject(REFUSED);
        // Other kinds take theirs as before.
        const article = await emptySet('public', 'article');
        expect((await after(nothing, (c) => ready(article.version, c))).code).toBe('ok');
      });

      it('no picture is taken down, cleared or carried', async () => {
        const made = await set(1, { caption: null, alt_text: null });
        const late = () => pool.query(`UPDATE picture_entry SET caption = 'A late caption' WHERE version_id = $1`, [made.version]);
        expect(await after(late, (c) => run(c, TAKE_DOWN, [made.pictures[0], true, null, 'sub-officer', OFFICER]))).toMatchObject(REFUSED);
        expect(await after(nothing, (c) => run(c, `SELECT picture_set_clear($1, 'system:pictures', NULL, NULL)`, [made.item]))).toMatchObject(REFUSED);
        const live = await published(1);
        const next = await nextVersion(live);
        expect(await after(nothing, (c) => run(c, CARRY, [live.version, next, 'sub-pub', PUB]))).toMatchObject(REFUSED);
      });

      it('what locks the row it decides on is stopped by the database itself', async () => {
        const SERIALIZATION = '40001';
        const made = await set(2);
        const [a] = made.pictures as [string];
        expect((await after(() => takeDown(a), (c) => run(c, `UPDATE picture_entry SET crop = 'top' WHERE picture_id = $1`, [a]))).code).toBe(SERIALIZATION);
        const frozen = await set(1);
        expect((await after(() => ready(frozen.version), (c) => run(c, `UPDATE picture_entry SET crop = 'top' WHERE version_id = $1`, [frozen.version]))).code).toBe(SERIALIZATION);
        expect((await after(() => rule('not_needed', 'none'), (c) => run(c, RULE, ['members_until_agreed', 'none', 'sub-admin', ['nwfl-admin']]))).code).toBe(SERIALIZATION);
      });
    });

    it('a copy added while its picture is being stored waits, and is then refused', async () => {
      const made = await emptySet();
      const id = await reserve(made.item);
      await copies(id);
      const { waited, outcome } = await during((a) => a.query(STORED, [id]), (b) => run(b, COPY, [id, 'webp_512', 'image/webp', 5, 5, randomBytes(32)]));
      expect([waited, outcome.code]).toEqual([true, STATE]);
    });
  });

  describe('F3', () => {
    it('has these keys and no other, every one NO ACTION both ways', async () => {
      const { rows } = await owner.query<{ line: string }>(
        `SELECT conrelid::regclass || ' ' || pg_get_constraintdef(oid) || ' ' || confdeltype::text || confupdtype::text AS line FROM pg_constraint
          WHERE contype = 'f' AND (conrelid::regclass::text = ANY ($1) OR confrelid::regclass::text = ANY ($1)) ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((r) => r.line)).toEqual([
        'picture FOREIGN KEY (item_id) REFERENCES content_item(id) aa',
        'picture_entry FOREIGN KEY (consent_office_id) REFERENCES office(id) aa',
        'picture_entry FOREIGN KEY (picture_id, item_id) REFERENCES picture(id, item_id) aa',
        'picture_entry FOREIGN KEY (series_id) REFERENCES event_series(id) aa',
        'picture_entry FOREIGN KEY (version_id, item_id) REFERENCES content_version(id, item_id) aa',
        'picture_place FOREIGN KEY (series_id) REFERENCES event_series(id) aa',
        'picture_place FOREIGN KEY (version_id, picture_id) REFERENCES picture_entry(version_id, picture_id) aa',
        'picture_rendition FOREIGN KEY (picture_id) REFERENCES picture(id) aa',
      ]);
    });

    it('has these triggers and no other, no rule and no domain', async () => {
      const { rows } = await owner.query<{ line: string }>(
        `SELECT tgrelid::regclass || ' ' || tgname AS line FROM pg_trigger WHERE NOT tgisinternal AND (tgrelid::regclass::text = ANY ($1) OR tgname LIKE '%picture%') ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((r) => r.line)).toEqual([
        'content_item content_item_picture_set_kind',
        'content_item content_item_picture_set_published',
        'content_version content_version_picture_set',
        'edition_item edition_item_no_picture_set',
        'edition_layout edition_layout_no_picture_set',
        'picture picture_guard',
        'picture picture_no_truncate',
        'picture_entry picture_entry_guard',
        'picture_entry picture_entry_no_truncate',
        'picture_place picture_place_guard',
        'picture_place picture_place_no_truncate',
        'picture_rendition picture_rendition_guard',
        'picture_rendition picture_rendition_no_truncate',
        'standing_piece standing_piece_no_picture_set',
      ]);
      expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class::regclass::text = ANY ($1)`, [TABLES])).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    });

    it('has only defaults that cannot fail: fixed words, now() and a random id', async () => {
      const { rows } = await owner.query<{ line: string }>(
        `SELECT d.adrelid::regclass || '.' || a.attname || ' ' || pg_get_expr(d.adbin, d.adrelid) AS line FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid::regclass::text = ANY ($1) ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((r) => r.line).filter((line) => !/ '[a-z_]+'::text$/.test(line))).toEqual([
        'picture.created_at now()',
        'picture_place.id gen_random_uuid()',
        'picture_rule.id 1',
        'picture_rule.set_at now()',
        'picture_rule.sets_open false',
      ]);
    });

    it('shows no row and no key in the error of a failing CHECK, NOT NULL or unique key, to the app role and the owner', async () => {
      const made = await set(1);
      const id = made.pictures[0]!;
      for (const db of [pool, owner]) {
        const cases: Outcome[] = [
          await run(db, `UPDATE picture_entry SET crop = 'planted' WHERE picture_id = $1`, [id]),
          await run(db, `UPDATE picture_entry SET audience = NULL WHERE picture_id = $1`, [id]),
          await run(db, `INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, $3, 5, 'sub-planted')`, [id, made.item, randomBytes(32)]),
          await run(db, `INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES (gen_random_uuid(), $1, $2, 0, 'sub-planted')`, [made.item, randomBytes(32)]),
        ];
        expect(cases.map((c) => c.code)).toEqual([CHECK, NOT_NULL, UNIQUE, CHECK]);
        for (const c of cases) {
          expect(c.detail).toBeUndefined();
          expect(c.message).not.toMatch(/planted|Pensacola/);
        }
      }
    });

    it('gives every function a fixed search path, and lets only five act as the owner', async () => {
      const { rows } = await owner.query<{ fn: string; definer: boolean; config: string[] | null }>(
        `SELECT proname AS fn, prosecdef AS definer, proconfig AS config FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND (proname LIKE 'picture%' OR proname LIKE '%picture_set%') ORDER BY 1`,
      );
      for (const { fn, config } of rows) expect(config, fn).toEqual(['search_path=pg_catalog, public, pg_temp']);
      expect(rows.filter((r) => r.definer).map((r) => r.fn)).toEqual(['picture_rule_set', 'picture_set_carry', 'picture_set_clear', 'picture_sets_hold', 'picture_take_down']);
    });

    it('audits a picture and its rule as subjects, every earlier subject still, and nothing else', async () => {
      const audit = (kind: string) => code(pool, `INSERT INTO audit_event (actor_kind, actor_groups, action, subject_kind, subject_id) VALUES ('system', '{}', 'made_up', $1, 'x')`, [kind]);
      for (const kind of ['picture', 'picture_rule', 'content_item', 'content_version', 'stored_file', 'edition', 'event_series', 'event_occurrence', 'venue', 'office', 'office_term', 'member_account', 'signup_request',
        'redaction_policy', 'redaction_change', 'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list', 'treasurer_report', 'membership_stats', 'layout_preference']) expect(await audit(kind), kind).toBe('ok');
      expect(await audit('poem')).toBe(CHECK);
    });
  });
});
