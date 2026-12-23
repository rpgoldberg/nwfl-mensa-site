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
//
// A recorded hash is a word about the bytes, not the bytes: when a file is read
// and its hash is another (readHash), that one counts from then on, for a copy
// and also for an original or a final, whose own rows hold theirs (rightHash).
// Without that, a site that holds a file to its hash would refuse it for ever.
// ============================================================================
import { inTurn } from '../db/bytes.js';
import type { Db } from '../db/pool.js';
import type { StructuredLogger } from '../platform/logger.js';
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
export function copyHash(db: Pick<Db, 'query'>, copy: CopyRow, logger?: StructuredLogger): Promise<Buffer | undefined> {
  const hash = known.get(copy.id);
  if (hash !== undefined) return Promise.resolve(hash);
  let found = looking.get(copy.id);
  if (found === undefined) {
    found = look(db, copy, logger).finally(() => looking.delete(copy.id));
    looking.set(copy.id, found);
  }
  return found;
}

async function look(db: Pick<Db, 'query'>, copy: CopyRow, logger: StructuredLogger | undefined): Promise<Buffer | undefined> {
  const recorded = await db.query<{ sha256: Buffer }>(
    `SELECT output_sha256 AS sha256 FROM publication_ledger
      WHERE tenant_id = $1 AND subject_kind = 'stored_file' AND subject_id = $2 AND inputs->>'input_hash' = $3 AND output_sha256 IS NOT NULL
      ORDER BY seq DESC LIMIT 1`,
    [TENANT, copy.fileId, copy.inputHash.toString('hex')],
  );
  const named = recorded.rows[0]?.sha256;
  const sha256 = named ?? (await oneAtATime(() => hashInDatabase(db, copy.id)));
  if (sha256 === undefined) return undefined;
  if (named === undefined) logger?.info({ fileId: copy.fileId }, 'a copy the ledger does not name was hashed');
  // A reading meanwhile has the last word.
  const read = known.get(copy.id);
  if (read !== undefined) return read;
  keep(copy.id, sha256);
  return sha256;
}

const hashInDatabase = async (db: Pick<Db, 'query'>, id: string): Promise<Buffer | undefined> =>
  (await db.query<{ sha256: Buffer }>(`SELECT sha256(bytes) AS sha256 FROM pdf_copy WHERE id = $1 AND status = 'ready'`, [id])).rows[0]?.sha256;

function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(() => inTurn(work));
  last = mine.catch(() => undefined);
  return mine;
}

const recordOf = (fileId: string, recorded: Buffer) => `${fileId} ${recorded.toString('hex')}`;

/** The hash of an original or a final: what its bytes were found to be, or else what its row says. */
export const rightHash = (fileId: string, recorded: Buffer): Buffer => known.get(recordOf(fileId, recorded)) ?? recorded;

/**
 * A file was read, and this is the hash of its bytes: the last word. `of`: the copy's id, or the hash recorded for
 * an original or a final.
 */
export function readHash(fileId: string, of: string | Buffer, sha256: Buffer, logger?: StructuredLogger): void {
  const id = typeof of === 'string' ? of : recordOf(fileId, of);
  const before = known.get(id) ?? (typeof of === 'string' ? undefined : of);
  if (before?.equals(sha256)) return;
  keep(id, sha256);
  if (before !== undefined) logger?.warn({ fileId }, 'the hash recorded for a file is not that of its bytes');
}

/** Kept, the latest last. */
export function keep(id: string, sha256: Buffer): void {
  known.delete(id);
  known.set(id, sha256);
  if (known.size > KEPT) known.delete(known.keys().next().value as string);
}

/** For tests: as after a start. */
export function forget(): void {
  known.clear();
}
