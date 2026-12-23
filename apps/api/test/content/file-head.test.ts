// ContentService.GetFileHead: which copy of a file this caller is served now, by its hash and the audience answered
// for, decided as ReadFile decides it and with none of the file read. The site asks it for every request, so it
// must follow every change at once, and must say of a file the caller may not have what it says of no file at all.
// Every name is made up.
import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentService, FileAudience, type FileHead } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { MembershipService } from '../../src/gen/nwfl/mensa/v1/membership_pb.js';
import { MarkField, MarkSubjectKind, RedactionCategory, RedactionPolicyService } from '../../src/gen/nwfl/mensa/v1/redaction_pb.js';
import { forget, keep } from '../../src/pdf/copy-hash.js';
import { drain } from '../../src/pdf/regenerate.js';
import { storeOriginal } from '../../src/pdf/store.js';
import { type Api, MEMBER, OFFICER, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { live, url, urlFor } from '../helpers/pg.js';
import { linesPdf } from '../pdf/fixtures.js';

const PHONE = '850-555-0147';
const STORER = { sub: 'sub-officer', groups: ['nwfl-members', 'nwfl-officers'] };
const PUBLIC = {};
type Options = { headers?: Record<string, string> };
type Refusal = { code: Code; message: string; details: unknown; headers: string[] };

describe.skipIf(!live)('ContentService.GetFileHead', () => {
  let api: Api;
  let office: string;

  const publish = async (slug: string, lines: string[], extra: { audience?: 'public' | 'members'; visibility?: 'public' | 'officers' } = {}) => {
    const bytes = await linesPdf(lines);
    const { itemId, versionId } = await publishItem(api.pool, {
      slug,
      officeId: office,
      title: `Sample ${slug}`,
      visibility: extra.visibility ?? 'public',
      body: { blocks: [paragraph(text(`Rides: call ${PHONE}.`))] },
      files: [{ objectKey: `k-${slug}`, audience: extra.audience ?? 'public', bytes }],
    });
    const file = (await api.pool.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1`, [versionId])).rows[0]!.id;
    await storeOriginal(api.pool, { fileId: file, bytes, ...STORER });
    return { itemId, file };
  };
  const mark = (itemId: string, field = MarkField.BODY, quote = PHONE, category = RedactionCategory.MEMBER_PHONE) =>
    api.client(RedactionPolicyService).addRedactionMark({ subjectKind: MarkSubjectKind.CONTENT_ITEM, subjectId: itemId, field, quote, category }, OFFICER);

  const refusal = (error: unknown): Refusal => {
    const e = ConnectError.from(error);
    return { code: e.code, message: e.message, details: e.details, headers: [...e.metadata.keys()].sort() };
  };
  const head = async (fileId: string, options: Options = PUBLIC): Promise<FileHead | 'not_ready' | Refusal> => {
    try {
      const { answer } = await api.client(ContentService).getFileHead({ fileId }, options);
      return answer.case === 'head' ? answer.value : 'not_ready';
    } catch (error) {
      return refusal(error);
    }
  };
  const read = async (fileId: string, options: Options = PUBLIC): Promise<{ head: FileHead; bytes: Buffer }> => {
    let first: FileHead | undefined;
    const chunks: Buffer[] = [];
    for await (const { part } of api.client(ContentService).readFile({ fileId }, options)) {
      if (part.case === 'head') first = part.value;
      if (part.case === 'chunk') chunks.push(Buffer.from(part.value));
    }
    return { head: first as FileHead, bytes: Buffer.concat(chunks) };
  };
  const hashOf = async (fileId: string, options: Options = PUBLIC): Promise<string> => {
    const got = await head(fileId, options);
    if (got === 'not_ready' || 'code' in got) throw new Error(`expected a head, got ${JSON.stringify(got)}`);
    return Buffer.from(got.sha256).toString('hex');
  };

  beforeAll(async () => {
    api = await startApi('nwfl_filehead');
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  }, 60_000);
  afterAll(async () => {
    await api?.close();
  });

  it('names for each reader exactly the copy ReadFile serves them: its hash, its size, its name and their audience', async () => {
    const { itemId, file } = await publish('picnic', ['Rides', `Rides: call ${PHONE} by Friday.`]);
    await mark(itemId);
    await drain(api.worker);
    const hashes = new Set<string>();
    for (const [options, audience] of [
      [PUBLIC, FileAudience.PUBLIC],
      [MEMBER, FileAudience.MEMBERS],
      [OFFICER, FileAudience.OFFICERS],
    ] as const) {
      const named = await head(file, options);
      const served = await read(file, options);
      expect(named, String(audience)).toEqual(served.head);
      expect(named).toMatchObject({ audience, sizeBytes: BigInt(served.bytes.length), mimeType: 'application/pdf' });
      const sha256 = createHash('sha256').update(served.bytes).digest('hex');
      expect(await hashOf(file, options)).toBe(sha256);
      hashes.add(sha256);
    }
    // The control: the public's copy, the members' and the original are different files.
    expect(hashes.size).toBe(3);
  }, 60_000);

  it('says not ready while the copy is being made', async () => {
    const { file } = await publish('waiting', ['Bring a chair.']);
    expect(await head(file)).toBe('not_ready');
  });

  it('answers a file the caller may not have exactly as one that does not exist', async () => {
    const members = await publish('members-file', ['For members'], { audience: 'members' });
    const officers = await publish('officers-item', ['Board only'], { visibility: 'officers' });
    const whole = await publish('whole', ['Words by a friend']);
    await mark(whole.itemId, MarkField.UNSPECIFIED, '', RedactionCategory.PRIVATE_VENUE);
    await drain(api.worker);
    const missing = await head('00000000-0000-4000-8000-000000000000');
    expect(missing).toMatchObject({ code: Code.NotFound, message: '[not_found] file not found', details: [] });
    for (const [name, id, options] of [
      ['a members file, to the public', members.file, PUBLIC],
      ["an officers' item, to a member", officers.file, MEMBER],
      ['an item hidden whole', whole.file, PUBLIC],
      ['not an id', 'not-an-id', PUBLIC],
      ['no id', '', PUBLIC],
    ] as const) {
      expect(await head(id, options), name).toEqual(missing);
    }
    // The control: the same members file has a head for a member.
    expect(await head(members.file, MEMBER)).toMatchObject({ audience: FileAudience.MEMBERS });
  }, 60_000);

  it('takes the hash from the ledger, and is put right by the bytes themselves', async () => {
    const { file } = await publish('ledger', ['See you there.']);
    await drain(api.worker);
    const { rows } = await api.pool.query<{ sha: string }>(`SELECT encode(output_sha256, 'hex') AS sha FROM publication_ledger WHERE subject_id = $1 AND audience = 'public' AND current_to IS NULL`, [file]);
    expect(rows).toEqual([{ sha: await hashOf(file) }]);
    // Whatever was believed of the copy, reading it says what it is.
    const id = (await api.pool.query<{ id: string }>(`SELECT id FROM pdf_copy WHERE file_id = $1`, [file])).rows.map((row) => row.id);
    for (const copy of id) keep(copy, Buffer.alloc(32, 7));
    expect(await hashOf(file)).toBe('07'.repeat(32));
    await read(file);
    expect(await hashOf(file)).toBe(rows[0]?.sha);
  }, 60_000);

  it.each([
    ['another hash for the copy', `output_sha256 = sha256('another copy')`, 'the hash recorded for a file is not that of its bytes', 1],
    ['nothing of the copy', `inputs = jsonb_set(inputs, '{input_hash}', '"none"')`, 'a copy the ledger does not name was hashed', 0],
  ])('serves the file when the ledger has %s, and says so in one line', async (_what, change, msg, wrongAtFirst) => {
    const { file } = await publish(`ledger-${wrongAtFirst}`, [`See you there, number ${wrongAtFirst}.`]);
    await drain(api.worker);
    // Nobody but the database's owner can: the ledger refuses a change.
    const owner = new pg.Client({ connectionString: urlFor('postgres', new URL(url as string).password, api.db) });
    await owner.connect();
    await owner.query('ALTER TABLE publication_ledger DISABLE TRIGGER USER');
    const { rowCount } = await owner.query(`UPDATE publication_ledger SET ${change} WHERE subject_id = $1`, [file]);
    await owner.query('ALTER TABLE publication_ledger ENABLE TRIGGER USER');
    await owner.end();
    expect(rowCount).toBeGreaterThan(0);
    // As after a start: nothing known but what the database says.
    forget();
    const from = api.logs.length;
    const first = await hashOf(file);
    const served = await read(file);
    const real = createHash('sha256').update(served.bytes).digest('hex');
    expect(first === real).toBe(wrongAtFirst === 0);
    expect(await hashOf(file)).toBe(real);
    await read(file);
    expect(api.logs.slice(from).filter((line) => line['msg'] === msg)).toEqual([expect.objectContaining({ fileId: file })]);
  }, 60_000);

  it("serves an officer the original when its row has another hash, and says so in one line", async () => {
    const { file } = await publish('original-row', ['See you there, as printed.']);
    const owner = new pg.Client({ connectionString: urlFor('postgres', new URL(url as string).password, api.db) });
    await owner.connect();
    await owner.query('ALTER TABLE stored_file DISABLE TRIGGER USER');
    await owner.query(`UPDATE stored_file SET sha256 = sha256('another file') WHERE id = $1`, [file]);
    await owner.query('ALTER TABLE stored_file ENABLE TRIGGER USER');
    await owner.end();
    const from = api.logs.length;
    const wrong = await hashOf(file, OFFICER);
    const served = await read(file, OFFICER);
    const real = createHash('sha256').update(served.bytes).digest('hex');
    expect(wrong).not.toBe(real);
    expect(await hashOf(file, OFFICER)).toBe(real);
    expect(api.logs.slice(from).filter((line) => line['msg'] === 'the hash recorded for a file is not that of its bytes')).toEqual([expect.objectContaining({ fileId: file })]);
  }, 60_000);

  it('follows a correction at once: not ready, then the new copy, never the old one again', async () => {
    const { itemId, file } = await publish('corrected', [`Rides: call ${PHONE} by Friday.`]);
    await drain(api.worker);
    const before = await hashOf(file);
    await mark(itemId);
    expect(await head(file)).toBe('not_ready');
    await drain(api.worker);
    const after = await hashOf(file);
    expect(after).not.toBe(before);
    expect(after).toBe(createHash('sha256').update((await read(file)).bytes).digest('hex'));
  }, 60_000);

  it('follows a withdrawal at once', async () => {
    const { itemId, file } = await publish('withdrawn', ['Come along.']);
    await drain(api.worker);
    await hashOf(file);
    await api.client(ContentService).withdraw({ itemId }, { headers: { authorization: 'Bearer webmaster-token' } });
    expect(await head(file)).toEqual(await head('00000000-0000-4000-8000-000000000000'));
  }, 60_000);

  it('follows a membership that ended at once: the public copy, and no members file', async () => {
    const open = await publish('open', [`Rides: call ${PHONE}.`]);
    const members = await publish('members-only', ['For members'], { audience: 'members' });
    await mark(open.itemId);
    await drain(api.worker);
    const asMember = await hashOf(open.file, MEMBER);
    await hashOf(members.file, MEMBER);
    const { rows } = await api.pool.query<{ status: string }>(`SELECT status FROM member_account WHERE sub = 'sub-member'`);
    expect(rows).toEqual([{ status: 'member' }]);
    await api.client(MembershipService).removeMember({ subject: 'sub-member' }, { headers: { authorization: 'Bearer approver-token' } });
    expect(await head(open.file, MEMBER)).toEqual(await head(open.file));
    expect(await hashOf(open.file, MEMBER)).not.toBe(asMember);
    expect(await head(members.file, MEMBER)).toMatchObject({ code: Code.NotFound });
  }, 60_000);
});
