// A prepared copy's hash: from the publication ledger when it is there, else made in the database, one copy at a
// time and once however many ask, and kept by the copy's id.
import { beforeEach, describe, expect, it } from 'vitest';
import { type CopyRow, copyHash, forget, keep, readHash } from './copy-hash.js';

const HASH = (n: number) => Buffer.alloc(32, n);
const copy = (n: number): CopyRow => ({ id: `copy-${n}`, fileId: `file-${n}`, inputHash: HASH(100 + n) });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A database whose ledger holds `ledger`, and which hashes a copy only when told to. */
function database(ledger: Record<string, Buffer> = {}) {
  const asked: string[] = [];
  const hashing: { id: string; done: (hash?: Buffer | Error) => void }[] = [];
  const query = (sql: string, values: unknown[] = []) => {
    if (sql.includes('publication_ledger')) {
      // Of two rows for the same inputs (a copy made again), the later one is the copy there is.
      expect(sql).toContain('ORDER BY seq DESC LIMIT 1');
      asked.push(`ledger ${String(values[1])}`);
      const hash = ledger[`${String(values[1])} ${String(values[2])}`];
      return Promise.resolve({ rows: hash === undefined ? [] : [{ sha256: hash }] });
    }
    asked.push(`hash ${String(values[0])}`);
    return new Promise((resolve, reject) => {
      hashing.push({ id: String(values[0]), done: (hash) => (hash instanceof Error ? reject(hash) : resolve({ rows: hash === undefined ? [] : [{ sha256: hash }] })) });
    });
  };
  return { asked, hashing, db: { query: query as never } };
}

describe('copyHash', () => {
  beforeEach(forget);

  it('takes the hash the ledger has for the inputs the copy was made from, hashes nothing, and asks once', async () => {
    const { asked, db } = database({ [`file-1 ${HASH(101).toString('hex')}`]: HASH(1) });
    expect(await copyHash(db, copy(1))).toEqual(HASH(1));
    expect(await copyHash(db, copy(1))).toEqual(HASH(1));
    expect(asked).toEqual(['ledger file-1']);
  });

  it('hashes a copy the ledger does not have once, however many ask', async () => {
    const { asked, hashing, db } = database();
    const all = Array.from({ length: 30 }, () => copyHash(db, copy(2)));
    await settle();
    expect(hashing).toHaveLength(1);
    hashing[0]?.done(HASH(2));
    expect(await Promise.all(all)).toEqual(Array(30).fill(HASH(2)));
    expect(asked).toEqual(['ledger file-2', 'hash copy-2']);
  });

  it('hashes different copies one after another, one that fails included', async () => {
    const { hashing, db } = database();
    const all = Array.from({ length: 30 }, (_, n) => copyHash(db, copy(n)).catch(() => 'failed'));
    for (let n = 0; n < 30; n++) {
      await settle();
      expect(hashing).toHaveLength(n + 1);
      hashing[n]?.done(n === 3 ? new Error('gone') : HASH(n));
      await settle();
    }
    expect(await Promise.all(all)).toEqual(Array.from({ length: 30 }, (_, n) => (n === 3 ? 'failed' : HASH(n))));
  });

  it('keeps nothing of a copy that is no longer there, or whose hashing failed', async () => {
    const { hashing, db } = database();
    const gone = copyHash(db, copy(4));
    await settle();
    hashing[0]?.done();
    expect(await gone).toBeUndefined();
    const failed = copyHash(db, copy(4));
    await settle();
    hashing[1]?.done(new Error('gone'));
    await expect(failed).rejects.toThrow('gone');
    const again = copyHash(db, copy(4));
    await settle();
    hashing[2]?.done(HASH(4));
    expect(await again).toEqual(HASH(4));
  });

  it('is put right by what the bytes were when they were read', async () => {
    const { db } = database({ [`file-5 ${HASH(105).toString('hex')}`]: HASH(9) });
    expect(await copyHash(db, copy(5))).toEqual(HASH(9));
    keep('copy-5', HASH(5));
    expect(await copyHash(db, copy(5))).toEqual(HASH(5));
  });

  it('leaves the last word to a reading that ends while the hash is looked for, in the ledger or in the database', async () => {
    const { hashing, db } = database({ [`file-6 ${HASH(106).toString('hex')}`]: HASH(9) });
    const recorded = copyHash(db, copy(6));
    readHash('file-6', 'copy-6', HASH(6));
    expect(await recorded).toEqual(HASH(6));
    expect(await copyHash(db, copy(6))).toEqual(HASH(6));
    const made = copyHash(db, copy(7));
    await settle();
    readHash('file-7', 'copy-7', HASH(7));
    hashing[0]?.done(HASH(9));
    expect(await made).toEqual(HASH(7));
    expect(await copyHash(db, copy(7))).toEqual(HASH(7));
  });

  it('keeps the latest, up to a number', async () => {
    const { asked, db } = database();
    for (let n = 0; n <= 5_000; n++) keep(`copy-${n}`, HASH(1));
    expect(await copyHash(db, copy(1))).toEqual(HASH(1));
    expect(asked).toEqual([]);
    void copyHash(db, copy(0));
    await settle();
    expect(asked[0]).toBe('ledger file-0');
  });
});
