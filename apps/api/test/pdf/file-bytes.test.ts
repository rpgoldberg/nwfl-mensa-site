// The bytes a file read gives (an original, a copy, a final, a proof) come out of the database in pieces of at
// most PIECE_BYTES, whole and in order; a file over the served cap, or one its reader may not have, is never
// read at all. Every name and file here is made up.
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hostedFinal, MAX_SERVED_BYTES } from '../../src/content/files.js';
import { PIECE_BYTES } from '../../src/db/bytes.js';
import type { Db } from '../../src/db/pool.js';
import { ENGINE_VERSION, inputsFor, readPdf } from '../../src/pdf/store.js';
import { MAX_PROOF_BYTES, proofPdf } from '../../src/render/proof-jobs.js';
import { APP, APP_PW, dropDatabase, freshDatabase, live, migrate, testPool, url, urlFor } from '../helpers/pg.js';

const sha = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
/** A made-up file of `size` bytes, no two of its pieces alike. */
const made = (size: number, seed: number): Buffer => {
  const bytes = Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 12) + seed) % 256));
  bytes.write('%PDF-1.7\n');
  return bytes;
};

describe.skipIf(!live)('the bytes of a file read', () => {
  let database: string;
  let pool: pg.Pool;
  let owner: pg.Client;
  let edition: string;
  /** The longest value any query has answered since the test began. */
  let longest = 0;
  let db: Db;
  /** Runs once, when a read has been given its first piece. */
  let afterFirstPiece: (() => Promise<unknown>) | undefined;

  const note = <T extends { rows: Record<string, unknown>[] }>(result: T): T => {
    for (const row of result.rows ?? []) for (const value of Object.values(row)) if (value instanceof Uint8Array) longest = Math.max(longest, value.length);
    return result;
  };

  const file = async (bytes: Buffer, audience = 'public'): Promise<string> =>
    (
      await owner.query<{ id: string }>(
        `INSERT INTO stored_file (edition_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, 'f.pdf', 'application/pdf', $3, $4, $5) RETURNING id`,
        [edition, `k-${randomUUID()}`, bytes.length, sha(bytes), audience],
      )
    ).rows[0]!.id;
  const original = async (bytes: Buffer): Promise<string> => {
    const id = await file(bytes);
    await owner.query(`INSERT INTO pdf_original (file_id, bytes, stored_by_sub) VALUES ($1, $2, 'sub-officer')`, [id, bytes]);
    return id;
  };
  const job = async (kind: 'final' | 'proof', bytes: Buffer, fileId: string | null): Promise<string> => {
    const id = randomUUID();
    await owner.query(`INSERT INTO render_job (id, edition_id, kind, audience, input_sha256, status, pages, size_bytes, sha256, finished_at, file_id) VALUES ($1, $2, $3, 'public', $4, 'done', 1, $5, $6, now(), $7)`, [
      id, edition, kind, sha(Buffer.from('input')), bytes.length, sha(bytes), fileId,
    ]);
    await owner.query(`INSERT INTO render_payload (job_id, input, creation_seconds, pdf) VALUES ($1, '{}', 1, $2)`, [id, bytes]);
    return id;
  };

  beforeAll(async () => {
    database = await freshDatabase('nwfl_filebytes');
    const run = await migrate(database);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    pool = testPool({ connectionString: urlFor(APP, APP_PW, database), max: 4 });
    db = {
      query: async (text: string, values?: unknown[]) => note(await pool.query(text, values)),
      connect: async () => {
        const client = await pool.connect();
        return { query: async (text: string, values?: unknown[]) => {
            const result = note(await client.query(text, values));
            const then = 'piece' in ((result.rows?.[0] ?? {}) as object) ? afterFirstPiece : undefined;
            if (then !== undefined) {
              afterFirstPiece = undefined;
              await then();
            }
            return result;
          },
          release: (destroy?: boolean) => client.release(destroy) };
      },
    } as Db;
    const target = new URL(url as string);
    target.pathname = `/${database}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    // Rows are set down as they would stand, past the guards of the steps that make them.
    await owner.query(`SET session_replication_role = replica`);
    edition = (await owner.query<{ id: string }>(`INSERT INTO edition (slug, title, kind, period_start, period_end, status, frozen_at, published_at) VALUES ('2026-11', 'November 2026', 'regular', '2026-11-01', '2026-11-30', 'published', now(), now()) RETURNING id`)).rows[0]!.id;
  });

  afterAll(async () => {
    await owner?.end();
    await pool?.end();
    if (database !== undefined) await dropDatabase(database);
  });

  beforeEach(() => {
    longest = 0;
    afterFirstPiece = undefined;
  });

  it('gives an officer the original, in pieces', async () => {
    const bytes = made(PIECE_BYTES * 2 + 11, 1);
    const id = await original(bytes);
    const read = await readPdf(db, id, 'officers');
    expect(read).toMatchObject({ kind: 'pdf', original: true });
    expect(read.kind === 'pdf' && Buffer.compare(read.pdf, bytes)).toBe(0);
    expect(longest).toBe(PIECE_BYTES);
  });

  it('never reads an original over the cap it is asked with', async () => {
    const bytes = made(PIECE_BYTES + 3, 7);
    const id = await original(bytes);
    expect(await readPdf(db, id, 'officers', bytes.length)).toMatchObject({ kind: 'pdf', original: true });
    longest = 0;
    expect(await readPdf(db, id, 'officers', bytes.length - 1)).toEqual({ kind: 'not_found' });
    expect(longest).toBeLessThanOrEqual(32);
  });

  it('gives one version whole when the copy is replaced between two pieces, and the new one to the next read', async () => {
    const id = await original(made(100, 8));
    const inputs = await inputsFor(pool, id, 'public');
    if (inputs?.kind !== 'copy') throw new Error('expected a copy');
    // As long as each other, so only the bytes can tell them apart.
    const [before, after] = [made(PIECE_BYTES * 3, 9), made(PIECE_BYTES * 3, 10)];
    await owner.query(`INSERT INTO pdf_copy (file_id, input_hash, engine, status, bytes) VALUES ($1, $2, $3, 'ready', $4)`, [id, inputs.hash, ENGINE_VERSION, before]);
    let replaced = 0;
    afterFirstPiece = async () => {
      replaced = (await owner.query(`UPDATE pdf_copy SET bytes = $2 WHERE file_id = $1`, [id, after])).rowCount ?? 0;
    };
    const during = await readPdf(db, id, 'public');
    expect(replaced).toBe(1);
    expect(during.kind === 'pdf' && sha(during.pdf).equals(sha(before))).toBe(true);
    const next = await readPdf(db, id, 'public');
    expect(next.kind === 'pdf' && sha(next.pdf).equals(sha(after))).toBe(true);
  });

  it('gives the public its copy, in pieces, and never reads one over the cap it is asked with', async () => {
    const id = await original(made(100, 2));
    const inputs = await inputsFor(pool, id, 'public');
    if (inputs?.kind !== 'copy') throw new Error('expected a copy');
    const bytes = made(PIECE_BYTES + 5, 3);
    await owner.query(`INSERT INTO pdf_copy (file_id, input_hash, engine, status, bytes) VALUES ($1, $2, $3, 'ready', $4)`, [id, inputs.hash, ENGINE_VERSION, bytes]);
    const read = await readPdf(db, id, 'public', bytes.length);
    expect(read).toMatchObject({ kind: 'pdf', original: false });
    expect(read.kind === 'pdf' && Buffer.compare(read.pdf, bytes)).toBe(0);
    expect(longest).toBe(PIECE_BYTES);
    longest = 0;
    expect(await readPdf(db, id, 'public', bytes.length - 1)).toEqual({ kind: 'not_found' });
    // The hashes the answer is chosen by, and no byte of the file.
    expect(longest).toBeLessThanOrEqual(32);
  });

  it('gives a proof in pieces, and nothing for a job that has none', async () => {
    const bytes = made(PIECE_BYTES + 9, 4);
    const id = await job('proof', bytes, null);
    const read = await proofPdf(db, id, MAX_PROOF_BYTES);
    expect(read !== undefined && Buffer.compare(read, bytes)).toBe(0);
    expect(longest).toBe(PIECE_BYTES);
    await owner.query(`UPDATE render_payload SET pdf = NULL WHERE job_id = $1`, [id]);
    expect(await proofPdf(db, id, MAX_PROOF_BYTES)).toBeUndefined();
    expect(await proofPdf(db, randomUUID(), MAX_PROOF_BYTES)).toBeUndefined();
  });

  it('reads no byte of a final its reader may not have, or of one over the cap', async () => {
    const bytes = made(PIECE_BYTES + 9, 5);
    const id = await file(bytes);
    await job('final', bytes, id);
    // Not the edition's hosted copy.
    expect(await hostedFinal(db, id, 'public')).toEqual({ kind: 'withheld' });
    const large = made(MAX_SERVED_BYTES + 1, 6);
    const over = await file(large);
    await job('final', large, over);
    await owner.query(`UPDATE edition SET public_pdf_file_id = $2 WHERE id = $1`, [edition, over]);
    expect((await hostedFinal(db, over, 'public')).kind).not.toBe('pdf');
    expect(longest).toBeLessThanOrEqual(32);
  });
});
