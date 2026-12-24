// ============================================================================
// The ONE place a connection is checked out of a pool (test/gates/checkout.test.ts
// finds any other).
//
// A pool listens for the errors of its idle connections only. One that is
// checked out and ends (a restart, a failover, a server timeout, a cut network)
// emits 'error' on the client itself, also between two statements, and an
// 'error' nobody listens for ends the process. So a checkout listens for as
// long as it lasts: what was running fails with ConnectionLost, every later
// statement fails at once with the same, and release() destroys the client, so
// it never goes back into the pool. The pool logs the code (pool.ts guardPool).
// ============================================================================
import type pg from 'pg';

export interface TxClient {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null; command?: string }>;
  release(destroy?: boolean): void;
}

export interface Checkout extends TxClient {
  /** The loss of this connection, once it is known. */
  lost(): ConnectionLost | undefined;
}

/** The connection a call was using is gone. `code` is safe to log; the cause's message may name the server, so it is not. */
export class ConnectionLost extends Error {
  override name = 'ConnectionLost';
  constructor(
    readonly code: string,
    cause?: unknown,
    message = 'the database connection was lost',
  ) {
    super(message, { cause });
  }
}

/** COMMIT was sent and no answer came: the change may have been made or not. Never read as either. */
export class CommitUnanswered extends ConnectionLost {
  override name = 'CommitUnanswered';
  constructor(lost: ConnectionLost) {
    super(lost.code, lost, 'the database gave no answer to COMMIT: the change may have been made or not');
  }
}

/**
 * The database answered COMMIT with ROLLBACK: a statement had been refused and the step went on as if it had not
 * (only a savepoint allows that). Nothing was saved. It is a fault of this code, so no caller is told more than that.
 */
export class RolledBack extends Error {
  override name = 'RolledBack';
  readonly code = 'ROLLED_BACK';
  constructor() {
    super('the transaction was rolled back at its COMMIT: a step went on after a refused statement');
  }
}

/**
 * A step ended with statements it had started and not waited for, and that were not sent: not all of its work was done.
 * Undone, and a fault of this code, as RolledBack is.
 */
export class StepUnfinished extends Error {
  override name = 'StepUnfinished';
  readonly code = 'STEP_UNFINISHED';
  constructor() {
    super('a step ended before the statements it had started');
  }
}

/** The severities with which the server ends a connection or refuses one, whatever the SQLSTATE beside them (a shutdown, no room, a full disk). */
const ENDS = new Set(['FATAL', 'PANIC']);
const LOST_SOCKET = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']);
/** The driver's own errors have no code, only these words (pg 8, client.js and pg-pool). */
const LOST_WORDS = new Map([
  ['Connection terminated unexpectedly', 'CONNECTION_ENDED'],
  ['Connection terminated', 'CONNECTION_ENDED'],
  ['Client has encountered a connection error and is not queryable', 'CONNECTION_ENDED'],
  ['Client was closed and is not queryable', 'CONNECTION_ENDED'],
  ['Connection terminated due to connection timeout', 'CONNECT_TIMEOUT'],
  ['timeout exceeded when trying to connect', 'CONNECT_TIMEOUT'],
  ['timeout expired', 'CONNECT_TIMEOUT'],
  // No reply within query_timeout: the connection may still be open, but what it will answer next is not known.
  ['Query read timeout', 'QUERY_TIMEOUT'],
]);

/** The code of a lost or refused connection; undefined for every other failure, a refused statement above all. */
export function lostCode(error: unknown): string | undefined {
  if (error instanceof ConnectionLost) return error.code;
  if (!(error instanceof Error)) return undefined;
  const { code, severity } = error as { code?: unknown; severity?: unknown };
  if (typeof code === 'string') return ENDS.has(severity as string) || LOST_SOCKET.has(code) ? code : undefined;
  return LOST_WORDS.get(error.message);
}

/** What a checkout needs of a pool: a pg.Pool, or a stand-in in a test. */
export interface CanConnect {
  connect?(): Promise<{ query(text: string, values?: unknown[]): Promise<unknown>; release(destroy?: boolean | Error): void }>;
}

/** Checks a client out, guarded until its release(). Fails as the pool does when no connection can be had. */
export async function checkout(db: Required<CanConnect>): Promise<Checkout> {
  const client = await db.connect();
  const events = client as unknown as Partial<Pick<pg.PoolClient, 'on' | 'removeListener'>>;
  let lost: ConnectionLost | undefined;
  const lose = (error: unknown): ConnectionLost => (lost ??= new ConnectionLost(lostCode(error) ?? 'CONNECTION_ENDED', error));
  // Every 'error' of a client means that its connection is over; a refused statement only rejects its query.
  events.on?.('error', lose);
  return {
    query: async <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => {
      if (lost !== undefined) throw lost;
      try {
        return (await client.query(text, values)) as { rows: R[]; rowCount: number | null; command?: string };
      } catch (error) {
        throw lostCode(error) === undefined ? error : lose(error);
      }
    },
    release: (destroy) => {
      // The pool listens again from inside release(), so there is no moment without a listener.
      client.release(lost ?? destroy);
      events.removeListener?.('error', lose);
    },
    lost: () => lost,
  };
}
