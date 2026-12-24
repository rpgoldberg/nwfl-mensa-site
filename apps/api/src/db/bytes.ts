// ============================================================================
// A file's bytes out of Postgres in one copy. The driver receives a bytea as
// text, two characters a byte, and keeps the whole row while it decodes it, so
// a file read as one value takes several times its size for a moment. Read in
// pieces into a buffer made once, it takes its size and one piece's working.
// ============================================================================
import type { TxClient } from './tx.js';

/** The most of a file one query answers. */
export const PIECE_BYTES = 256 * 1024;

/**
 * The `size` bytes a bytea expression selects. `sql` answers one row's piece as `piece`, from the byte $1
 * (counted from 1) for $2 bytes; `values` are its $3 and on. Every piece must come from one snapshot (tx.ts
 * inSnapshot); a file that is not `size` bytes long there is an error, never a short file.
 */
export async function readBytes(tx: Pick<TxClient, 'query'>, size: number, sql: string, values: readonly unknown[]): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += PIECE_BYTES) {
    const piece = (await tx.query<{ piece: Buffer | null }>(sql, [at + 1, PIECE_BYTES, ...values])).rows[0]?.piece;
    if (piece?.length !== Math.min(PIECE_BYTES, size - at)) throw new Error('a stored file is not as long as it says');
    bytes.set(piece, at);
  }
  return bytes;
}

/** How many files are read from the database at once: the pool's other connections stay for every other call. */
export const READS_AT_ONCE = 2;
let reading = 0;
const waiting: (() => void)[] = [];

/** Runs a file's read when its turn comes. */
export async function inTurn<T>(read: () => Promise<T>): Promise<T> {
  if (reading < READS_AT_ONCE) reading += 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await read();
  } finally {
    // The turn goes to the next in line, or is given back.
    const next = waiting.shift();
    if (next === undefined) reading -= 1;
    else next();
  }
}
