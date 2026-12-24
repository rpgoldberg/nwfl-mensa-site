// MLOGIN S3, the issue loader against a migrated database and the real API:
// one public-visibility DOCUMENT item, written and approved by
// system:issue-loader, with a public file and a members file. The public gets
// NOT_FOUND for the members file and, through ReadFile, a redacted copy of the
// public one; a member a copy without home addresses; an officer the
// originals. Its marks are file marks (0020), anchored in both PDFs, so the
// issue is listed for everyone.
// A repeated run changes nothing, and each database-side refusal leaves
// nothing behind. Every person here is made up.
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { Code, ConnectError } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { ContentService, ItemVisibility, type ReadFileResponse } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { LOADER, LoadError, type LoadResult, type Mark, applyBundle, marksSha256, parseBundle, runLoad } from '../../src/load/load.js';
import { redactPdf } from '../../src/pdf/redact.js';
import { readPdf } from '../../src/pdf/store.js';
import { loadLens } from '../../src/redaction/lens.js';
import { subjectKey } from '../../src/redaction/render.js';
import { drain } from '../../src/pdf/regenerate.js';
import { type Api, MEMBER, OFFICER, as, insertId, startApi } from '../helpers/api.js';
import { COMMIT, by, forwarder } from '../helpers/forwarder.js';
import { APP, APP_PW, live, testPool, urlFor, url } from '../helpers/pg.js';
import { tlsPg } from '../helpers/tls-pg.js';
import { extractAll } from '../pdf/extract.js';
import { ADDRESS, EMAIL, KEPT, MARKS, MEMBERS_ONLY, NAME, PHONE, issueJson, cutsHash, linesCut, membersPdf, publicInputHash, publicPdf, repeated, resaved, sha256, stdinOf } from './bundle.js';

type Read = { bytes: Buffer } | { error: { code: Code; message: string } };

describe.skipIf(!live)('the issue loader, on the database', () => {
  let api: Api;
  let office: string;
  let database: string;
  let pub: Uint8Array;
  let members: Uint8Array;
  // Each test awaits the one load itself, so a failed load fails every test that depends on it.
  let loading: Promise<LoadResult>;

  async function read(fileId: string, options: { headers?: Record<string, string> } = {}): Promise<Read> {
    const messages: ReadFileResponse[] = [];
    try {
      for await (const message of api.client(ContentService).readFile({ fileId }, options)) messages.push(message);
    } catch (error) {
      const e = ConnectError.from(error);
      return { error: { code: e.code, message: e.message } };
    }
    return { bytes: Buffer.concat(messages.flatMap((m) => (m.part.case === 'chunk' ? [Buffer.from(m.part.value)] : []))) };
  }
  const pdfOf = async (fileId: string, options: { headers?: Record<string, string> } = {}): Promise<Buffer> => {
    const result = await read(fileId, options);
    if ('error' in result) throw new Error(`expected a PDF, got ${result.error.message}`);
    return result.bytes;
  };
  /** Row counts of every table a load writes. */
  const counts = async (): Promise<Record<string, number>> => {
    const tables = ['content_item', 'content_version', 'content_version_editor', 'stored_file', 'pdf_original', 'redaction_mark', 'redaction_mark_anchor', 'audit_event', 'publication_ledger', 'pdf_regen'];
    const out: Record<string, number> = {};
    for (const table of tables) out[table] = Number((await api.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
    return out;
  };
  const load = async (options: Parameters<typeof issueJson>[0] = {}) => applyBundle(api.pool, parseBundle(await issueJson(options)));

  beforeAll(async () => {
    api = await startApi('nwfl_loader');
    database = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed') RETURNING id`);
    pub = await publicPdf('2026-10');
    members = await membersPdf('2026-10');
    loading = issueJson({ publicPdf: pub, membersPdf: members }).then((json) => applyBundle(api.pool, parseBundle(json)));
    await loading.catch(() => undefined);
  }, 60_000);

  afterAll(async () => {
    await api?.close();
  });

  describe('what one load writes', () => {
    it('reports a load, with the item and both files', async () => {
      const loaded = await loading;
      expect(loaded.status).toBe('loaded');
      expect(loaded.marks).toBe(MARKS.length);
      for (const id of [loaded.itemId, loaded.publicFileId, loaded.membersFileId]) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('is one public-visibility DOCUMENT item and version, written by the loader, on the S4 contract', async () => {
      const loaded = await loading;
      const item = (
        await api.pool.query(
          `SELECT i.slug, i.kind, i.state, i.office_id, i.working_version_id, v.n, v.title, v.summary, v.visibility, v.created_by_sub, v.acting_office_id,
             v.target_website, v.target_newsletter, v.target_email, v.edition_id, v.status, v.body_src
           FROM content_item i JOIN content_version v ON v.id = i.live_version_id WHERE i.id = $1`,
          [loaded.itemId],
        )
      ).rows;
      expect(item).toEqual([
        {
          slug: 'pensa-mensa-2026-10',
          kind: 'document',
          state: 'published',
          office_id: office,
          working_version_id: null,
          n: 1,
          title: 'Pensa Mensa, October-November 2026',
          summary: 'Volume 30, Number 5',
          visibility: 'public',
          created_by_sub: LOADER,
          acting_office_id: office,
          target_website: true,
          // The newsletter agent's ExportEdition never picks the issue up.
          target_newsletter: false,
          target_email: false,
          edition_id: null,
          status: 'approved',
          body_src: '',
        },
      ]);
      expect((await api.pool.query(`SELECT count(*)::int AS n FROM content_version WHERE item_id = $1`, [loaded.itemId])).rows[0]).toEqual({ n: 1 });
      expect((await api.pool.query(`SELECT subject FROM content_version_editor WHERE version_id = (SELECT live_version_id FROM content_item WHERE id = $1)`, [loaded.itemId])).rows).toEqual([
        { subject: LOADER },
      ]);
    });

    it('is approved by the loader as self_breakglass, the reason naming the approval, the marks hash, the public input hash and the members sha256', async () => {
      const loaded = await loading;
      const row = (
        await api.pool.query<{ approved_by_sub: string; approval_kind: string; approval_reason: string; public_ast: unknown; content_hash: Buffer | null }>(
          `SELECT approved_by_sub, approval_kind, approval_reason, public_ast, content_hash FROM content_version WHERE id = (SELECT live_version_id FROM content_item WHERE id = $1)`,
          [loaded.itemId],
        )
      ).rows[0]!;
      expect(row.approved_by_sub).toBe(LOADER);
      expect(row.approval_kind).toBe('self_breakglass');
      expect(row.approval_reason).toContain('PUBCOPY');
      expect(row.approval_reason).toContain(marksSha256(MARKS));
      expect(row.approval_reason).toBe(
        `Issue loader, approved as PUBCOPY for everyone: Pensa Mensa, October-November 2026 (Volume 30, Number 5), posted as editor: marks sha256 ${marksSha256(MARKS)}, ` +
          `public inputHash ${publicInputHash(pub, MARKS)}, members sha256 ${sha256(members).toString('hex')}, cuts sha256 ${cutsHash(await linesCut(members))} (ranges of words 1, pictures 0, pictures painted over 0, pages with no word 0), captions 0`,
      );
      expect(row.public_ast).toEqual({ blocks: [] });
      expect(row.content_hash?.length).toBe(32);
    });

    it('runs on the 0029 schema: approves, then publishes as the loader, both in its one transaction (EDITOR A1)', async () => {
      const loaded = await loading;
      // 0029's columns are there (the app role cannot read the migration ledger).
      const applied = await api.pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'content_version' AND column_name IN ('published_at', 'published_by_sub')`);
      expect(applied.rowCount).toBe(2);
      const row = (
        await api.pool.query<{ status: string; approved_by_sub: string; published_by_sub: string; same_time: boolean; approval_rule: string }>(
          `SELECT status, approved_by_sub, published_by_sub, approved_at = published_at AS same_time, approval_rule FROM content_version
           WHERE id = (SELECT live_version_id FROM content_item WHERE id = $1)`,
          [loaded.itemId],
        )
      ).rows[0];
      expect(row).toEqual({ status: 'approved', approved_by_sub: LOADER, published_by_sub: LOADER, same_time: true, approval_rule: 'two_person' });
      const steps = (
        await api.pool.query<{ action: string; from_state: string; to_state: string; payload: Record<string, unknown> }>(
          `SELECT action, from_state, to_state, payload FROM audit_event WHERE item_id = $1 AND action IN ('approve_self', 'publish') ORDER BY id`,
          [loaded.itemId],
        )
      ).rows;
      expect(steps).toEqual([
        { action: 'approve_self', from_state: 'ready', to_state: 'cleared', payload: { approval_rule: 'two_person' } },
        { action: 'publish', from_state: 'cleared', to_state: 'approved', payload: { backup: false } },
      ]);
    });

    it('holds two PDFs on that one version, public and members, stored by the loader, with random ids', async () => {
      const loaded = await loading;
      const files = (
        await api.pool.query<{ id: string; audience: string; role: string; sha256: Buffer; size_bytes: string; object_key: string; filename: string; stored_by_sub: string }>(
          `SELECT f.id, f.audience, f.role, f.sha256, f.size_bytes::text, f.object_key, f.filename, o.stored_by_sub
           FROM stored_file f JOIN pdf_original o ON o.file_id = f.id
           WHERE f.version_id = (SELECT live_version_id FROM content_item WHERE id = $1) ORDER BY f.audience DESC`,
          [loaded.itemId],
        )
      ).rows;
      expect(files.map((f) => [f.id, f.audience, f.role, f.stored_by_sub])).toEqual([
        [loaded.publicFileId, 'public', 'primary', LOADER],
        [loaded.membersFileId, 'members', 'primary', LOADER],
      ]);
      expect(files[0]!.sha256.equals(sha256(pub))).toBe(true);
      expect(files[1]!.sha256.equals(sha256(members))).toBe(true);
      expect(files.map((f) => Number(f.size_bytes))).toEqual([pub.length, members.length]);
      expect(files.map((f) => f.filename)).toEqual(['pensa-mensa-2026-10.pdf', 'pensa-mensa-2026-10-members.pdf']);
      // Nothing derived from the content: not the sha256, not the slug.
      for (const file of files) {
        expect(file.object_key).toBe(`pdf_original/${file.id}`);
        expect(file.object_key).not.toContain(file.sha256.toString('hex').slice(0, 8));
      }
    });

    it('adds one mark per bundle mark, on the item, as the loader, each with its own category', async () => {
      const loaded = await loading;
      const marks = (
        await api.pool.query(`SELECT field, quote, category, status, created_by_sub FROM redaction_mark WHERE content_item_id = $1 ORDER BY quote`, [loaded.itemId])
      ).rows;
      expect(marks).toEqual(
        [...MARKS].sort((a, b) => (a.quote < b.quote ? -1 : 1)).map((mark) => ({ field: 'file', quote: mark.quote, category: mark.category, status: 'active', created_by_sub: LOADER })),
      );
    });

    it('anchors each mark in the PDFs whose text layer holds its quote: both files for every synthetic mark', async () => {
      const loaded = await loading;
      const { rows } = await api.pool.query<{ quote: string; files: string[] }>(
        `SELECT m.quote, array_agg(a.file_id::text ORDER BY a.file_id) AS files FROM redaction_mark m
           LEFT JOIN redaction_mark_anchor a ON a.mark_id = m.id WHERE m.content_item_id = $1 GROUP BY m.quote ORDER BY m.quote`,
        [loaded.itemId],
      );
      const both = [loaded.publicFileId, loaded.membersFileId].sort();
      expect(rows).toEqual([...MARKS].map((mark) => mark.quote).sort().map((quote) => ({ quote, files: both })));
    });

    it('audits every step as the system, with no groups, and never writes a marked quote to the audit log', async () => {
      const rows = (
        await api.pool.query<{ actor_kind: string; actor_sub: string; actor_groups: string[]; action: string }>(
          `SELECT actor_kind, actor_sub, actor_groups, action FROM audit_event WHERE actor_sub = $1 ORDER BY id`,
          [LOADER],
        )
      ).rows;
      expect(rows.map((row) => row.action)).toEqual([
        'create',
        'file_added',
        'file_added',
        'pdf_original_store',
        'pdf_original_store',
        ...MARKS.map(() => 'redaction_mark_add'),
        'ready',
        'approve_self',
        'publish',
      ]);
      expect(rows.every((row) => row.actor_groups.length === 0)).toBe(true);
      expect(new Set(rows.filter((row) => !row.action.startsWith('pdf_') && !row.action.startsWith('redaction_')).map((row) => row.actor_kind))).toEqual(new Set(['system']));
      const all = (await api.pool.query<{ t: string }>(`SELECT string_agg(a::text, '\n') AS t FROM audit_event a`)).rows[0]!.t;
      for (const mark of MARKS) expect(all).not.toContain(mark.quote);
    });

    it('records the published version in the publication ledger', async () => {
      const loaded = await loading;
      const ledger = await api.pool.query(`SELECT audience FROM publication_ledger WHERE subject_kind = 'content_version' AND subject_id = (SELECT live_version_id FROM content_item WHERE id = $1)`, [
        loaded.itemId,
      ]);
      expect(ledger.rowCount).toBeGreaterThan(0);
    });
  });

  describe('what each audience is given', () => {
    /** What the PDF store serves this audience for the file (store.ts readPdf, the bytes ReadFile streams once it serves the file). */
    const stored = async (fileId: string, audience: 'public' | 'members' | 'officers') => readPdf(api.pool, fileId, audience);
    const storedPdf = async (fileId: string, audience: 'public' | 'members' | 'officers'): Promise<Buffer> => {
      const result = await stored(fileId, audience);
      if (result.kind !== 'pdf') throw new Error(`expected a PDF, got ${result.kind}`);
      return Buffer.from(result.pdf);
    };

    beforeAll(async () => {
      // The PDF worker, with the real engine (in process): it makes the public and members copies.
      await drain(api.worker, { redact: redactPdf });
    }, 120_000);

    it('answers the public NOT_FOUND for the members file through ReadFile, exactly as for a missing file, and the store has nothing for it', async () => {
      const loaded = await loading;
      const missing = await read('00000000-0000-4000-8000-000000000000');
      expect(missing).toEqual({ error: { code: Code.NotFound, message: '[not_found] file not found' } });
      expect(await read(loaded.membersFileId)).toEqual(missing);
      // The structural reason, which holds whatever the lens decides: the file's audience outranks the public.
      expect(await stored(loaded.membersFileId, 'public')).toEqual({ kind: 'not_found' });
    });

    it('holds, for the public, a redacted copy of the public file: no marked contact, the names and the rest readable (0022)', async () => {
      const loaded = await loading;
      const result = await stored(loaded.publicFileId, 'public');
      expect(result).toMatchObject({ kind: 'pdf', original: false });
      const bytes = await storedPdf(loaded.publicFileId, 'public');
      expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(sha256(bytes).equals(sha256(pub))).toBe(false);
      expect(sha256(bytes).equals(sha256(members))).toBe(false);
      const text = await extractAll(bytes);
      expect(text).toContain(KEPT);
      // The editor, 11-02: the public sees member names; phones, addresses and e-mails stay withheld.
      expect(text).toContain(NAME);
      for (const quote of [PHONE, ADDRESS, EMAIL]) expect(text).not.toContain(quote);
      expect(text).not.toContain(MEMBERS_ONLY);
    }, 60_000);

    it('gives an officer the originals of both files, through ReadFile', async () => {
      const loaded = await loading;
      expect((await pdfOf(loaded.membersFileId, OFFICER)).equals(Buffer.from(members))).toBe(true);
      expect((await pdfOf(loaded.publicFileId, OFFICER)).equals(Buffer.from(pub))).toBe(true);
    });

    it('holds, for a member, a copy of the members file with the home address redacted and the rest shown', async () => {
      const loaded = await loading;
      expect(await stored(loaded.membersFileId, 'members')).toMatchObject({ kind: 'pdf', original: false });
      const bytes = await storedPdf(loaded.membersFileId, 'members');
      expect(sha256(bytes).equals(sha256(members))).toBe(false);
      const text = await extractAll(bytes);
      expect(text).not.toContain(ADDRESS);
      for (const shown of [NAME, PHONE, EMAIL, MEMBERS_ONLY, KEPT]) expect(text).toContain(shown);
    }, 60_000);

    it('lists the issue for the public and members, and shows its item: its file marks are anchored in its PDFs (0020)', async () => {
      const loaded = await loading;
      const version = (await api.pool.query<{ v: string }>(`SELECT live_version_id AS v FROM content_item WHERE id = $1`, [loaded.itemId])).rows[0]!.v;
      for (const audience of ['public', 'members', 'officers']) {
        const lens = await loadLens(api.pool, audience, { items: [loaded.itemId], versions: [version] }, { uniform: true });
        expect(lens.hidden([subjectKey('content_item', loaded.itemId)], version), audience).toBe(false);
      }
      for (const who of [{}, MEMBER]) {
        const listed = await api.client(ContentService).listPublishedItems({}, who);
        expect(listed.items.map((item) => item.id)).toContain(loaded.itemId);
      }
    });

    it('gives the public, through ReadFile, the redacted copy of the public file', async () => {
      const loaded = await loading;
      expect((await pdfOf(loaded.publicFileId)).equals(await storedPdf(loaded.publicFileId, 'public'))).toBe(true);
    }, 60_000);

    it('gives a member, through ReadFile, the copy of the members file without home addresses, and the public copy of the public file', async () => {
      const loaded = await loading;
      expect((await pdfOf(loaded.membersFileId, MEMBER)).equals(await storedPdf(loaded.membersFileId, 'members'))).toBe(true);
      const text = await extractAll(await pdfOf(loaded.membersFileId, MEMBER));
      expect(text).not.toContain(ADDRESS);
      expect(text).toContain(MEMBERS_ONLY);
      expect((await pdfOf(loaded.publicFileId, MEMBER)).equals(await storedPdf(loaded.publicFileId, 'members'))).toBe(true);
    }, 60_000);
  });

  describe('a repeated run', () => {
    it('changes nothing: the same item and files are found by slug and sha256', async () => {
      const loaded = await loading;
      const before = await counts();
      const again = await applyBundle(api.pool, parseBundle(await issueJson({ publicPdf: pub, membersPdf: members })));
      expect(again).toEqual(repeated(loaded));
      expect(await counts()).toEqual(before);
    });

    it('loads a December-January issue under its two-year title, then finds it unchanged (LOAD-DEC)', async () => {
      const options = { period: '2026-12', volume: 30, number: 6 };
      const first = await applyBundle(api.pool, parseBundle(await issueJson(options)));
      expect(first.status).toBe('loaded');
      const version = (
        await api.pool.query(`SELECT i.slug, v.title, v.summary FROM content_item i JOIN content_version v ON v.id = i.live_version_id WHERE i.id = $1`, [first.itemId])
      ).rows;
      expect(version).toEqual([{ slug: 'pensa-mensa-2026-12', title: 'Pensa Mensa, December 2026-January 2027', summary: 'Volume 30, Number 6' }]);
      const before = await counts();
      const again = await applyBundle(api.pool, parseBundle(await issueJson(options)));
      expect(again).toEqual(repeated(first));
      expect(await counts()).toEqual(before);
    });

    it('changes nothing when the marks arrive in another order', async () => {
      const before = await counts();
      const again = await applyBundle(api.pool, parseBundle(await issueJson({ publicPdf: pub, membersPdf: members, marks: [...MARKS].reverse() })));
      expect(again.status).toBe('unchanged');
      expect(await counts()).toEqual(before);
    });
  });

  describe('the database-side refusals, each leaving nothing behind', () => {
    const refused = async (options: Parameters<typeof issueJson>[0], message: RegExp): Promise<void> => {
      const before = await counts();
      await expect(load(options)).rejects.toThrow(LoadError);
      await expect(load(options)).rejects.toThrow(message);
      expect(await counts()).toEqual(before);
    };

    it('refuses a public input hash other than the approved one, naming the one it computed', async () => {
      const period = '2026-06';
      const expected = publicInputHash(await publicPdf(period), MARKS);
      await refused({ period, publicInputHash: 'b'.repeat(64) }, new RegExp(`public copy.*not the approved.*${expected}`));
      expect((await api.pool.query(`SELECT 1 FROM content_item WHERE slug = 'pensa-mensa-2026-06'`)).rowCount).toBe(0);
    });

    it('refuses an office the database does not have', async () => {
      await refused({ period: '2026-02', office: 'treasurer' }, /unknown office/);
    });

    it('refuses an issue already loaded with other files, and never revises it', async () => {
      await loading;
      await refused({ publicPdf: resaved(pub), membersPdf: members }, /pensa-mensa-2026-10 is already loaded.*differ/);
      await refused({ publicPdf: pub, membersPdf: resaved(members) }, /already loaded.*differ/);
    });

    it('refuses an issue already loaded with other marks', async () => {
      await loading;
      await refused({ publicPdf: pub, membersPdf: members, marks: MARKS.slice(1) }, /already loaded.*differ/);
    });

    it('refuses a mark whose quote is in the text layer of neither PDF (fail closed), without repeating the quote', async () => {
      const marks = [...MARKS, { quote: 'Ysolde Pemberton', category: 'member_name' as const }];
      await refused({ period: '2026-04', marks }, /marks\[4\]: the quote is not in the text layer of any of the item's PDFs/);
      const error = await applyBundle(api.pool, parseBundle(await issueJson({ period: '2026-04', marks }))).catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(LoadError);
      expect((error as Error).message).not.toContain('Ysolde');
      expect((await api.pool.query(`SELECT 1 FROM content_item WHERE slug = 'pensa-mensa-2026-04'`)).rowCount).toBe(0);
    });

    it('refuses a repeat run under another approval: another reference, or another public input hash, with the same files and marks', async () => {
      await loading;
      await refused({ publicPdf: pub, membersPdf: members, reference: 'PUBCOPY-2' }, /^pensa-mensa-2026-10 is already loaded under another approval: the loader never revises an issue$/);
      await refused({ publicPdf: pub, membersPdf: members, publicInputHash: 'd'.repeat(64) }, /already loaded under another approval/);
    });

    it("refuses a slug that holds someone else's item", async () => {
      await api.pool.query(`INSERT INTO content_item (slug, kind, office_id) VALUES ('pensa-mensa-2025-08', 'document', $1)`, [office]);
      await refused({ period: '2025-08' }, /pensa-mensa-2025-08 already exists and was not written by the loader/);
    });
  });

  describe('the command', () => {
    it('loads from a pipe in production mode, prints ids and counts only, then finds the issue unchanged', async () => {
      // The database behind TLS, as a production program needs it (db/pool.ts).
      const server = await tlsPg(url as string);
      onTestFinished(() => server.close());
      const env = server.production(urlFor(APP, APP_PW, database));
      const json = JSON.stringify(await issueJson({ period: '2025-10', volume: 29, number: 5 }));
      const lines: string[] = [];
      expect(await runLoad(['-'], env, stdinOf(json, 'pipe'), (line) => lines.push(line))).toBe(0);
      expect(await runLoad(['-'], env, stdinOf(json, 'socket'), (line) => lines.push(line))).toBe(0);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toMatch(/^loaded: item [0-9a-f-]{36}, public file [0-9a-f-]{36}, members file [0-9a-f-]{36}, 4 marks, cuts: ranges of words 1, pictures 0, pictures painted over 0, pages with no word 0$/);
      expect(lines[1]).toBe(lines[0]!.replace(/^loaded/, 'unchanged').replace(/, cuts: .*$/, ''));
      for (const quote of [NAME, PHONE, ADDRESS, EMAIL]) expect(lines.join('\n')).not.toContain(quote);
    });

    it('exits 1 and says it is not known, when COMMIT got no answer: here the issue is loaded', async () => {
      const through = await forwarder();
      onTestFinished(() => through.close());
      through.loseAnswerTo = COMMIT;
      const json = JSON.stringify(await issueJson({ period: '2025-12', volume: 29, number: 6 }));
      const lines: string[] = [];
      const say = (line: string): void => void lines.push(line);
      expect(await runLoad(['-'], { DATABASE_URL: by(through, urlFor(APP, APP_PW, database)) }, stdinOf(json), say)).toBe(1);
      expect(lines).toEqual([expect.stringMatching(/^load: the database gave no answer to COMMIT: the change may have been made or not \([A-Z_]+\); look before you run it again$/)]);
      expect(await runLoad(['-'], { DATABASE_URL: urlFor(APP, APP_PW, database) }, stdinOf(json), say)).toBe(0);
      expect(lines[1]).toMatch(/^unchanged: /);
    });

    it('exits 1, nothing applied, on a database-side refusal', async () => {
      const env = { DATABASE_URL: urlFor(APP, APP_PW, database) };
      const lines: string[] = [];
      const json = JSON.stringify(await issueJson({ period: '2025-06', publicInputHash: 'c'.repeat(64) }));
      expect(await runLoad(['-'], env, stdinOf(json), (line) => lines.push(line))).toBe(1);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^load refused, nothing applied: the public copy's inputs are not the approved ones/);
    });
  });

  describe("a large issue, under the cluster's idle-in-transaction timeout scaled down", () => {
    // pg-nwfl ends a transaction idle for 30 s; reading both PDFs to anchor the marks keeps the
    // load's transaction idle that long for a large issue. Here the timeout is 250 ms, and the
    // anchoring of 60 marks over 8 pages in each of two PDFs takes longer than that.
    const marks = Array.from({ length: 60 }, (_v, n): Mark =>
      n % 2 === 0 ? { quote: `850-555-${2000 + n}`, category: 'member_phone' } : { quote: `Person${n} Madeup`, category: 'member_name' },
    );
    const issuePdf = async (label: string): Promise<Uint8Array> => {
      const doc = await PDFDocument.create({ updateMetadata: false });
      const font = await doc.embedFont(StandardFonts.Helvetica);
      for (let p = 0; p < 8; p++) {
        const page = doc.addPage([612, 792]);
        const lines = [
          label,
          ...marks.slice(p * 8, p * 8 + 8).map((mark) => `Contact ${mark.quote} for details.`),
          ...Array.from({ length: 30 }, () => 'The group meets for games, lectures and dinners across the region every month.'),
        ];
        lines.forEach((line, n) => page.drawText(line, { x: 54, y: 750 - 18 * n, size: 10, font }));
      }
      return doc.save({ useObjectStreams: false });
    };

    it('loads: the load lifts the timeout for its own transaction only', async () => {
      const pool = testPool({ connectionString: urlFor(APP, APP_PW, database), max: 1, options: '-c idle_in_transaction_session_timeout=250' });
      try {
        const bundle = parseBundle(await issueJson({ period: '2024-08', publicPdf: await issuePdf('Pensa Mensa 2024-08'), membersPdf: await issuePdf('Pensa Mensa 2024-08, members'), marks, cuts: Array.from({ length: 8 }, (_v, n) => ({ page: n + 1, start: 4, words: 1 })) }));
        const started = Date.now();
        const result = await applyBundle(pool, bundle);
        expect(result).toMatchObject({ status: 'loaded', marks: 60 });
        // The test holds only while the load outlasts the timeout.
        expect(Date.now() - started).toBeGreaterThan(250);
        expect((await pool.query<{ t: string }>(`SELECT current_setting('idle_in_transaction_session_timeout') AS t`)).rows[0]?.t).toBe('250ms');
      } finally {
        await pool.end();
      }
    }, 120_000);
  });

  describe('a repeated run after the issue was changed by hand', () => {
    const ADMIN = as('admin-token');
    const WEBMASTER = as('webmaster-token');
    const loadPeriod = async (period: string) => applyBundle(api.pool, parseBundle(await issueJson({ period })));
    const rerun = async (period: string): Promise<string> => {
      const before = await counts();
      const outcome = await loadPeriod(period).then(
        (result) => result.status,
        (error: Error) => `${error.name}: ${error.message}`,
      );
      expect(await counts()).toEqual(before);
      return outcome;
    };
    const draft = (itemId: string, title: string) =>
      api.client(ContentService).saveDraft({ itemId, title, summary: 'Volume 30, Number 5', visibility: ItemVisibility.PUBLIC, bodyMarkup: '' }, ADMIN);

    it('refuses an issue with a draft edit waiting, saying it was edited after loading', async () => {
      const first = await loadPeriod('2025-04');
      await draft(first.itemId, 'Pensa Mensa, April-May 2025 (corrected)');
      expect(await rerun('2025-04')).toBe('LoadError: pensa-mensa-2025-04 was edited after loading: the loader never revises an issue');
    });

    it('refuses an issue whose edit someone else approved, saying it was edited after loading', async () => {
      const first = await loadPeriod('2025-05');
      await draft(first.itemId, 'Pensa Mensa, May-June 2025 (corrected)');
      const content = api.client(ContentService);
      const hash = (await content.markReady({ itemId: first.itemId, targets: { website: true, newsletter: false, email: false } }, ADMIN)).item?.working?.contentHash as Uint8Array;
      await content.approve({ itemId: first.itemId, contentHash: hash }, WEBMASTER);
      await content.publish({ itemId: first.itemId, contentHash: hash }, WEBMASTER);
      const live = await api.pool.query<{ created_by_sub: string }>(`SELECT v.created_by_sub FROM content_item i JOIN content_version v ON v.id = i.live_version_id WHERE i.id = $1`, [first.itemId]);
      expect(live.rows[0]?.created_by_sub).toBe('sub-admin');
      expect(await rerun('2025-05')).toBe('LoadError: pensa-mensa-2025-05 was edited after loading: the loader never revises an issue');
    });

    it('refuses a withdrawn issue', async () => {
      const first = await loadPeriod('2025-02');
      await api.client(ContentService).withdraw({ itemId: first.itemId }, WEBMASTER);
      expect(await rerun('2025-02')).toBe(
        "LoadError: pensa-mensa-2025-02 is already loaded, and its files, marks or state differ from the bundle's: the loader never revises an issue",
      );
    });
  });

  // Last: it tightens the public policy for the rest of this database.
  describe('after a policy change that hides a category from the public', () => {
    it('refuses, because the public would be given no copy at all, so none matches the approval', async () => {
      await api.pool.query(`SELECT redaction_propose('nwflorida', 'public', 'member_email', 'hide', 'sub-officer', ARRAY['nwfl-officers'], NULL)`);
      const before = await counts();
      await expect(load({ period: '2026-04' })).rejects.toThrow(/public copy's inputs are not the approved ones: computed none/);
      expect(await counts()).toEqual(before);
    });

    it('fails, nothing applied, when the officers policy no longer shows everything: the originals cannot be read to anchor the marks', async () => {
      await api.pool.query(`SELECT redaction_propose('nwflorida', 'officers', 'member_phone', 'redact', 'sub-officer', ARRAY['nwfl-officers'], NULL)`);
      const before = await counts();
      const lines: string[] = [];
      const json = JSON.stringify(await issueJson({ period: '2026-03' }));
      expect(await runLoad(['-'], { DATABASE_URL: urlFor(APP, APP_PW, database) }, stdinOf(json), (line) => lines.push(line))).toBe(1);
      expect(lines).toEqual(['load failed, nothing applied: 42501']);
      expect(await counts()).toEqual(before);
    });
  });
});
