// 0043 (PUBLISH-TRUTH P8): version_files_carry, the one way a version made from an item's live version gets that
// version's files: its own rows with the same bytes, audiences, approved links and privacy-mark anchors, all read from
// the source. It refuses everything but the item's office (or the Admin) carrying the item's live version to its own
// working draft, once; and it lands whole or not at all. Every name and address here is made up.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ContentItem, ContentKind, ContentService, ItemState, LinkTargetStatus } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { storedLinks } from '../../src/load/links.js';
import { drain } from '../../src/pdf/regenerate.js';
import { type Api, as, dump, insertId, startApi } from '../helpers/api.js';
import { publishItem } from '../helpers/content.js';
import { MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, live, sqlstate, urlFor } from '../helpers/pg.js';
import { pagesPdf } from '../search/synthetic.js';

const PUB = as('pub-token');
const SUB = 'sub-pub';
const GROUPS = ['nwfl-members', 'nwfl-officers', 'nwfl-office-publications'];
const LOADER = 'system:issue-loader';
const PHONE = '850-555-0163';
const CARRY = `SELECT source_file, carried_file FROM version_files_carry($1, $2, $3, $4, NULL)`;
const sha = (value: string | Uint8Array): Buffer => createHash('sha256').update(value).digest();

describe('0043: the file', () => {
  it('adds one function and changes nothing else', () => {
    const sql = readFileSync(new URL('../../migrations/0043_version_files.sql', import.meta.url), 'utf8')
      .replace(/--[^\n]*/g, '')
      .replace(/\$fn\$[\s\S]*?\$fn\$/g, '');
    const statements = sql.split(';').map((statement) => statement.trim().split(/\s+/).slice(0, 2).join(' ')).filter((statement) => statement !== '');
    expect(statements).toEqual(['CREATE FUNCTION', 'REVOKE EXECUTE', 'GRANT EXECUTE']);
  });
});

describe('0043: what it copies, and what is left for the picture store (item 24)', () => {
  it('G1: takes nothing but the two versions and who the caller is: no bytes, no file id, no hash', () => {
    const sql = readFileSync(new URL('../../migrations/0043_version_files.sql', import.meta.url), 'utf8');
    expect(sql).toContain('CREATE FUNCTION version_files_carry(p_from uuid, p_to uuid, p_sub text, p_groups text[], p_trace text)');
    expect(sql.match(/CREATE FUNCTION version_files_carry\(([^)]*)\)/)![1]).not.toMatch(/bytea|p_file|sha/);
  });

  it('production prints pictures from no store: until item 24, a carried picture needs no bytes', () => {
    // Item 24 (the picture store) must make version_files_carry copy a picture's bytes, and then change this test.
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    expect(main, 'item 24: a picture store is wired in; version_files_carry (0043) must carry its bytes first').toMatch(/readImage: NO_PICTURE_STORE/);
    expect(main.match(/readImage:/g), 'item 24: a picture store is wired in; version_files_carry (0043) must carry its bytes first').toHaveLength(1);
  });
});

describe.skipIf(!live)('0043: a version keeps the files of the one it was made from', () => {
  let api: Api;
  let owner: pg.Client;
  let worker: pg.Client;
  let office: string;
  let n = 0;

  interface Piece {
    item: string;
    from: string;
    files: Record<string, string>;
  }
  /** A published document with a public, a members and an officers PDF, a phone marked in two of them, and links. */
  const piece = async (): Promise<Piece> => {
    const slug = `carry-${++n}`;
    const audiences = ['public', 'members', 'officers'] as const;
    const bytes = await Promise.all(audiences.map((audience) => pagesPdf([[`${audience} ${slug}`, ...(audience === 'officers' ? [] : [`Call ${PHONE}`])]])));
    const { itemId, versionId } = await publishItem(api.pool, {
      slug,
      kind: 'document',
      officeId: office,
      title: `Issue ${n}`,
      body: { blocks: [] },
      files: audiences.map((audience, at) => ({ objectKey: `${slug}-${audience}`, audience, bytes: bytes[at]! })),
    });
    const files: Record<string, string> = {};
    for (const [at, audience] of audiences.entries()) {
      files[audience] = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1 AND audience = $2`, [versionId, audience])).rows[0]!.id;
      await api.pool.query(`SELECT pdf_original_put($1, $2, 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [files[audience], Buffer.from(bytes[at]!)]);
    }
    await api.pool.query(`SELECT redaction_mark_add_file($1, $2, 'member_phone', $3, 'sub-officer', ARRAY['nwfl-officers'], NULL)`, [itemId, PHONE, [files['public'], files['members']]]);
    // The loader's links, written as its function writes them (the owner here: the version is not the loader's).
    const link = (c: string, file: string, path: string) =>
      owner.query(
        `INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub)
         VALUES ($1, $2, 1, '{72,600,300,614.5}', $3, 'site.example', 'web', true, 'LINKS-1', $4, $5)`,
        [c, file, `https://site.example/${path}`, sha('approved'), LOADER],
      );
    const id = (c: string): string => [...sha(`${c} ${slug}`)].slice(0, 26).map((byte) => 'abcdefghijklmnopqrstuvwxyz234567'[byte % 32]).join('');
    const ids = { on: id('a'), off: id('b'), members: id('c') };
    await link(ids.on, files['public']!, 'on');
    await link(ids.off, files['public']!, 'off');
    await link(ids.members, files['members']!, 'members');
    for (const one of Object.values(ids)) await owner.query(`INSERT INTO pdf_link_status (link_id, status, reason, by_sub) VALUES ($1, 'active', 'attached', $2)`, [one, LOADER]);
    await api.pool.query(`SELECT pdf_link_disable($1, 'broken', 'svc-nwfl-linkcheck', NULL)`, [ids.off]);
    return { item: itemId, from: versionId, files };
  };
  /** A draft made from the live version as newVersion makes one, before its files are carried. */
  const draft = async (one: Piece, sub = SUB): Promise<string> => {
    const to = await insertId(
      api.pool,
      `INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id) VALUES ($1, (SELECT max(n) + 1 FROM content_version WHERE item_id = $1), 'Again', $2, $3) RETURNING id`,
      [one.item, sub, office],
    );
    await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [one.item, to]);
    return to;
  };
  /** The working draft sent, approved and published through the workflow. */
  const publishWorking = async (itemId: string): Promise<ContentItem> => {
    const workflow = api.client(ContentService);
    const contentHash = (await workflow.markReady({ itemId, targets: { website: true, newsletter: false, email: false } }, PUB)).item!.working!.contentHash;
    await workflow.approve({ itemId, contentHash }, as('treasurer-token'));
    return (await workflow.publish({ itemId, contentHash, republishWithdrawn: true }, as('webmaster-token'))).item!;
  };
  const carry = (from: string | null, to: string | null, sub: string | null = SUB, groups: string[] | null = GROUPS) => api.pool.query<{ source_file: string; carried_file: string }>(CARRY, [from, to, sub, groups]);
  const refused = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run();
    } catch (error) {
      return `${(error as { code: string }).code}: ${(error as Error).message}`;
    }
    return 'not refused';
  };
  /** Every row a carry writes. */
  const counts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const table of ['content_version', 'stored_file', 'pdf_original', 'redaction_mark_anchor', 'pdf_link', 'pdf_link_status', 'audit_event']) {
      out[table] = (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
    }
    return out;
  };

  beforeAll(async () => {
    api = await startApi('nwfl_carry');
    const database = (await api.pool.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0]!.db;
    owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, database) });
    worker = new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, database) });
    await owner.connect();
    await worker.connect();
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('treasurer', 'Treasurer', 'elected') RETURNING id`);
  }, 120_000);
  afterAll(async () => {
    await worker?.end();
    await owner?.end();
    await api?.close();
  });

  it('item 24: no table but pdf_original and pdf_copy holds a file’s bytes, so carried rows lose none', async () => {
    const { rows } = await owner.query<{ t: string }>(
      `SELECT DISTINCT c.conrelid::regclass::text || '.' || a.attname AS t FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.atttypid = 'bytea'::regtype AND a.attnum > 0 AND NOT a.attisdropped AND a.attname !~ '(sha256|hash)'
        WHERE c.contype = 'f' AND c.confrelid = 'stored_file'::regclass ORDER BY 1`,
    );
    // A new byte column tied to a file (a picture store, item 24) holds bytes version_files_carry (0043) does not copy:
    // carry them there first. pdf_copy is made again by the worker from the carried original; hashes are not bytes.
    expect(rows.map((row) => row.t), 'item 24: a new table holds file bytes; version_files_carry (0043) must carry them').toEqual(['pdf_copy.bytes', 'pdf_original.bytes']);
  });

  describe('what is carried', () => {
    it('copies each file’s bytes, name, audience and role, its anchors and its links with their last status, and queues its copies', async () => {
      const one = await piece();
      const to = await draft(one);
      const map = new Map((await carry(one.from, to)).rows.map((row) => [row.source_file, row.carried_file]));
      expect([...map.keys()].sort()).toEqual(Object.values(one.files).sort());
      const rows = (version: string) =>
        owner.query(
          `SELECT f.filename, f.mime_type, f.size_bytes, f.sha256, f.audience, f.role, sha256(o.bytes) AS bytes, o.stored_by_sub,
                  ARRAY(SELECT a.tenant_id || a.mark_id FROM redaction_mark_anchor a WHERE a.file_id = f.id ORDER BY 1) AS anchors,
                  ARRAY(SELECT l.page || l.rect::text || l.url || l.host || l.kind || l.confirm || l.approval_reference || encode(l.links_sha256, 'hex') || l.created_by_sub
                          || (SELECT s.status || s.reason || s.by_sub FROM pdf_link_status s WHERE s.link_id = l.id ORDER BY s.at DESC, s.id DESC LIMIT 1)
                        FROM pdf_link l WHERE l.file_id = f.id ORDER BY 1) AS links
             FROM stored_file f JOIN pdf_original o ON o.file_id = f.id WHERE f.version_id = $1 ORDER BY f.filename`,
          [version],
        );
      const [source, carried] = [(await rows(one.from)).rows as Array<Record<string, unknown>>, (await rows(to)).rows as Array<Record<string, unknown>>];
      expect(carried).toEqual(source);
      // G2: each new original's bytes hash to its own row's sha256, which is the source's.
      const hashes = await owner.query<{ ok: boolean }>(`SELECT sha256(o.bytes) = f.sha256 AS ok FROM stored_file f JOIN pdf_original o ON o.file_id = f.id WHERE f.version_id = $1`, [to]);
      expect(hashes.rows).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
      expect(source.map((row) => [(row['anchors'] as string[]).length, (row['links'] as string[]).length])).toEqual([[1, 1], [0, 0], [1, 2]]);
      const links = (await owner.query<{ id: string; n: number }>(`SELECT l.id, (SELECT count(*)::int FROM pdf_link_status s WHERE s.link_id = l.id) AS n FROM pdf_link l WHERE l.file_id = ANY($1)`, [[...map.values()]])).rows;
      expect(new Set(links.map((link) => link.id)).size).toBe(3);
      for (const link of links) expect(link).toEqual({ id: expect.stringMatching(/^[a-z2-7]{26}$/) as string, n: 1 });
      const queued = await owner.query(`SELECT 1 FROM pdf_regen WHERE file_id = ANY($1)`, [[...map.values()]]);
      expect(queued.rowCount).toBe(3);
      const audit = await owner.query(`SELECT actor_sub, subject_id, payload FROM audit_event WHERE action = 'version_files_carry' ORDER BY id DESC LIMIT 1`);
      expect(audit.rows[0]).toEqual({ actor_sub: SUB, subject_id: to, payload: { from_version: one.from, files: 3, anchors: 2, links: 3 } });
    });

    it('points a carried public copy at the carried file it is a copy of, and carries a picture, which has no stored original', async () => {
      const made = (await api.client(ContentService).createItem({ kind: ContentKind.ARTICLE, officeId: office, slug: 'pair', title: 'Pair' }, PUB)).item!;
      const [item, from] = [made.id, made.working!.id];
      const whole = await insertId(
        api.pool,
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, 'pair-whole', 'whole.png', 'image/png', 10, sha256('whole'), 'members') RETURNING id`,
        [from],
      );
      const copy = await insertId(
        api.pool,
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience, role, public_copy_of) VALUES ($1, 'pair-copy', 'copy.png', 'image/png', 10, sha256('copy'), 'public', 'public_copy', $2) RETURNING id`,
        [from, whole],
      );
      await publishWorking(item);
      const to = await draft({ item, from, files: {} });
      const map = new Map((await carry(from, to)).rows.map((row) => [row.source_file, row.carried_file]));
      const { rows } = await api.pool.query(`SELECT public_copy_of, role, audience FROM stored_file WHERE id = $1`, [map.get(copy)]);
      expect(rows[0]).toEqual({ public_copy_of: map.get(whole), role: 'public_copy', audience: 'public' });
    });

    it('carries nothing from a version with no files, and says nothing in the audit', async () => {
      const { itemId, versionId } = await publishItem(api.pool, { slug: 'bare', officeId: office, title: 'Bare', body: { blocks: [] } });
      const to = await draft({ item: itemId, from: versionId, files: {} });
      const before = await counts();
      expect((await carry(versionId, to)).rows).toEqual([]);
      expect(await counts()).toEqual(before);
    });
  });

  describe('what it refuses, changing nothing', () => {
    let one: Piece;
    let other: Piece;
    let to: string;
    let before: Record<string, number>;
    beforeAll(async () => {
      one = await piece();
      other = await piece();
      to = await draft(one);
    });
    beforeEach(async () => {
      before = await counts();
    });

    it.each<[string, () => Promise<unknown>, RegExp]>([
      ['nobody named', () => carry(one.from, to, ''), /^42501: .*who does it/],
      ['nobody at all', () => carry(one.from, to, null), /^42501: .*who does it/],
      ['an officer of another office', () => carry(one.from, to, SUB, ['nwfl-members', 'nwfl-officers', 'nwfl-office-treasurer', 'nwfl-webmaster']), /^42501: .*item's office or the Admin/],
      ['a member', () => carry(one.from, to, SUB, ['nwfl-members']), /^42501: .*item's office or the Admin/],
      ['no groups', () => carry(one.from, to, SUB, []), /^42501: .*item's office or the Admin/],
      ['groups left out', () => carry(one.from, to, SUB, null), /^42501: .*item's office or the Admin/],
      ['the same office and the Admin of another chapter', () => carry(one.from, to, SUB, ['mensa-other-office-publications', 'mensa-other-admin', 'admin', 'office-publications']), /^42501: .*item's office or the Admin/],
      ['another item’s version', () => carry(other.from, to), /^22023: .*own live version/],
      ['another item’s draft', async () => carry(one.from, await draft(other)), /^22023: .*own live version/],
      ['no source', () => carry(null, to), /^22023: .*own live version/],
      ['the draft itself as its source', () => carry(to, to), /^22023: .*own live version/],
      ['no target', () => carry(one.from, null), /^22023: no such version/],
      ['a target that is not there', () => carry(one.from, '00000000-0000-4000-8000-000000000000'), /^22023: no such version/],
      ['the live version as its own target', () => carry(one.from, one.from), /^55000: .*working draft/],
      ['a draft someone else made', () => carry(one.from, to, 'sub-someone'), /^55000: .*working draft, by who made it/],
    ])('%s', async (_name, run, message) => {
      if (_name === 'another item’s draft') before['content_version']!++;
      expect(await refused(run)).toMatch(message);
      expect(await counts()).toEqual(before);
    });

    it('a version that is live no longer', async () => {
      const old = await piece();
      const next = await draft(old);
      await carry(old.from, next);
      await publishWorking(old.item);
      const third = await draft(old);
      expect(await refused(() => carry(old.from, third))).toMatch(/^22023: .*own live version/);
      expect((await carry(next, third)).rows).toHaveLength(3);
      // And once only.
      expect(await refused(() => carry(next, third))).toMatch(/^55000: .*carried once/);
    });

    it('a version sent for approval', async () => {
      const sent = await piece();
      const next = await draft(sent);
      await api.client(ContentService).markReady({ itemId: sent.item, targets: { website: true } }, PUB);
      expect(await refused(() => carry(sent.from, next))).toMatch(/^55000: .*working draft/);
    });

    it('an item marked under another chapter', async () => {
      const theirs = await piece();
      const next = await draft(theirs);
      await owner.query(`INSERT INTO tenant (id, name) VALUES ('elsewhere', 'Another chapter') ON CONFLICT DO NOTHING`);
      await owner.query(`INSERT INTO redaction_mark (tenant_id, content_item_id, field, quote, category, created_by_sub) VALUES ('elsewhere', $1, 'body', 'a made-up passage', 'member_phone', 'sub-x')`, [theirs.item]);
      const rows = await counts();
      expect(await refused(() => carry(theirs.from, next))).toMatch(/^42501: .*another chapter/);
      expect(await counts()).toEqual(rows);
    });

    it('is the app role’s alone: a definer with a fixed search_path, not PUBLIC’s or the worker’s', async () => {
      const { rows } = await owner.query(
        `SELECT p.prosecdef, p.proconfig, has_function_privilege('nwfl', p.oid, 'EXECUTE') AS app, has_function_privilege('nwfl_worker', p.oid, 'EXECUTE') AS worker,
                has_function_privilege('public', p.oid, 'EXECUTE') AS pub FROM pg_proc p WHERE p.proname = 'version_files_carry'`,
      );
      expect(rows).toEqual([{ prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], app: true, worker: false, pub: false }]);
      expect(await sqlstate(worker, CARRY, [one.from, to, SUB, GROUPS])).toBe('42501');
    });
  });

  describe('through Restore', () => {
    const content = () => api.client(ContentService);
    /** A table whose next insert fails, as a fault halfway would: the owner's trigger, for the length of `run`. */
    const breaking = async (table: string, body: string, run: () => Promise<void>): Promise<void> => {
      await owner.query(`CREATE FUNCTION truth_fault() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN ${body} END $f$`);
      await owner.query(`GRANT EXECUTE ON FUNCTION truth_fault() TO PUBLIC`);
      await owner.query(`CREATE TRIGGER aaa_truth_fault BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION truth_fault()`);
      try {
        await run();
      } finally {
        await owner.query(`DROP TRIGGER aaa_truth_fault ON ${table}`);
        await owner.query(`DROP FUNCTION truth_fault()`);
      }
    };

    it.each([
      ['an anchor that cannot be written', 'redaction_mark_anchor', `RAISE EXCEPTION 'fault';`],
      ['an anchor quietly left out', 'redaction_mark_anchor', `RETURN NULL;`],
      ['a link that cannot be written', 'pdf_link', `RAISE EXCEPTION 'fault';`],
      ['a link’s status that cannot be written', 'pdf_link_status', `RAISE EXCEPTION 'fault';`],
      ['an original that cannot be written', 'pdf_original', `RAISE EXCEPTION 'fault';`],
    ])('%s fails the whole restore and leaves nothing behind', async (_name, table, body) => {
      const one = await piece();
      await content().withdraw({ itemId: one.item }, PUB);
      const before = await counts();
      await breaking(table, body, async () => {
        await expect(content().restore({ itemId: one.item }, PUB)).rejects.toThrow();
      });
      expect(await counts()).toEqual(before);
      const item = (await content().getWorkingItem({ itemId: one.item }, PUB)).item!;
      expect(item).toMatchObject({ state: ItemState.WITHDRAWN });
      expect(item.working).toBeUndefined();
      // The fault gone, the same restore lands whole.
      await content().restore({ itemId: one.item }, PUB);
      const after = await counts();
      expect([after['stored_file']! - before['stored_file']!, after['redaction_mark_anchor']! - before['redaction_mark_anchor']!, after['pdf_link']! - before['pdf_link']!]).toEqual([3, 2, 3]);
    });

    it('is refused to another office, and nothing is made', async () => {
      const one = await piece();
      await content().withdraw({ itemId: one.item }, PUB);
      const before = await counts();
      for (const who of ['treasurer-token', 'webmaster-token', 'member-token'] as const) await expect(content().restore({ itemId: one.item }, as(who))).rejects.toThrow();
      expect(await counts()).toEqual(before);
    });

    it('gives back a marked, linked issue as it was: listed, the phone withheld from the public’s copy, its live link resolving and the dead one off', async () => {
      const one = await piece();
      await drain(api.worker);
      const given = async () => dump((await content().listPublishedItems({ kind: ContentKind.DOCUMENT })).items.find((item) => item.id === one.item)?.live?.files.map((file) => file.filename));
      const before = await given();
      await content().withdraw({ itemId: one.item }, PUB);
      await content().restore({ itemId: one.item }, PUB);
      const live = (await publishWorking(one.item)).live!;
      await drain(api.worker);
      expect(await given()).toBe(before);
      const files = Object.fromEntries((await api.pool.query<{ audience: string; id: string }>(`SELECT audience, id FROM stored_file WHERE version_id = $1`, [live.id])).rows.map((row) => [row.audience, row.id]));
      const withheld = await api.pool.query<{ audience: string; withheld: number; served: string }>(
        `SELECT audience, passages_withheld AS withheld, inputs ->> 'served' AS served FROM publication_ledger WHERE subject_id = $1 AND current_to IS NULL ORDER BY audience`,
        [files['public']],
      );
      expect(withheld.rows.find((row) => row.audience === 'public')).toEqual({ audience: 'public', withheld: 1, served: 'copy' });
      const links = (await owner.query<{ id: string; url: string }>(`SELECT id, url FROM pdf_link WHERE file_id = $1 ORDER BY url`, [files['public']])).rows;
      expect(links.map((link) => link.url)).toEqual(['https://site.example/off', 'https://site.example/on']);
      expect(await content().getLinkTarget({ linkId: links[1]!.id })).toMatchObject({ status: LinkTargetStatus.ACTIVE, url: 'https://site.example/on', fileId: files['public'] });
      await expect(content().getLinkTarget({ linkId: links[0]!.id })).rejects.toThrow('link not found');
      expect((await storedLinks(api.pool, { public: files['public']!, members: files['members']! })).links.public).toHaveLength(2);
    });
  });
});
