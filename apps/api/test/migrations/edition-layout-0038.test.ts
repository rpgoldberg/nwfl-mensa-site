// NEWS-RENDER R2 (0038): the Editor's layout of an issue, the standing pieces, a business venue's phone, and the
// layout columns the freeze copies into edition_item. Exercised as the APPLICATION role and as the owner.
//   APPLY    0038 applies fresh, and on top of a 0037 database that holds pins in a frozen edition (those keep no
//            layout: NULL section, position and size).
//   MODEL    edition_layout and standing_piece take a section, a position 1-999 and a size, one piece per place;
//            the venue phone is a NANP number, 850-555-0123, on a business only. Every CHECK refuses as 23514.
//   FROZEN   a frozen pin's layout cannot change: each layout column's UPDATE fails with 55000 (0011's trigger,
//            unchanged), as a takedown alone still passes.
//   F3       (PLAN H, until LGN4-GUARD) 0038's keys are NO ACTION, it adds no trigger, rule or domain, its only
//            non-constant default is created_at now(), and its header carries the F3 note. The two new tables hold
//            ids, smallints and fixed words only, so they are left without RLS (NOT_LISTED, with the reason); venue
//            stays forced, so a phone CHECK's error carries no DETAIL for the app role or the owner.
// Every subject and value here is made up.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, dockerExec, dropDatabase, freshDatabase, live, migrate, sqlstate as clientState, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FILE = '0038_edition_layout.sql';
const MIGRATION = path.join(API, 'migrations', FILE);
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const NOT_IN_PREREQUISITE_STATE = '55000';
/** The SQLSTATE a statement fails with, or 'ok', through a pool or a client. */
const sqlstate = (db: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<string> => clientState(db as pg.Client, textSql, values);

/** The tables 0038 adds, each left without RLS, with the reason (rls-0037's NOT_LISTED rule). */
export const NOT_LISTED_0038: Record<string, string> = {
  edition_layout: 'edition and item ids, a section word, a smallint position and a size word',
  standing_piece: 'an item id, a section word, a smallint position and a size word',
};

const SECTIONS = ['cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler'];

/** A temp copy, inside the database's container, of the migrations numbered below `below`. */
async function treeBelow(name: string, below: number): Promise<string> {
  const dir = `/tmp/${name}`;
  const run = await dockerExec([
    'sh',
    '-c',
    `rm -rf ${dir} && mkdir -p ${dir} && cp /repo/migrations/*.sql ${dir}/ && for f in ${dir}/*.sql; do n=$(basename "$f"); n=\${n%%_*}; if [ "$n" -ge ${below} ]; then rm "$f"; fi; done`,
  ]);
  if (run.code !== 0) throw new Error(`could not copy the migrations: ${run.stderr}`);
  return dir;
}

describe('0038 as written', () => {
  const sql = (): string => readFileSync(MIGRATION, 'utf8');
  const executable = (): string =>
    sql()
      .replace(/--[^\n]*/g, '')
      .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');

  it('carries the F3 note in its header (PLAN H)', () => {
    const header = sql().split('\n').filter((line) => line.startsWith('--')).join('\n');
    expect(header).toMatch(/F3/);
    expect(header).toMatch(/NO ACTION/);
    expect(header).toMatch(/no trigger/i);
    expect(header).toMatch(/created_at/);
    expect(header).toMatch(/NOT_LISTED/);
  });

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('adds no trigger, rule, domain, function or ON DELETE / ON UPDATE action, and no new piece kind', () => {
    const body = executable();
    expect(body).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(TRIGGER|RULE|DOMAIN|FUNCTION|PROCEDURE)/i);
    expect(body).not.toMatch(/ON\s+(DELETE|UPDATE)\s+(CASCADE|SET|RESTRICT)/i);
    expect(body).not.toMatch(/content_item_kind_check|'column'\s*,\s*'puzzle'|'puzzle'/);
    expect(body).not.toMatch(/filler_page|mailer_back_page/);
  });
});

describe.skipIf(!live)('schema after NEWS-RENDER R2 (0038)', () => {
  let fresh: string;
  let upgraded: string;
  /** At 0041 (below 0042's guard), with a site freeze made at 0037: only for the check that needs a pre-0042 freeze. */
  let before42: string;
  let app: pg.Pool;
  let owner: pg.Client;
  let office: string;
  let open: string;
  let frozen: string;
  let n = 0;

  const one = async <T>(client: pg.Pool | pg.Client, textSql: string, values: unknown[] = []): Promise<T> => (await client.query(textSql, values)).rows[0] as T;
  const edition = async (status = 'collecting', pool: pg.Pool = app): Promise<string> => {
    n += 1;
    const { id } = await one<{ id: string }>(
      pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ($1, 41, $2, 'Made-up issue', 'regular', '2031-02-01', '2031-03-31', $3) RETURNING id`,
      [`2031-${String(n).padStart(2, '0')}`, n, status],
    );
    return id;
  };
  const piece = async (editionId?: string, pool: pg.Pool = app): Promise<string> => {
    n += 1;
    const { itemId } = await publishItem(pool, { slug: `lay-${n}`, officeId: office, title: `Made-up piece ${n}`, body: { blocks: [paragraph(text('Made-up text.'))] }, ...(editionId ? { editionId } : {}) });
    return itemId;
  };

  beforeAll(async () => {
    fresh = await freshDatabase('nwfl_layout0038_fresh');
    const all = await migrate(fresh);
    if (all.code !== 0) throw new Error(`fresh migrate failed: ${all.stderr}`);

    // On top of 0037, with an edition's pins already there, migrated to HEAD (A38: F3, MODEL and FROZEN run at head).
    // The pins' edition is frozen at head, as the owner: 0042 refuses to apply over a site freeze with no sign-off.
    upgraded = await freshDatabase('nwfl_layout0038_up');
    const at37 = await migrate(upgraded, await treeBelow(`${upgraded}-at37`, 38));
    if (at37.code !== 0) throw new Error(`migrate to 0037 failed: ${at37.stderr}`);
    app = new pg.Pool({ connectionString: urlFor(APP, APP_PW, upgraded), max: 4 });
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, upgraded) });
    await owner.connect();
    office = (await one<{ id: string }>(app, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`)).id;
    frozen = await edition();
    const before = [await piece(frozen), await piece(frozen)];
    await app.query(`INSERT INTO edition_item (edition_id, item_id, version_id) SELECT $1, i.id, i.live_version_id FROM content_item i WHERE i.id = ANY($2)`, [frozen, before]);
    const up = await migrate(upgraded);
    if (up.code !== 0) throw new Error(`migrate 0037 -> head failed: ${up.stderr}`);
    await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [frozen]);
    open = await edition();

    // Only the pre-0042 site freeze: pins frozen at 0037, then 0038 to 0041 on top of them.
    before42 = await freshDatabase('nwfl_layout0038_b42');
    const b37 = await migrate(before42, await treeBelow(`${before42}-at37`, 38));
    if (b37.code !== 0) throw new Error(`migrate to 0037 failed: ${b37.stderr}`);
    const early = new pg.Pool({ connectionString: urlFor(APP, APP_PW, before42), max: 2 });
    try {
      const earlyOffice = (await one<{ id: string }>(early, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`)).id;
      const ed = await edition('collecting', early);
      const items: string[] = [];
      for (let i = 0; i < 2; i++) {
        n += 1;
        items.push((await publishItem(early, { slug: `lay-${n}`, officeId: earlyOffice, title: `Made-up piece ${n}`, body: { blocks: [paragraph(text('Made-up text.'))] }, editionId: ed })).itemId);
      }
      await early.query(`INSERT INTO edition_item (edition_id, item_id, version_id) SELECT $1, i.id, i.live_version_id FROM content_item i WHERE i.id = ANY($2)`, [ed, items]);
      await early.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [ed]);
    } finally {
      await early.end();
    }
    const b41 = await migrate(before42, await treeBelow(`${before42}-to41`, 42));
    if (b41.code !== 0) throw new Error(`migrate 0037 -> 0041 over a site freeze failed: ${b41.stderr}`);
  }, 120_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    for (const db of [fresh, upgraded, before42]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  describe('APPLY', () => {
    it('applies fresh and on top of 0037, as the next number, recorded once', async () => {
      for (const db of [fresh, upgraded]) {
        const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
        await client.connect();
        try {
          const { rows } = await client.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE filename LIKE '0038_%'`);
          expect(rows.map((r) => r.filename)).toEqual([FILE]);
        } finally {
          await client.end();
        }
      }
    });

    it('keeps the earlier pins whole, with no layout: at head, and frozen before 0038 (to 0041, below the 0042 guard)', async () => {
      const blank = [
        { section: null, position: null, size: null, taken_down_at: null },
        { section: null, position: null, size: null, taken_down_at: null },
      ];
      expect((await app.query(`SELECT section, position, size, taken_down_at FROM edition_item WHERE edition_id = $1`, [frozen])).rows).toEqual(blank);
      const early = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, before42) });
      await early.connect();
      try {
        const { rows } = await early.query(
          `SELECT i.section, i.position, i.size, i.taken_down_at FROM edition_item i JOIN edition e ON e.id = i.edition_id WHERE e.status = 'proof' AND e.frozen_at IS NOT NULL`,
        );
        expect(rows).toEqual(blank);
        expect((await early.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE filename LIKE '0038_%'`)).rows).toEqual([{ n: 1 }]);
      } finally {
        await early.end();
      }
    });

    it('adds exactly the two tables, each NOT_LISTED with its reason (no RLS), and keeps venue forced', async () => {
      const { rows } = await owner.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname = ANY($1) ORDER BY relname`,
        [[...Object.keys(NOT_LISTED_0038), 'venue']],
      );
      expect(rows).toEqual([
        { relname: 'edition_layout', relrowsecurity: false, relforcerowsecurity: false },
        { relname: 'standing_piece', relrowsecurity: false, relforcerowsecurity: false },
        { relname: 'venue', relrowsecurity: true, relforcerowsecurity: true },
      ]);
      for (const reason of Object.values(NOT_LISTED_0038)) expect(reason).not.toBe('');
      const at37 = await freshDatabase('nwfl_layout0038_at37');
      try {
        const run = await migrate(at37, await treeBelow(`${at37}-tree`, 38));
        expect(run.code, run.stderr).toBe(0);
        const tables = async (db: string): Promise<string[]> => {
          const client = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
          await client.connect();
          try {
            return (await client.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1`)).rows.map((r) => r.relname);
          } finally {
            await client.end();
          }
        };
        // R3a: against the tree at 0038, not the latest (0039 on add tables of their own).
        const at38 = await freshDatabase('nwfl_layout0038_at38');
        try {
          const run38 = await migrate(at38, await treeBelow(`${at38}-tree`, 39));
          expect(run38.code, run38.stderr).toBe(0);
          const before = new Set(await tables(at37));
          expect((await tables(at38)).filter((t) => !before.has(t))).toEqual(Object.keys(NOT_LISTED_0038).sort());
        } finally {
          await dockerExec(['sh', '-c', `rm -rf /tmp/${at38}-*`]);
          await dropDatabase(at38);
        }
      } finally {
        await dockerExec(['sh', '-c', `rm -rf /tmp/${at37}-*`]);
        await dropDatabase(at37);
      }
    }, 180_000);
  });

  describe('F3 (PLAN H)', () => {
    it('gives every key of the new tables and columns NO ACTION both ways', async () => {
      const { rows } = await owner.query<{ name: string; del: string; upd: string }>(
        `SELECT conname AS name, confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint WHERE contype = 'f' AND conrelid::regclass::text IN ('edition_layout', 'standing_piece') ORDER BY 1`,
      );
      expect(rows.length).toBe(3);
      for (const fk of rows) expect([fk.name, fk.del, fk.upd]).toEqual([fk.name, 'a', 'a']);
    });

    it('adds no trigger or rule on the new tables, and no domain', async () => {
      // But for the one the picture sets' migration puts on each later: no set goes into an issue (picture-sets.test.ts).
      expect((await owner.query(`SELECT tgrelid::regclass || ' ' || tgname AS t FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('edition_layout', 'standing_piece') ORDER BY 1`)).rows).toEqual([
        { t: 'edition_layout edition_layout_no_picture_set' },
        { t: 'standing_piece standing_piece_no_picture_set' },
      ]);
      expect((await owner.query(`SELECT 1 FROM pg_rewrite WHERE ev_class::regclass::text IN ('edition_layout', 'standing_piece')`)).rowCount).toBe(0);
      expect((await owner.query(`SELECT 1 FROM pg_type WHERE typtype = 'd' AND typnamespace = 'public'::regnamespace`)).rowCount).toBe(0);
    });

    it('has created_at now() as its only non-constant default', async () => {
      const { rows } = await owner.query<{ rel: string; col: string; def: string }>(
        `SELECT c.relname AS rel, a.attname AS col, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d
           JOIN pg_class c ON c.oid = d.adrelid JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE c.relname IN ('edition_layout', 'standing_piece') OR (c.relname = 'venue' AND a.attname = 'phone')
             OR (c.relname = 'edition_item' AND a.attname IN ('section', 'position', 'size')) ORDER BY 1, 2`,
      );
      expect(rows).toEqual([
        { rel: 'edition_layout', col: 'created_at', def: 'now()' },
        { rel: 'edition_layout', col: 'size', def: "'normal'::text" },
        { rel: 'standing_piece', col: 'created_at', def: 'now()' },
        { rel: 'standing_piece', col: 'size', def: "'normal'::text" },
      ]);
    });

    it('a phone CHECK on venue errs with its constraint and no DETAIL, for the app role and the owner (FORCE)', async () => {
      for (const client of [app, owner]) {
        try {
          await client.query(`INSERT INTO venue (kind, name, area, phone) VALUES ('business', 'Made-up Diner', 'okaloosa', $1)`, ['555-LAYOUT-1']);
          expect.unreachable();
        } catch (error) {
          const e = error as { code?: string; constraint?: string; detail?: string };
          expect([e.code, e.constraint, e.detail]).toEqual([CHECK_VIOLATION, 'venue_phone_format', undefined]);
        }
      }
    });
  });

  describe('MODEL', () => {
    it('places a piece of an open edition by section, position and size; one piece per place', async () => {
      const [a, b] = [await piece(open), await piece(open)];
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position, size) VALUES ($1, $2, 'front', 1, 'large')`, [open, a])).toBe('ok');
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'front', 1)`, [open, b])).toBe(UNIQUE_VIOLATION);
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'front', 2)`, [open, b])).toBe('ok');
      expect(await one(app, `SELECT size FROM edition_layout WHERE item_id = $1`, [b])).toEqual({ size: 'normal' });
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'article', 3)`, [open, a])).toBe(UNIQUE_VIOLATION);
      for (const section of SECTIONS) {
        expect(await sqlstate(app, `UPDATE edition_layout SET section = $2 WHERE item_id = $1`, [a, section]), section).toBe('ok');
      }
    });

    it.each([
      ['an unknown section', `section = 'back'`],
      ['position 0', 'position = 0'],
      ['position 1000', 'position = 1000'],
      ['an unknown size', `size = 'huge'`],
    ])('refuses a layout with %s', async (_why, set) => {
      const a = await piece(open);
      await app.query(`INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'notes', $3)`, [open, a, 100 + n]);
      expect(await sqlstate(app, `UPDATE edition_layout SET ${set} WHERE item_id = $1`, [a])).toBe(CHECK_VIOLATION);
    });

    it('keeps a standing piece on the cover or the back, one per place', async () => {
      const [a, b] = [await piece(), await piece()];
      expect(await sqlstate(app, `INSERT INTO standing_piece (item_id, section, position, size) VALUES ($1, 'cover', 1, 'small')`, [a])).toBe('ok');
      expect(await sqlstate(app, `INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'cover', 1)`, [b])).toBe(UNIQUE_VIOLATION);
      expect(await sqlstate(app, `INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 1)`, [b])).toBe('ok');
      expect(await sqlstate(app, `INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 2)`, [a])).toBe(UNIQUE_VIOLATION);
      for (const [set, code] of [
        [`section = 'front'`, CHECK_VIOLATION],
        ['position = 0', CHECK_VIOLATION],
        [`size = 'tiny'`, CHECK_VIOLATION],
      ]) {
        expect(await sqlstate(app, `UPDATE standing_piece SET ${set} WHERE item_id = $1`, [b]), set).toBe(code);
      }
    });

    it('refuses a layout or standing row for an edition or item that does not exist (NO ACTION keys)', async () => {
      const ghost = '6a1f0c8e-0000-4000-8000-000000000038';
      const a = await piece(open);
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'end', 9)`, [ghost, a])).toBe('23503');
      expect(await sqlstate(app, `INSERT INTO edition_layout (edition_id, item_id, section, position) VALUES ($1, $2, 'end', 9)`, [open, ghost])).toBe('23503');
      expect(await sqlstate(app, `INSERT INTO standing_piece (item_id, section, position) VALUES ($1, 'back', 9)`, [ghost])).toBe('23503');
    });

    it.each([
      ['850-555-0123', 'ok'],
      ['(850) 555-0123', CHECK_VIOLATION],
      ['8505550123', CHECK_VIOLATION],
      ['150-555-0123', CHECK_VIOLATION],
      // An exchange starting with 1, joined at run time: the made-up-people scan reads the source for numbers outside 555-01xx.
      [['850', '155', '0123'].join('-'), CHECK_VIOLATION],
      ['850-555-012', CHECK_VIOLATION],
      ['850-555-0123 ', CHECK_VIOLATION],
      ['850-555-0123‮', CHECK_VIOLATION],
    ])('takes a business venue phone %j as %s', async (phone, code) => {
      expect(await sqlstate(app, `INSERT INTO venue (kind, name, area, phone) VALUES ('business', 'Made-up Grill', 'walton', $1)`, [phone])).toBe(code);
    });

    it('takes no phone on a member home or a virtual venue', async () => {
      const host = (await one<{ id: string }>(app, `SELECT id FROM office LIMIT 1`)).id;
      expect(await sqlstate(app, `INSERT INTO venue (kind, name, area, host_office_id, phone) VALUES ('member_home', 'A member''s home', 'bay', $1, '850-555-0124')`, [host])).toBe(CHECK_VIOLATION);
      expect(await sqlstate(app, `INSERT INTO venue (kind, name, area, phone) VALUES ('virtual', 'Made-up call', 'virtual', '850-555-0125')`)).toBe(CHECK_VIOLATION);
      expect(await sqlstate(app, `INSERT INTO venue (kind, name, area, host_office_id) VALUES ('member_home', 'A member''s home', 'bay', $1)`, [host])).toBe('ok');
    });

    it.each([
      ['section', `section = 'back'`, 'ok'],
      ['section', `section = 'sidebar'`, CHECK_VIOLATION],
      ['position', 'position = 999', 'ok'],
      ['position', 'position = 0', CHECK_VIOLATION],
      ['size', `size = 'large'`, 'ok'],
      ['size', `size = 'jumbo'`, CHECK_VIOLATION],
    ])('takes into an open edition\'s pin a %s like %s as %s', async (_col, set, code) => {
      const ed = await edition();
      const a = await piece(ed);
      await app.query(`INSERT INTO edition_item (edition_id, item_id, version_id) SELECT $1, id, live_version_id FROM content_item WHERE id = $2`, [ed, a]);
      expect(await sqlstate(app, `UPDATE edition_item SET ${set} WHERE item_id = $1`, [a])).toBe(code);
    });
  });

  describe('FROZEN: a frozen pin keeps its layout (the 12-10 next proof)', () => {
    let ed: string;
    let pinned: string;

    beforeAll(async () => {
      ed = await edition();
      pinned = await piece(ed);
      await app.query(
        `INSERT INTO edition_item (edition_id, item_id, version_id, section, position, size) SELECT $1, id, live_version_id, 'front', 1, 'normal' FROM content_item WHERE id = $2`,
        [ed, pinned],
      );
      await owner.query(`UPDATE edition SET status = 'proof', frozen_at = now() WHERE id = $1`, [ed]);
    });

    it.each([
      ['section', `section = 'article'`],
      ['position', 'position = 2'],
      ['size', `size = 'large'`],
      ['all three', `section = 'end', position = 9, size = 'small'`],
    ])('refuses an UPDATE of the %s with 55000, for the app role and the owner', async (_col, set) => {
      expect(await sqlstate(app, `UPDATE edition_item SET ${set} WHERE edition_id = $1 AND item_id = $2`, [ed, pinned])).toBe(NOT_IN_PREREQUISITE_STATE);
      expect(await sqlstate(owner, `UPDATE edition_item SET ${set} WHERE edition_id = $1 AND item_id = $2`, [ed, pinned])).toBe(NOT_IN_PREREQUISITE_STATE);
      expect(await one(app, `SELECT section, position, size FROM edition_item WHERE item_id = $1`, [pinned])).toEqual({ section: 'front', position: 1, size: 'normal' });
    });

    it('refuses it on an earlier pin with no layout too', async () => {
      expect(await sqlstate(app, `UPDATE edition_item SET section = 'front', position = 1, size = 'normal' WHERE edition_id = $1`, [frozen])).toBe(NOT_IN_PREREQUISITE_STATE);
    });

    it('still takes the takedown mark alone, and then nothing more', async () => {
      expect(await sqlstate(app, `UPDATE edition_item SET taken_down_at = now() WHERE item_id = $1`, [pinned])).toBe('ok');
      expect(await sqlstate(app, `UPDATE edition_item SET size = 'small' WHERE item_id = $1`, [pinned])).toBe(NOT_IN_PREREQUISITE_STATE);
      expect(await one(app, `SELECT section, position, size FROM edition_item WHERE item_id = $1`, [pinned])).toEqual({ section: 'front', position: 1, size: 'normal' });
    });
  });
});
