// ============================================================================
// One transaction per write RPC. Every workflow step reads, checks and writes
// several rows and an audit event; they land together or not at all. The
// client always goes back to the pool, destroyed if even the ROLLBACK failed.
//
// If the connection is lost before COMMIT is sent, the database has undone the
// transaction: ConnectionLost. If COMMIT was sent and got no answer, nobody here
// knows: CommitUnanswered, never a result. errors.ts says what a caller hears.
//
// A COMMIT of a transaction that had failed is answered without an error, by the
// command tag ROLLBACK. So the tag is read: anything but COMMIT is RolledBack.
//
// A step may start several statements together, and end (one refused, say) while
// others wait their turn. Once it has ended, none of those is sent and no new
// one is taken, and the client goes on, to COMMIT, ROLLBACK or its next user,
// only when the one that was running is over.
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import type { Db } from './pool.js';
import { type CanConnect, CommitUnanswered, RolledBack, StepUnfinished, type TxClient, checkout } from './checkout.js';

export type { TxClient } from './checkout.js';

export async function inTransaction<T>(db: Db | CanConnect, fn: (client: TxClient) => Promise<T>): Promise<T> {
  if (db.connect === undefined) throw new ConnectError('transactions need a pool', Code.Internal);
  const client = await checkout(db as Required<CanConnect>);
  // One query at a time on the client: a step may start several together (Promise.all), and a
  // client handed a query while another runs queues it itself, which pg deprecates (pg@9 removes it).
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  let unsent = false;
  const serial: TxClient = {
    query: <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => {
      if (closed) return Promise.reject(new Error('the transaction is over'));
      const run = tail.then(() => {
        if (!closed) return client.query<R>(text, values);
        unsent = true;
        throw new Error('the transaction is over');
      });
      // After a refusal the queue waits a turn of the event loop, so that a step the refusal ends is over before the next is sent.
      tail = run.catch(() => new Promise((resolve) => setImmediate(resolve)));
      return run;
    },
    release: client.release.bind(client),
  };
  /** The step has ended: nothing more is sent for it, and what is running is over once this is. */
  const close = async (): Promise<void> => {
    closed = true;
    await tail;
  };
  // COMMIT was answered by a ROLLBACK: the transaction is over and the connection whole.
  let over = false;
  try {
    await client.query('BEGIN');
    const result = await fn(serial);
    await close();
    // A step may have caught the loss itself. COMMIT was not sent, so this is no CommitUnanswered.
    const lost = client.lost();
    if (lost !== undefined) throw lost;
    if (unsent) throw new StepUnfinished();
    let answer: string | undefined;
    try {
      answer = (await client.query('COMMIT')).command;
    } catch (error) {
      const gone = client.lost();
      throw gone === undefined ? error : new CommitUnanswered(gone);
    }
    if (answer !== 'COMMIT') {
      over = true;
      throw new RolledBack();
    }
    client.release();
    return result;
  } catch (error) {
    await close();
    try {
      if (!over) await client.query('ROLLBACK');
      client.release();
    } catch {
      client.release(true);
    }
    throw error;
  }
}

/** Reads in one snapshot: every query of `fn` sees the database as the first one did, and none writes. */
export function inSnapshot<T>(db: Db, fn: (client: TxClient) => Promise<T>): Promise<T> {
  return inTransaction(db, async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return fn(tx);
  });
}
