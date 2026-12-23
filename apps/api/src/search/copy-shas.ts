// ============================================================================
// ARCH-SCALE: the sha256 of the stored copies a search checks, each worked out
// once.
//
// A search gives a page as a hit only while the bytes of the copy its audience
// is served now have the sha256 the page was read from (service.ts, read rule
// b). Hashing them at every search meant reading some hundred stored PDFs, a
// megabyte each, for a common word. A stored copy does not change: pdf_copy's
// guard (0015) refuses it to every role, and a new copy is a new row with an id
// of its own. So the answer for a row is kept, under the row's id AND its xmin,
// the transaction that wrote the row as it stands. Any write to the row, even
// one made by the database's owner with the guard off, gives it another xmin,
// and the bytes are hashed again. What a search asks is as before: which copy
// is served, whether it is there and ready, all in the search's own snapshot;
// only the hash of bytes already hashed is not worked out twice.
//
// If the database is restored or replaced under a running API, its transaction
// numbers start elsewhere and can run again over ones already seen, so one id
// and xmin could come to stand for other bytes. No server can be put back or
// swapped without starting anew, so the time the server started is part of the
// key as well (WRITTEN), read in the same statement as the row: after a restart,
// a restore or a failover nothing remembered matches, and all is hashed again.
// One recovery keeps the start time: a server process that is killed makes the
// database recover without starting anew. What is remembered is still right
// then, as long as commits are synchronous (the default; nothing in the API sets
// it otherwise): with synchronous_commit off, a commit could be lost there and
// its number be used again.
//
// The first search after a start would still hash every copy it meets, on its
// reader's time. So a warmer (startCopyWarmer,
// main.ts) hashes the copies served now ahead of any search, a few at a time
// with a pause between, at the start and then each minute for what is new.
// It only fills what is remembered: a search answers the same without it.
//
// Kept in this process alone, as two fields a row; nothing of a query, a reader
// or a page's text. Past MOST rows the oldest are dropped, to be hashed again.
// ============================================================================
import type { Db } from '../db/pool.js';

type Query = Pick<Db, 'query'>;

/** The copy an audience is served of a file: the file and the copy's key (pdf/store.ts inputHash). */
export interface CopyKey {
  fileId: string;
  hash: Buffer;
}

/** Copies hashed in one statement: a search out of time stops between two, and what was hashed is kept. */
export const HASH_BATCH = 10;
/** Copies remembered: some three an issue, for many times the issues there are. */
export const MOST = 5000;

export interface CopyShas {
  /** The sha256 of each of these copies, by file id; a copy that is not there, or not ready, is not in the map. `check` is called before each batch hashed, and stops the work by throwing. */
  of(db: Query, copies: readonly CopyKey[], check?: () => void): Promise<Map<string, Buffer>>;
  /** Hashes the copies served now that are not remembered yet, and says how many. `pause` runs after each batch, and stops the work by answering false. */
  warm(db: Query, pause: () => Promise<boolean>): Promise<number>;
}

interface Written {
  id: string;
  /** WRITTEN. */
  written: string;
}

/** Which writing of the row this is, and on which run of which server, over `c` (pdf_copy). */
const WRITTEN = `extract(epoch FROM pg_postmaster_start_time())::text || '/' || c.xmin::text`;

const keyOf = (row: Written): string => `${row.id}:${row.written}`;

export function copyShas(most = MOST): CopyShas {
  const kept = new Map<string, Buffer>();
  /**
   * Hashes these rows' bytes and keeps each under the writing read in the same statement, so a hash is never kept for a
   * writing of the row it is not of; a row gone meanwhile is left out.
   */
  const hash = async (db: Query, rows: readonly Written[]): Promise<void> => {
    const { rows: hashed } = await db.query<Written & { sha: Buffer }>(`SELECT c.id, ${WRITTEN} AS written, sha256(c.bytes) AS sha FROM pdf_copy c WHERE c.id = ANY($1::uuid[]) AND c.status = 'ready'`, [rows.map((row) => row.id)]);
    for (const row of hashed) kept.set(keyOf(row), row.sha);
  };
  const drop = (): void => {
    for (const key of kept.keys()) {
      if (kept.size <= most) break;
      kept.delete(key);
    }
  };
  return {
    async of(db, copies, check = () => {}) {
      const out = new Map<string, Buffer>();
      if (copies.length === 0) return out;
      const { rows } = await db.query<Written & { file_id: string }>(
        `SELECT c.id, c.file_id, ${WRITTEN} AS written
           FROM unnest($1::uuid[], $2::bytea[]) AS w (file_id, input_hash) JOIN pdf_copy c ON c.file_id = w.file_id AND c.input_hash = w.input_hash
          WHERE c.status = 'ready'`,
        [copies.map((copy) => copy.fileId), copies.map((copy) => copy.hash)],
      );
      const unknown = rows.filter((row) => !kept.has(keyOf(row)));
      for (let at = 0; at < unknown.length; at += HASH_BATCH) {
        check();
        await hash(db, unknown.slice(at, at + HASH_BATCH));
      }
      for (const row of rows) {
        const sha = kept.get(keyOf(row));
        if (sha !== undefined) out.set(row.file_id, sha);
      }
      drop();
      return out;
    },
    async warm(db, pause) {
      const { rows } = await db.query<Written>(`SELECT c.id, ${WRITTEN} AS written FROM pdf_copy c WHERE c.status = 'ready' AND NOT c.stale ORDER BY c.created_at DESC, c.id LIMIT $1`, [most]);
      const unknown = rows.filter((row) => !kept.has(keyOf(row)));
      let done = 0;
      for (let at = 0; at < unknown.length; at += HASH_BATCH) {
        const batch = unknown.slice(at, at + HASH_BATCH);
        await hash(db, batch);
        done += batch.length;
        if (!(await pause())) break;
      }
      drop();
      return done;
    },
  };
}

export interface CopyWarmerOptions {
  db: Db;
  shas: Pick<CopyShas, 'warm'>;
  /** From the end of one run to the start of the next. */
  intervalMs?: number;
  /** After each batch, so searches and reads beside it are not held up. */
  pauseMs?: number;
  /** Whether it may read yet (the tenant is verified). */
  ready: () => boolean;
  /** Hears a failed run by the driver's error code only: its message can echo the DSN. */
  onError: (code: string) => void;
}

/** Keeps the copies served now hashed ahead of any search, from now until stopped. */
export function startCopyWarmer(options: CopyWarmerOptions): { stop(): Promise<void> } {
  const { intervalMs = 60_000, pauseMs = 200 } = options;
  let stopped = false;
  let wake: () => void = () => {};
  const rest = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const run = async (): Promise<void> => {
    while (!stopped) {
      const ready = options.ready();
      if (ready) {
        try {
          await options.shas.warm(options.db, async () => {
            await rest(pauseMs);
            return !stopped;
          });
        } catch (error) {
          options.onError((error as { code?: string }).code ?? 'unknown');
        }
      }
      // Not ready yet: the start is waited for closely, as the first search may follow it at once.
      if (!stopped) await rest(ready ? intervalMs : Math.min(intervalMs, 1000));
    }
  };
  const running = run();
  return {
    stop: () => {
      stopped = true;
      wake();
      return running;
    },
  };
}
