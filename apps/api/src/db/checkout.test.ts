// A checked-out connection that ends: what the checkout hears, says and gives back, without a database.
// The live half is test/db/lost-connection.test.ts.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Code, ConnectError } from '@connectrpc/connect';
import { describe, expect, it, vi } from 'vitest';
import { CommitUnanswered, ConnectionLost, type TxClient, checkout, lostCode } from './checkout.js';
import { COMMIT_UNKNOWN, UNAVAILABLE, connectionError, dbError } from './errors.js';
import { inTransaction } from './tx.js';

const coded = (code: string): Error => Object.assign(new Error('to db.example.internal as nwfl'), { code });
/** An answer of the server's that ends the connection says so by its severity. */
const ending = (code: string, severity = 'FATAL'): Error => Object.assign(coded(code), { severity });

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
  it.each([
    ['FATAL', '57P01'],
    ['FATAL', '57P03'],
    ['FATAL', '53300'],
    ['FATAL', '57P04'],
    ['PANIC', '53100'],
    ['PANIC', '58030'],
    ['FATAL', 'XX000'],
  ])('takes what the server calls %s for the end of the connection, here %s', (severity, code) => {
    expect(lostCode(ending(code, severity))).toBe(code);
  });

  it.each(['57014', '55P03', '40001', '23505', '42501', '53100', '58030', 'XX000'])('leaves a refused statement, %s, as the failure it is', (code) => {
    expect(lostCode(ending(code, 'ERROR'))).toBeUndefined();
  });

  it.each(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'])('takes the socket\'s %s for a lost or refused connection, and no other code without a severity', (code) => {
    expect(lostCode(coded(code))).toBe(code);
    for (const other of ['ENOENT', '57P01']) expect(lostCode(coded(other))).toBeUndefined();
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
    client.emit('error', ending('57P01'));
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
  const ends = (at: string) => new FakeClient((text) => (text === at ? Promise.reject(ending('57P01')) : Promise.resolve({ rows: [], rowCount: 0, command: text })));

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

describe('inTransaction once its step is over', () => {
  /** A client whose statements answer only when told to. */
  const slow = () => {
    const waiting = new Map<string, { answer: () => void; refuse: (error: Error) => void }>();
    const client = new FakeClient((text) =>
      ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(text)
        ? Promise.resolve({ rows: [], rowCount: 0, command: text })
        : new Promise((resolve, reject) => waiting.set(text, { answer: () => resolve({ rows: [], rowCount: 0, command: 'SELECT' }), refuse: reject })),
    );
    const sent = (text: string) =>
      vi.waitFor(() => {
        const found = waiting.get(text);
        if (found === undefined) throw new Error(`${text} was not sent`);
        return found;
      }, { interval: 1 });
    return { client, sent };
  };

  it('refused: sends nothing of what was started with it, takes nothing new, and rolls back', async () => {
    const { client, sent } = slow();
    let late: TxClient | undefined;
    const outcome = inTransaction(poolOf(client), (tx) => {
      late = tx;
      return Promise.all([tx.query('one'), tx.query('two'), tx.query('three')]);
    }).catch((error: unknown) => error);
    (await sent('one')).refuse(coded('55P03'));
    expect(await outcome).toMatchObject({ code: '55P03' });
    await expect((late as TxClient).query('four')).rejects.toThrow('the transaction is over');
    expect(client.sent).toEqual(['BEGIN', 'one', 'ROLLBACK']);
    expect(client.released).toEqual([undefined]);
  });

  it('failed of itself while a statement runs: waits for that one, and only then rolls back and gives the client back', async () => {
    const { client, sent } = slow();
    const outcome = inTransaction(poolOf(client), async (tx) => {
      void tx.query('running');
      void tx.query('queued').catch(() => undefined);
      await sent('running');
      throw new Error('the step failed');
    }).catch((error: unknown) => error);
    const running = await sent('running');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([client.sent, client.released]).toEqual([['BEGIN', 'running'], []]);
    running.answer();
    expect(await outcome).toMatchObject({ message: 'the step failed' });
    expect(client.sent).toEqual(['BEGIN', 'running', 'ROLLBACK']);
    expect(client.released).toEqual([undefined]);
  });

  it('returned while a statement it did not wait for runs: waits for that one before COMMIT', async () => {
    const { client, sent } = slow();
    const outcome = inTransaction(poolOf(client), async (tx) => {
      void tx.query('running');
      await sent('running');
      return 'done';
    });
    const running = await sent('running');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.sent).toEqual(['BEGIN', 'running']);
    running.answer();
    expect(await outcome).toBe('done');
    expect(client.sent).toEqual(['BEGIN', 'running', 'COMMIT']);
  });

  it('returned with a statement that was never sent: gives no result, as not all of it was done', async () => {
    const { client, sent } = slow();
    const outcome = inTransaction(poolOf(client), async (tx) => {
      void tx.query('running');
      void tx.query('queued').catch(() => undefined);
      await sent('running');
      return 'done';
    }).catch((error: unknown) => error);
    const running = await sent('running');
    // The step has returned by now.
    await new Promise((resolve) => setTimeout(resolve, 20));
    running.answer();
    expect(await outcome).toMatchObject({ name: 'StepUnfinished', code: 'STEP_UNFINISHED' });
    expect(client.sent).toEqual(['BEGIN', 'running', 'ROLLBACK']);
  });
});

describe('what a caller hears', () => {
  it('is UNAVAILABLE for a lost connection and UNKNOWN for an unanswered COMMIT, in fixed words', () => {
    const lost = new ConnectionLost('57P01', ending('57P01'));
    expect(connectionError(lost)).toMatchObject({ code: '57P01', status: { code: Code.Unavailable, rawMessage: UNAVAILABLE } });
    expect(connectionError(new CommitUnanswered(lost))).toMatchObject({ code: '57P01', status: { code: Code.Unknown, rawMessage: COMMIT_UNKNOWN } });
    expect(connectionError(coded('23505'))).toBeUndefined();
    // dbError hands it on, for the access log to say with its code.
    expect(dbError(lost)).toBe(lost);
    expect(connectionError(new ConnectError('mine', Code.NotFound))).toBeUndefined();
  });
});
