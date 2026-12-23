// A checked-out connection that ends: what the checkout hears, says and gives back, without a database.
// The live half is test/db/lost-connection.test.ts.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it } from 'vitest';
import { CommitUnanswered, ConnectionLost, checkout, lostCode } from './checkout.js';
import { COMMIT_UNKNOWN, UNAVAILABLE, connectionError, dbError } from './errors.js';
import { inTransaction } from './tx.js';

const coded = (code: string): Error => Object.assign(new Error('to db.example.internal as nwfl'), { code });

class FakeClient extends EventEmitter {
  readonly sent: string[] = [];
  readonly released: unknown[] = [];
  constructor(private readonly answer: (text: string) => Promise<unknown> = (text) => Promise.resolve({ rows: [], rowCount: 0, command: text })) {
    super();
  }
  query(text: string): Promise<unknown> {
    this.sent.push(text);
    return this.answer(text);
  }
  release(destroy?: unknown): void {
    this.released.push(destroy);
  }
}
const poolOf = (client: FakeClient) => ({ connect: () => Promise.resolve(client) });

describe('lostCode', () => {
  it.each(['08006', '08P01', '57P01', '57P02', '57P03', '57P05', '25P03', '53300', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'])('takes %s for a lost or refused connection', (code) => {
    expect(lostCode(coded(code))).toBe(code);
  });

  it.each(['57014', '55P03', '40001', '23505', '42501', 'XX000', '57P0', 'x08006', 'ENOENT'])('leaves %s as the failure it is', (code) => {
    expect(lostCode(coded(code))).toBeUndefined();
  });

  it('knows the driver\'s errors that have words only, and each is still in the driver', () => {
    const require = createRequire(import.meta.url);
    const driver = ['pg/lib/client.js', 'pg-pool'].map((name) => readFileSync(require.resolve(name), 'utf8')).join('\n');
    for (const [words, code] of [
      ['Connection terminated unexpectedly', 'CONNECTION_ENDED'],
      ['Connection terminated', 'CONNECTION_ENDED'],
      ['Client has encountered a connection error and is not queryable', 'CONNECTION_ENDED'],
      ['Client was closed and is not queryable', 'CONNECTION_ENDED'],
      ['Connection terminated due to connection timeout', 'CONNECT_TIMEOUT'],
      ['timeout exceeded when trying to connect', 'CONNECT_TIMEOUT'],
      ['timeout expired', 'CONNECT_TIMEOUT'],
      ['Query read timeout', 'QUERY_TIMEOUT'],
    ] as const) {
      expect(driver, words).toContain(`Error('${words}'`);
      expect(lostCode(new Error(words)), words).toBe(code);
    }
    expect(lostCode(new Error('some other words'))).toBeUndefined();
    expect(lostCode('Connection terminated')).toBeUndefined();
  });
});

describe('checkout', () => {
  it('hears a connection end between two statements: the next one is not sent, and the client is destroyed', async () => {
    const client = new FakeClient();
    const held = await checkout(poolOf(client));
    await held.query('SELECT 1');
    client.emit('error', coded('57P01'));
    client.emit('error', new Error('Connection terminated unexpectedly'));
    await expect(held.query('SELECT 2')).rejects.toMatchObject({ name: 'ConnectionLost', code: '57P01' });
    expect(client.sent).toEqual(['SELECT 1']);
    held.release();
    expect(client.released).toEqual([held.lost()]);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('takes any error event for a loss, also one with no code it knows', async () => {
    const client = new FakeClient();
    const held = await checkout(poolOf(client));
    client.emit('error', new Error('a parse failure'));
    expect(held.lost()?.code).toBe('CONNECTION_ENDED');
    expect(held.lost()?.message).toBe('the database connection was lost');
  });

  it('passes a refused statement through, and the client goes back to the pool', async () => {
    const refused = coded('23505');
    const client = new FakeClient(() => Promise.reject(refused));
    const held = await checkout(poolOf(client));
    await expect(held.query('INSERT')).rejects.toBe(refused);
    held.release();
    expect(client.released).toEqual([undefined]);
  });

  it('fails as the pool does when no connection can be had', async () => {
    const refused = coded('ECONNREFUSED');
    await expect(checkout({ connect: () => Promise.reject(refused) })).rejects.toBe(refused);
  });
});

describe('inTransaction on a connection that ends', () => {
  const ends = (at: string) => new FakeClient((text) => (text === at ? Promise.reject(coded('57P01')) : Promise.resolve({ rows: [], rowCount: 0, command: text })));

  it('fails with the loss in the middle of a statement, sends nothing more, and destroys the client', async () => {
    const client = ends('UPDATE');
    await expect(inTransaction(poolOf(client), (tx) => tx.query('UPDATE'))).rejects.toMatchObject({ name: 'ConnectionLost', code: '57P01' });
    expect(client.sent).toEqual(['BEGIN', 'UPDATE']);
    expect(client.released).toEqual([expect.any(ConnectionLost)]);
  });

  it('gives no result when the step caught the loss itself, and does not send COMMIT', async () => {
    const client = ends('UPDATE');
    const outcome = inTransaction(poolOf(client), async (tx) => {
      await tx.query('UPDATE').catch(() => undefined);
      return 'done';
    });
    const error: unknown = await outcome.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectionLost);
    expect(error).not.toBeInstanceOf(CommitUnanswered);
    expect(client.sent).toEqual(['BEGIN', 'UPDATE']);
  });

  it('gives no result when COMMIT got no answer, and says so', async () => {
    const client = ends('COMMIT');
    await expect(inTransaction(poolOf(client), () => Promise.resolve('done'))).rejects.toMatchObject({ name: 'CommitUnanswered', code: '57P01' });
    expect(client.released).toEqual([expect.any(ConnectionLost)]);
  });

  it('keeps a COMMIT the database refused as the refusal it is', async () => {
    const client = new FakeClient((text) => (text === 'COMMIT' ? Promise.reject(coded('23503')) : Promise.resolve({ rows: [], rowCount: 0, command: text })));
    await expect(inTransaction(poolOf(client), () => Promise.resolve('done'))).rejects.toMatchObject({ code: '23503' });
    expect(client.sent).toEqual(['BEGIN', 'COMMIT', 'ROLLBACK']);
    expect(client.released).toEqual([undefined]);
  });
});

describe('inTransaction when COMMIT was answered, but not by COMMIT', () => {
  it.each(['ROLLBACK', undefined])('gives no result for the command tag %s, and the client, which is whole, goes back to the pool', async (command) => {
    const client = new FakeClient((text) => Promise.resolve({ rows: [], rowCount: 0, command: text === 'COMMIT' ? command : text }));
    const error: unknown = await inTransaction(poolOf(client), () => Promise.resolve('done')).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'RolledBack', code: 'ROLLED_BACK' });
    // No loss, and no refusal of the caller's: the access log masks it as INTERNAL.
    expect(connectionError(error)).toBeUndefined();
    expect(dbError(error)).toBe(error);
    expect(client.sent).toEqual(['BEGIN', 'COMMIT']);
    expect(client.released).toEqual([undefined]);
  });
});

describe('inTransaction inside a step of another', () => {
  it('rolls the outer one back when the inner one was answered with ROLLBACK', async () => {
    const outer = new FakeClient();
    const inner = new FakeClient((text) => Promise.resolve({ rows: [], rowCount: 0, command: text === 'COMMIT' ? 'ROLLBACK' : text }));
    await expect(inTransaction(poolOf(outer), () => inTransaction(poolOf(inner), () => Promise.resolve('done')))).rejects.toMatchObject({ name: 'RolledBack' });
    expect(outer.sent).toEqual(['BEGIN', 'ROLLBACK']);
    expect([outer.released, inner.released]).toEqual([[undefined], [undefined]]);
  });
});

describe('what a caller hears', () => {
  it('is UNAVAILABLE for a lost connection and UNKNOWN for an unanswered COMMIT, in fixed words', () => {
    const lost = new ConnectionLost('57P01', coded('57P01'));
    expect(connectionError(lost)).toMatchObject({ code: '57P01', status: { code: Code.Unavailable, rawMessage: UNAVAILABLE } });
    expect(connectionError(new CommitUnanswered(lost))).toMatchObject({ code: '57P01', status: { code: Code.Unknown, rawMessage: COMMIT_UNKNOWN } });
    expect(connectionError(coded('23505'))).toBeUndefined();
    // dbError hands it on, for the access log to say with its code.
    expect(dbError(lost)).toBe(lost);
    expect(connectionError(new ConnectError('mine', Code.NotFound))).toBeUndefined();
  });
});
