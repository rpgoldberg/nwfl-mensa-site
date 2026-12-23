// The site's shared copies of files (src/lib/shared-files.ts) in front of the REAL API: its production routes and
// caller gate over a migrated throwaway database (apps/api test/helpers/api.ts, which needs apps/api/scripts/test-db.sh).
// While somebody's copy is in memory, or on its way there, what another reader may have changes; each time that reader
// must get exactly what the API itself serves them now. Every name, number and word is made up.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { type LiveData, liveData } from '../src/data/live';
import { ContentService } from '../src/gen/nwfl/mensa/v1/content_pb.js';
import { MembershipService } from '../src/gen/nwfl/mensa/v1/membership_pb.js';
import { type Reader, grpcReads } from '../src/lib/api/client';
import { serveFile } from '../src/lib/files';
import { sharedFiles } from '../src/lib/shared-files';

// The API's harness, loaded only when live, by paths the site's type check does not follow (as machine-route-live.test.ts does).
const live = process.env['NWFL_TEST_DATABASE_URL'] !== undefined && process.env['NWFL_TEST_PG_CONTAINER'] !== undefined;
type Headers = { headers: Record<string, string> };
interface Verifier {
  verify(token: string): Promise<unknown>;
}
interface Pool {
  query<R = unknown>(sql: string, values?: unknown[]): Promise<{ rows: R[] }>;
}
interface Api {
  db: string;
  pool: Pool;
  worker: Pool;
  baseUrl: string;
  logs: Record<string, unknown>[];
  client<T extends DescService>(service: T): Client<T>;
  close(): Promise<void>;
}
interface Harness {
  startApi(prefix: string, options: { verifier: Verifier }): Promise<Api>;
  insertId(pool: Pool, sql: string): Promise<string>;
  fakeVerifier: Verifier;
  as(token: string): Headers;
}
interface Content {
  publishItem(pool: Pool, options: Record<string, unknown>): Promise<{ itemId: string; versionId: string }>;
  paragraph(...nodes: unknown[]): unknown;
  text(words: string): unknown;
}
/** The marks' service, which the site itself does not call. */
interface Marks {
  RedactionPolicyService: DescService;
  MarkSubjectKind: { CONTENT_ITEM: number };
  MarkField: { BODY: number };
  RedactionCategory: { MEMBER_PHONE: number; MEMBER_ADDRESS: number };
}
const load = <T>(file: string): Promise<T> => import(/* @vite-ignore */ new URL(`../../${file}`, import.meta.url).href) as Promise<T>;

const PHONE = '850-555-0147';
const PLACE = '12 Sample Lane';
const STORER = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };

describe.skipIf(!live)('shared copies of files in front of the real API', () => {
  let api: Api;
  let harness: Harness;
  let marks: Marks;
  let helpers: { urlFor(user: string, password: string, database: string): string };
  let hashes: { forget(): void };
  let office: string;
  let prepare: () => Promise<unknown>;
  let publish: (audience: 'public' | 'members') => Promise<{ itemId: string; file: string }>;
  let site: LiveData;
  let people = 0;
  let pieces = 0;

  beforeAll(async () => {
    harness = await load<Harness>('api/test/helpers/api.ts');
    const content = await load<Content>('api/test/helpers/content.ts');
    const { drain } = await load<{ drain(worker: Pool): Promise<unknown> }>('api/src/pdf/regenerate.ts');
    const { storeOriginal } = await load<{ storeOriginal(pool: Pool, original: unknown): Promise<unknown> }>('api/src/pdf/store.ts');
    const { linesPdf } = await load<{ linesPdf(lines: string[]): Promise<Uint8Array> }>('api/test/pdf/fixtures.ts');
    api = await harness.startApi('nwfl_sharedfiles', {
      // Members of this test's own, one for each case: a membership that ends stays ended.
      verifier: { verify: (token) => (/^m\d+$/.test(token) ? Promise.resolve({ client: 'site', subject: `sub-${token}`, groups: ['nwfl-users', 'nwfl-members'], scopes: [] }) : harness.fakeVerifier.verify(token)) },
    });
    helpers = await load<typeof helpers>('api/test/helpers/pg.ts');
    hashes = await load<typeof hashes>('api/src/pdf/copy-hash.ts');
    marks = await load<Marks>('api/src/gen/nwfl/mensa/v1/redaction_pb.ts');
    office = await harness.insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    prepare = () => drain(api.worker);
    publish = async (audience) => {
      const slug = `piece-${++pieces}`;
      const bytes = await linesPdf([`Rides for ${slug}: call ${PHONE}.`, `We meet at ${PLACE}.`]);
      const { itemId, versionId } = await content.publishItem(api.pool, {
        slug,
        officeId: office,
        title: `Sample ${slug}`,
        body: { blocks: [content.paragraph(content.text(`Rides: call ${PHONE}. We meet at ${PLACE}.`))] },
        files: [{ objectKey: `k-${slug}`, audience, bytes }],
      });
      const file = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1`, [versionId])).rows[0]!.id;
      await storeOriginal(api.pool, { fileId: file, bytes, ...STORER });
      await mark(itemId, PHONE, 'MEMBER_PHONE');
      await prepare();
      return { itemId, file };
    };
    site = liveData(grpcReads({ baseUrl: api.baseUrl, timeoutMs: 10_000 }, () => undefined));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await api?.close();
  });
  beforeEach(() => sharedFiles.forget());

  /** A phone number is withheld from the public, a home address from members too. */
  const mark = (itemId: string, quote: string, category: keyof Marks['RedactionCategory']) => {
    const client = api.client(marks.RedactionPolicyService) as unknown as { addRedactionMark(mark: unknown, options: Headers): Promise<unknown> };
    return client.addRedactionMark({ subjectKind: marks.MarkSubjectKind.CONTENT_ITEM, subjectId: itemId, field: marks.MarkField.BODY, quote, category: marks.RedactionCategory[category] }, harness.as('officer-token'));
  };
  const newMember = async (): Promise<Reader> => {
    const token = `m${++people}`;
    await api.pool.query(`INSERT INTO member_account (sub, status, route, approved_by_sub, approved_at, verified_on) VALUES ($1, 'member', 'signup', 'sub-approver', now(), '2026-10-01')`, [`sub-${token}`]);
    return { bearer: token, enrolee: true };
  };
  type Got = { status: number; bytes: string };
  /** What a reader gets from the site. */
  const get = async (from: Pick<LiveData, 'file' | 'fileHead'>, file: string, as?: Reader): Promise<Got> => {
    const res = await serveFile(from, file, as, as === undefined ? { visitor: '192.0.2.1' } : { person: as.bearer });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, bytes: res.status === 200 ? bytes.toString('latin1') : '' };
  };
  /** What the API itself serves them now, asked past the site. */
  const truth = async (file: string, as?: Reader): Promise<Got> => {
    const pieces: Uint8Array[] = [];
    try {
      for await (const { part } of api.client(ContentService).readFile({ fileId: file }, as === undefined ? {} : harness.as(as.bearer))) {
        if (part.case === 'notReady') return { status: 503, bytes: '' };
        if (part.case === 'chunk') pieces.push(part.value);
      }
    } catch {
      return { status: 404, bytes: '' };
    }
    return { status: 200, bytes: Buffer.concat(pieces).toString('latin1') };
  };
  /** The site's calls to the API, counted, each kind held back when asked to: a head once answered, a file's bytes once the API has said yes. */
  const stopped = () => {
    const calls = { heads: 0, reads: 0 };
    let open = () => {};
    let hold: 'head' | 'bytes' | undefined;
    let gate = Promise.resolve();
    const from: Pick<LiveData, 'file' | 'fileHead'> = {
      fileHead: async (id, as) => {
        const head = await site.fileHead(id, as);
        calls.heads++;
        if (hold === 'head') await gate;
        return head;
      },
      file: async (id, as, signedIn) => {
        const file = await site.file(id, as, signedIn);
        calls.reads++;
        if (file.kind !== 'pdf' || hold !== 'bytes') return file;
        const here = gate;
        const held = file.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform: async (piece, out) => (await here, out.enqueue(piece)) }));
        return { ...file, body: held };
      },
    };
    return {
      from,
      calls,
      holdBack: (what: 'head' | 'bytes') => {
        hold = what;
        gate = new Promise((resolve) => (open = resolve));
      },
      letGo: () => {
        hold = undefined;
        open();
      },
    };
  };

  it('reads a file from the API once for all members and once for all visitors, and gives each the right copy', async () => {
    const { file } = await publish('public');
    const { from, calls } = stopped();
    const members = [await newMember(), await newMember(), await newMember()];
    const [mine, theirs] = [await truth(file, members[0]), await truth(file)];
    expect([mine.status, theirs.status]).toEqual([200, 200]);
    expect(mine.bytes).not.toBe(theirs.bytes);
    for (const member of members) expect(await get(from, file, member)).toEqual(mine);
    for (let n = 0; n < 3; n++) expect(await get(from, file)).toEqual(theirs);
    expect(calls).toEqual({ heads: 6, reads: 2 });
  }, 60_000);

  it.each([
    ['at rest', false],
    ['at rest, and withdrawn since', true],
  ])('a piece whose recorded hash is that of another one in memory, %s: they get the piece they asked for', async (_what, withdrawn) => {
    const [asked, other] = [await publish('public'), await publish('public')];
    const [first, second] = [await newMember(), await newMember()];
    const [mine, theirs] = [await truth(asked.file, second), await truth(other.file, first)];
    // Only the database's owner can change what was recorded.
    const { Client: Owner } = await load<{ Client: new (options: object) => { connect(): Promise<void>; query(sql: string, values?: unknown[]): Promise<{ rowCount: number }>; end(): Promise<void> } }>('api/node_modules/pg/esm/index.mjs');
    const owner = new Owner({ connectionString: helpers.urlFor('postgres', new URL(process.env['NWFL_TEST_DATABASE_URL'] as string).password, api.db) });
    await owner.connect();
    await owner.query('ALTER TABLE publication_ledger DISABLE TRIGGER USER');
    const changed = await owner.query(`UPDATE publication_ledger SET output_sha256 = sha256($2) WHERE subject_id = $1 AND audience = 'members'`, [asked.file, Buffer.from(theirs.bytes, 'latin1')]);
    await owner.query('ALTER TABLE publication_ledger ENABLE TRIGGER USER');
    await owner.end();
    expect(changed.rowCount).toBeGreaterThan(0);
    hashes.forget();
    expect(await get(site, other.file, first)).toEqual(theirs);
    if (withdrawn) await api.client(ContentService).withdraw({ itemId: other.itemId }, harness.as('webmaster-token'));
    // The control: the API does name the other one's hash for it.
    expect(await site.fileHead(asked.file, second)).toMatchObject({ sha256: createHash('sha256').update(theirs.bytes, 'latin1').digest('hex') });
    expect(await get(site, asked.file, second)).toEqual(mine);
    expect(mine.bytes).not.toBe(theirs.bytes);
  }, 60_000);

  describe("with a members copy in memory, or on its way there", () => {
    const READERS: [string, Reader | undefined][] = [
      ['a visitor', undefined],
      ['somebody whose token the API refuses', { bearer: 'no-such-token', enrolee: true }],
      ['somebody whose sign-up is waiting', { bearer: 'pending-token', enrolee: false }],
    ];
    it.each(READERS)('%s gets the public copy, and of a members file nothing at all', async (_who, reader) => {
      const open = await publish('public');
      const closed = await publish('members');
      const member = await newMember();
      for (const { file } of [open, closed]) {
        const mine = await truth(file, member);
        expect(mine.status).toBe(200);
        const theirs = await truth(file);
        expect(theirs.status).toBe(file === open.file ? 200 : 404);
        const { from, holdBack, letGo } = stopped();
        // On its way.
        holdBack('bytes');
        const reading = get(from, file, member);
        await vi.waitFor(() => expect(sharedFiles.held()).toMatchObject({ readers: 1 }));
        const early = get(site, file, reader);
        expect(await early).toEqual(theirs);
        letGo();
        expect(await reading).toEqual(mine);
        // At rest.
        expect(await get(from, file, reader)).toEqual(theirs);
        expect(theirs.bytes).not.toBe(mine.bytes);
      }
    }, 60_000);
  });

  /** What changes for the second reader, a member as the first is. */
  const CHANGES: [string, (piece: { itemId: string; file: string }, second: Reader) => Promise<unknown>, number][] = [
    ['the piece is withdrawn', ({ itemId }) => api.client(ContentService).withdraw({ itemId }, harness.as('webmaster-token')), 404],
    ['the piece is corrected, and its new copy is not made yet', ({ itemId }) => mark(itemId, PLACE, 'MEMBER_ADDRESS'), 503],
    [
      'the piece is corrected, and its new copy is there',
      async ({ itemId }) => {
        await mark(itemId, PLACE, 'MEMBER_ADDRESS');
        await prepare();
      },
      200,
    ],
    // The control: the same steps, and the copy from before is theirs.
    ['nothing changes', () => Promise.resolve(), 200],
    ['their membership ends', (_piece, second) => api.client(MembershipService).removeMember({ subject: `sub-${second.bearer}` }, harness.as('approver-token')), 200],
  ];
  const POINTS = ["before the second reader's head", 'between their head and their reading', "while they wait for the first reader's copy", 'while they wait for a place'] as const;

  describe.each(POINTS)('%s', (point) => {
    it.each(CHANGES)('%s: they get what the API serves them now', async (what, change, status) => {
      const piece = await publish('public');
      const [first, second] = [await newMember(), await newMember()];
      const before = await truth(piece.file, second);
      expect(before.status).toBe(200);
      const { from, calls, holdBack, letGo } = stopped();
      let got: Promise<Got>;
      if (point === POINTS[0]) {
        expect(await get(from, piece.file, first)).toEqual(before);
        expect(sharedFiles.held().copies).toBe(1);
        await change(piece, second);
        got = get(from, piece.file, second);
      } else if (point === POINTS[1]) {
        holdBack('head');
        got = get(from, piece.file, second);
        await vi.waitFor(() => expect(calls.heads).toBe(1));
        await change(piece, second);
        letGo();
      } else if (point === POINTS[2]) {
        holdBack('bytes');
        const reading = get(from, piece.file, first);
        await vi.waitFor(() => expect(calls.reads).toBe(1));
        got = get(from, piece.file, second);
        await vi.waitFor(() => expect(sharedFiles.held().readers).toBe(2));
        await change(piece, second);
        letGo();
        // The first reader's file was theirs when it began.
        expect(await reading).toEqual(before);
      } else {
        const { end } = sharedFiles.fill();
        got = get(from, piece.file, second);
        await vi.waitFor(() => expect(sharedFiles.held().waiting).toBe(1));
        await change(piece, second);
        end();
      }
      const now = await got;
      expect(now).toEqual(await truth(piece.file, second));
      expect(now.status).toBe(status);
      expect(now.bytes === before.bytes).toBe(what === 'nothing changes');
      expect(sharedFiles.held()).toMatchObject({ readers: 0, waiting: 0 });
    }, 60_000);

  });
});
