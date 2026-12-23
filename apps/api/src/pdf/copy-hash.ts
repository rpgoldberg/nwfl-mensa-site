// ============================================================================
// The sha256 of a prepared copy's bytes, without reading them out. The copy's
// row does not hold it, but the publication ledger (0016) does: it records
// what each audience is given, by hash, with the inputs the copy was made
// from, in the transaction that finishes the copy. A copy the ledger does not
// name is hashed inside the database, one copy at a time and in the same turn
// as the reads of files (db/bytes.ts), however many readers ask for it.
//
// A copy's bytes never change under its id (0015, pdf_copy_guard), so a hash
// once known is kept, by that id.
// ============================================================================
import { inTurn } from '../db/bytes.js';
import type { Db } from '../db/pool.js';
import { TENANT } from '../redaction/policy.js';

export interface CopyRow {
  id: string;
  fileId: string;
  inputHash: Buffer;
}

/** The most hashes kept: each is a few dozen bytes, and the archive holds a few hundred copies. */
const KEPT = 5_000;
const known = new Map<string, Buffer>();
const looking = new Map<string, Promise<Buffer | undefined>>();
let last: Promise<unknown> = Promise.resolve();

/** Its hash; undefined when the copy is no longer there. */
export function copyHash(db: Pick<Db, 'query'>, copy: CopyRow): Promise<Buffer | undefined> {
  const hash = known.get(copy.id);
  if (hash !== undefined) return Promise.resolve(hash);
  let found = looking.get(copy.id);
  if (found === undefined) {
    found = look(db, copy).finally(() => looking.delete(copy.id));
    looking.set(copy.id, found);
  }
  return found;
}

async function look(db: Pick<Db, 'query'>, copy: CopyRow): Promise<Buffer | undefined> {
  const recorded = await db.query<{ sha256: Buffer }>(
    `SELECT output_sha256 AS sha256 FROM publication_ledger
      WHERE tenant_id = $1 AND subject_kind = 'stored_file' AND subject_id = $2 AND inputs->>'input_hash' = $3 AND output_sha256 IS NOT NULL
      ORDER BY seq DESC LIMIT 1`,
    [TENANT, copy.fileId, copy.inputHash.toString('hex')],
  );
  const sha256 = recorded.rows[0]?.sha256 ?? (await oneAtATime(() => hashInDatabase(db, copy.id)));
  if (sha256 !== undefined) keep(copy.id, sha256);
  return sha256;
}

const hashInDatabase = async (db: Pick<Db, 'query'>, id: string): Promise<Buffer | undefined> =>
  (await db.query<{ sha256: Buffer }>(`SELECT sha256(bytes) AS sha256 FROM pdf_copy WHERE id = $1 AND status = 'ready'`, [id])).rows[0]?.sha256;

function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(() => inTurn(work));
  last = mine.catch(() => undefined);
  return mine;
}

/** What a copy's bytes were found to be when they were read: this is the last word. */
export function keep(id: string, sha256: Buffer): void {
  known.delete(id);
  known.set(id, sha256);
  if (known.size > KEPT) known.delete(known.keys().next().value as string);
}

/** For tests: as after a start. */
export function forget(): void {
  known.clear();
}
