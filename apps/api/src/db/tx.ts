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
// ============================================================================
import { Code, ConnectError } from '@connectrpc/connect';
import type pg from 'pg';
import type { Db } from './pool.js';
import { type CanConnect, CommitUnanswered, RolledBack, type TxClient, checkout } from './checkout.js';

export type { TxClient } from './checkout.js';

export async function inTransaction<T>(db: Db | CanConnect, fn: (client: TxClient) => Promise<T>): Promise<T> {
  if (db.connect === undefined) throw new ConnectError('transactions need a pool', Code.Internal);
  const client = await checkout(db as Required<CanConnect>);
  // One query at a time on the client: a step may start several together (Promise.all), and a
  // client handed a query while another runs queues it itself, which pg deprecates (pg@9 removes it).
  let tail: Promise<unknown> = Promise.resolve();
  const serial: TxClient = {
    query: <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => {
      const run = tail.then(() => client.query<R>(text, values));
      tail = run.catch(() => undefined);
      return run;
    },
    release: client.release.bind(client),
  };
  // COMMIT was answered by a ROLLBACK: the transaction is over and the connection whole.
  let over = false;
  try {
    await client.query('BEGIN');
    const result = await fn(serial);
    // A step may have caught the loss itself. COMMIT was not sent, so this is no CommitUnanswered.
    const lost = client.lost();
    if (lost !== undefined) throw lost;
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
    try {
      if (!over) await client.query('ROLLBACK');
      client.release();
    } catch {
      client.release(true);
    }
    throw error;
  }
}
