// Give members a prepared copy of every file, officers the original (store.ts inputsFor).
// A members policy that shows every category used to hand members the stored original: the bytes as uploaded
// (their metadata too), with no link pointing to the site's leaving page, and no copy for the members page
// search to read. Members are now always given a prepared copy: nothing withheld when their policy shows it all,
// but cleaned and with the file's approved links. Officers alone are given the original. The "PDFs" are a few
// bytes no engine reads: the engine here is a stand-in. Every URL is under a reserved example name and every
// person is made up.
import { createHash } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RedactRequest } from '../../src/pdf/redact.js';
import { type Redact, copyInputs, drain, sweepCopies } from '../../src/pdf/regenerate.js';
import { ENGINE_VERSION, inputHash, inputsFor, readPdf } from '../../src/pdf/store.js';
import { APP, APP_PW, WORKER, WORKER_PW, dropDatabase, freshDatabase, live, migrate, urlFor, testPool } from '../helpers/pg.js';

const LOADER = 'system:issue-loader';
const OFFICER = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };
const ORIGIN = 'https://nwflmensa.us';
const HOME = '12 Marrowby Lane, Teskel, FL 00001';
const PHONE = '850-555-0199';
const sha = (bytes: Uint8Array | string): Buffer => createHash('sha256').update(bytes).digest();

/** A stand-in engine: every link it is given is kept, and the copy names its quotes and links. */
const seen: RedactRequest[] = [];
const keepAll: Redact = (_original, request) => {
  seen.push(request);
  const links = (request.links ?? []).map((link) => link.id);
  return Promise.resolve({ kind: 'redacted', pdf: new Uint8Array(Buffer.from(`copy:${request.quotes.join('|')}:${links.join(',')}`)), boxes: [], kept: links });
};

describe.skipIf(!live)('Give members a prepared copy of every file, officers the original', () => {
  let database: string;
  let app: pg.Pool;
  let worker: pg.Pool;
  let office: string;
  let serial = 0;

  async function file(audience: string): Promise<{ file: string; item: string; bytes: Buffer }> {
    serial++;
    const item = (await app.query<{ id: string }>(`INSERT INTO content_item (slug, kind, office_id) VALUES ($1, 'document', $2) RETURNING id`, [`issue-${serial}`, office])).rows[0]!.id;
    const version = (await app.query<{ id: string }>(`INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id) VALUES ($1, 1, 'Issue', $2, $3) RETURNING id`, [item, LOADER, office])).rows[0]!.id;
    const bytes = Buffer.from(`%PDF-1.7\n% issue ${serial}\n%%EOF\n`, 'latin1');
    const fileId = (
      await app.query<{ id: string }>(
        `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, 'i.pdf', 'application/pdf', $3, $4, $5) RETURNING id`,
        [version, `k-${serial}`, bytes.length, sha(bytes), audience],
      )
    ).rows[0]!.id;
    await app.query(`SELECT pdf_original_put($1, $2, $3, '{}', NULL)`, [fileId, bytes, LOADER]);
    return { file: fileId, item, bytes };
  }
  const link = { id: 'm'.repeat(26), page: 1, rect: [72, 700, 300, 714], url: 'https://site.example/a', host: 'site.example', kind: 'web', confirm: false };
  const attach = (fileId: string) => app.query(`SELECT pdf_links_attach($1, $2::jsonb, 'LINKS', $3, $4, NULL)`, [fileId, JSON.stringify([link]), sha('approved'), LOADER]);
  const mark = (item: string, quote: string, category: string) =>
    app.query(`SELECT redaction_mark_add('content_item', $1, 'body', $2, $3, $4, $5, NULL)`, [item, quote, category, OFFICER.sub, OFFICER.groups]);
  const set = (audience: string, category: string, to: string) =>
    app.query(`SELECT redaction_propose('nwflorida', $1, $2, $3, $4, $5, NULL)`, [audience, category, to, OFFICER.sub, OFFICER.groups]);
  const membersShowAll = () => set('members', 'member_address', 'show');
  const membersDefault = () => set('members', 'member_address', 'redact');

  beforeAll(async () => {
    database = await freshDatabase('nwfl_memberscopy');
    const run = await migrate(database);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    app = testPool({ connectionString: urlFor(APP, APP_PW, database), max: 4 });
    worker = testPool({ connectionString: urlFor(WORKER, WORKER_PW, database), max: 3 });
    office = (await app.query<{ id: string }>(`INSERT INTO office (slug, title, kind) VALUES ('editor', 'Newsletter Editor', 'appointed') RETURNING id`)).rows[0]!.id;
  }, 60_000);

  afterAll(async () => {
    await membersDefault().catch(() => undefined);
    await Promise.all([app?.end(), worker?.end()]);
    if (database !== undefined) await dropDatabase(database);
  });

  it('with every members cell on show, gives members a prepared copy: nothing withheld, cleaned, with its links', async () => {
    const { file: id, item } = await file('members');
    await attach(id);
    await mark(item, HOME, 'member_address');
    await membersShowAll();
    try {
      const inputs = await inputsFor(app, id, 'members', undefined, ORIGIN);
      expect(inputs?.kind).toBe('copy');
      if (inputs?.kind !== 'copy') return;
      expect(inputs.request).toMatchObject({ quotes: [], redactsAny: true, image: 'show', origin: ORIGIN });
      expect(inputs.request.links.map((l) => l.id)).toEqual([link.id]);
      expect(inputs.hash).toEqual(inputHash(sha(`%PDF-1.7\n% issue ${serial}\n%%EOF\n`), inputs.request, ENGINE_VERSION, { [link.id]: link.url }));
      expect(await readPdf(app, id, 'members')).toEqual({ kind: 'not_ready' });
      seen.length = 0;
      await drain(worker, { redact: keepAll, origin: ORIGIN });
      expect(seen.some((request) => request.quotes.length === 0 && request.redactsAny)).toBe(true);
      const read = await readPdf(app, id, 'members');
      expect(read).toMatchObject({ kind: 'pdf', original: false });
      if (read.kind === 'pdf') expect(Buffer.from(read.pdf).toString('latin1')).toBe(`copy::${link.id}`);
    } finally {
      await membersDefault();
    }
  });

  it('gives officers the original, as before, and the public its own copy, as before', async () => {
    const { file: id, item } = await file('public');
    await mark(item, PHONE, 'member_phone');
    await membersShowAll();
    try {
      expect(await inputsFor(app, id, 'officers', undefined, ORIGIN)).toEqual({ kind: 'original' });
      const pub = await inputsFor(app, id, 'public', undefined, ORIGIN);
      expect(pub?.kind).toBe('copy');
      if (pub?.kind === 'copy') expect(pub.request.quotes).toEqual([PHONE]);
      await drain(worker, { redact: keepAll, origin: ORIGIN });
      expect(await readPdf(app, id, 'officers')).toMatchObject({ kind: 'pdf', original: true });
    } finally {
      await membersDefault();
    }
  });

  it('lets the members page search read the members copy (copyInputs), and the worker make it', async () => {
    const { file: id } = await file('members');
    await membersShowAll();
    try {
      const inputs = await inputsFor(app, id, 'members', undefined, ORIGIN);
      const search = await copyInputs(app, id, 'members', ORIGIN);
      expect(search).not.toBeNull();
      if (inputs?.kind === 'copy') expect(search?.hash).toEqual(inputs.hash);
      await sweepCopies(worker, { origin: ORIGIN });
      await drain(worker, { redact: keepAll, origin: ORIGIN });
      const made = await worker.query<{ n: string }>(`SELECT count(*) AS n FROM pdf_copy WHERE file_id = $1 AND status = 'ready'`, [id]).catch(async () => app.query<{ n: string }>(`SELECT count(*) AS n FROM pdf_copy WHERE file_id = $1 AND status = 'ready'`, [id]));
      expect(Number(made.rows[0]!.n)).toBe(1);
    } finally {
      await membersDefault();
    }
  });

  it('leaves the hash of a members copy under today\'s policy (home addresses withheld) as it was: nothing is made again on the roll', async () => {
    const { file: id, item, bytes } = await file('members');
    await mark(item, HOME, 'member_address');
    const inputs = await inputsFor(app, id, 'members', undefined, ORIGIN);
    expect(inputs?.kind).toBe('copy');
    const request = { quotes: [HOME], redactsAny: true, image: 'show' as const, origin: ORIGIN, links: [], membersWithhold: [true] };
    if (inputs?.kind === 'copy') expect(inputs.hash).toEqual(inputHash(sha(bytes), request, ENGINE_VERSION, {}));
  });
});
