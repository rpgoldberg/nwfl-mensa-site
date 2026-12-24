// ============================================================================
// The ONE place Postgres connections are configured. Production sets
// DATABASE_URL (or the discrete PG* variables) plus PGSSLMODE=verify-full and
// PGSSLROOTCERT, the mounted CNPG CA. TLS is a deployment setting, never a code
// change; but with NODE_ENV=production, as the image sets it, nothing less is
// taken: every program that opens the database (the server, the PDF worker,
// the issue loader, the links command, the seed) refuses to start.
// ============================================================================
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ConnectionOptions } from 'node:tls';
import pg from 'pg';
import { type CanConnect, type Checkout, checkout, lostCode } from './checkout.js';

export type Env = Record<string, string | undefined>;

const DEFAULT_POOL_MAX = 10;
// node-postgres waits for a connection forever by default; a pod whose
// database has gone away should fail its calls, not hang them.
const CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
// Every query, not only the probe's: the server ends a statement after
// statement_timeout, and the client gives up on a reply after query_timeout,
// which is what frees a client whose connection went dark without a reset
// (pool.query destroys a client its query failed on; inTransaction does too).
// The client's limit is the longer, so a slow but live query gets the
// server's own error first. keepAlive lets the kernel notice a dead peer.
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const DEFAULT_QUERY_TIMEOUT_MS = 12_000;
// HARDEN-1: one row (publication_ledger_head) serializes every ledger append and every change that
// can alter a rendering. A writer waiting on it gives up after lock_timeout rather than queueing
// behind a stuck holder, and a transaction left open and idle is ended by the server after
// idle_in_transaction_session_timeout, so no connection can hold the lock indefinitely. Both are
// startup parameters, so they are set on every connection the pool opens, the worker's too.
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TX_TIMEOUT_MS = 30_000;

const positive = (value: string | undefined, fallback: number): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * PGSSLMODE -> node-postgres `ssl`. verify-full reads the CA file CONTENTS:
 * the driver wants PEM bytes, and a path would give an unverifiable session.
 */
export function sslFromEnv(env: Env = process.env): ConnectionOptions | undefined {
  const mode = env['PGSSLMODE'];
  if (mode === undefined || mode === '' || mode === 'disable') return undefined;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full') {
    const caPath = env['PGSSLROOTCERT'];
    return { rejectUnauthorized: true, ...(caPath !== undefined ? { ca: readFileSync(caPath, 'utf8') } : {}) };
  }
  throw new Error(`unsupported PGSSLMODE '${mode}' (supported: disable | require | verify-full)`);
}

/** What a production program needs of its database connection. Fixed words: never a value of a setting. */
export const DATABASE_TLS_NEEDED =
  "in production the database connection is verified: set PGSSLMODE=verify-full and PGSSLROOTCERT to the CA's certificate file, and leave ssl settings out of DATABASE_URL";

/** The connection settings are not what production needs; the message is DATABASE_TLS_NEEDED. */
export class DatabaseSettingsError extends Error {
  override name = 'DatabaseSettingsError';
}

/** Whether the file holds a certificate: an empty or wrong one would be found out only at the first connection, or never. */
function isCertificateFile(file: string | undefined): boolean {
  if (file === undefined || file === '') return false;
  try {
    return new X509Certificate(readFileSync(file)).subject !== undefined;
  } catch {
    return false;
  }
}

/** Whether an address says anything about TLS: pg reads the address last, so that would replace the settings here. */
function setsTls(url: string): boolean {
  try {
    return [...new URL(url).searchParams.keys()].some((key) => /^(?:ssl|uselibpqcompat)/i.test(key));
  } catch {
    return true;
  }
}

function requireVerifiedTls(env: Env): void {
  const url = env['DATABASE_URL'];
  if (env['PGSSLMODE'] !== 'verify-full' || !isCertificateFile(env['PGSSLROOTCERT']) || (url !== undefined && setsTls(url))) {
    throw new DatabaseSettingsError(DATABASE_TLS_NEEDED);
  }
}

export function poolConfigFromEnv(env: Env = process.env): pg.PoolConfig {
  if (env['NODE_ENV'] === 'production') requireVerifiedTls(env);
  const url = env['DATABASE_URL'];
  const ssl = sslFromEnv(env);
  return {
    ...(url !== undefined
      ? { connectionString: url }
      : {
          host: env['PGHOST'] ?? '127.0.0.1',
          port: Number(env['PGPORT'] ?? '5432'),
          user: env['PGUSER'] ?? 'nwfl',
          password: env['PGPASSWORD'] ?? '',
          database: env['PGDATABASE'] ?? 'nwfl',
        }),
    // An sslmode inside the URL replaces this (pg reads the URL last); in production there is none (requireVerifiedTls).
    ...(ssl !== undefined ? { ssl } : {}),
    max: positive(env['PG_POOL_MAX'], DEFAULT_POOL_MAX),
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    statement_timeout: positive(env['PG_STATEMENT_TIMEOUT_MS'], DEFAULT_STATEMENT_TIMEOUT_MS),
    query_timeout: positive(env['PG_QUERY_TIMEOUT_MS'], DEFAULT_QUERY_TIMEOUT_MS),
    lock_timeout: positive(env['PG_LOCK_TIMEOUT_MS'], DEFAULT_LOCK_TIMEOUT_MS),
    idle_in_transaction_session_timeout: positive(env['PG_IDLE_TX_TIMEOUT_MS'], DEFAULT_IDLE_TX_TIMEOUT_MS),
    keepAlive: true,
  };
}

/** host:port/database for the startup log. The userinfo, which holds the password, is dropped. */
export function describeTarget(env: Env = process.env): string {
  const url = env['DATABASE_URL'];
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      return `${parsed.host}${parsed.pathname}`;
    } catch {
      return '<unparseable>';
    }
  }
  const host = env['PGHOST'];
  if (host === undefined) return 'unknown';
  return `${host}:${env['PGPORT'] ?? '5432'}/${env['PGDATABASE'] ?? 'nwfl'}`;
}

/** How a pool reports a dropped idle connection: a structured logger's warn. */
export type Warn = (fields: Record<string, unknown>, message: string) => void;

/**
 * An IDLE client the server ends (a restart, a failover, idle_in_transaction_session_timeout)
 * emits 'error' on its pool; with no listener that would crash the process. The pool drops the
 * client and opens a new one for the next query, so this only logs: the error's code, never its
 * message or client, which carry the connection's details and password.
 *
 * A client IN USE fails its call (checkout.ts; pool.query for a single statement) and is released
 * with the error that ended it: that is the one line logged for it, by its code again. Every client
 * also gets a listener of its own as it is opened, for the instant between the pool's listener and
 * a checkout's.
 */
export function guardPool(pool: pg.Pool, warn: Warn = () => {}): pg.Pool {
  pool.on('connect', (client) => void client.on('error', () => {}));
  pool.on('error', (error) => warn({ error_code: (error as { code?: string }).code ?? 'UNKNOWN' }, 'an idle database connection was dropped; the pool opens a new one'));
  pool.on('release', (error) => {
    const code = lostCode(error);
    if (code !== undefined) warn({ error_code: code }, 'a database connection was lost while in use; its call failed and the pool opens a new one');
  });
  return pool;
}

export function createPool(env: Env = process.env, warn?: Warn): pg.Pool {
  return guardPool(new pg.Pool(poolConfigFromEnv(env)), warn);
}

/** The slice of pg.Pool a probe needs, so readiness is testable without a database. */
export interface QueryableDb {
  query(text: string): Promise<unknown>;
  /** A pool's checkout. When present the probe uses its own client, and destroys it on a timeout. */
  connect?: CanConnect['connect'];
}

/** The slice of pg.Pool the RPC handlers need: parameterised queries that return rows. */
export interface Db extends QueryableDb {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface DatabaseProbe {
  reachable: boolean;
  latencyMs: number;
  /** The driver's error CODE only. Its MESSAGE routinely echoes the DSN or the user. */
  code?: string;
}

export async function probeDatabase(db: QueryableDb, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<DatabaseProbe> {
  const started = performance.now();
  const elapsed = (): number => performance.now() - started;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('probe timeout'), { code: 'TIMEOUT' })), timeoutMs);
  });
  // A pool: check out a client of our own, so a probe that times out can DESTROY it. Released
  // normally, a client stuck on a black-holed connection would go back to the pool and the
  // next probe would hang on it; kept checked out, hung clients fill the pool until readiness
  // never recovers. release(true) drops the connection and lets the pool open a new one.
  let client: Checkout | undefined;
  let abandoned = false;
  const attempt =
    db.connect === undefined
      ? db.query('SELECT 1')
      : checkout(db as Required<CanConnect>).then(async (checkedOut) => {
          if (abandoned) {
            checkedOut.release(true);
            return;
          }
          client = checkedOut;
          await checkedOut.query('SELECT 1');
        });
  attempt.catch(() => {});
  try {
    await Promise.race([attempt, timeout]);
    client?.release();
    return { reachable: true, latencyMs: elapsed() };
  } catch (error) {
    abandoned = true;
    client?.release(true);
    const code =
      typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'UNKNOWN';
    return { reachable: false, latencyMs: elapsed(), code };
  } finally {
    clearTimeout(timer);
  }
}
