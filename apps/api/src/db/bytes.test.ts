// A file read in pieces: whole, in order, and never a short one.
import { describe, expect, it } from 'vitest';
import { PIECE_BYTES, READS_AT_ONCE, inTurn, readBytes } from './bytes.js';

/** A row's bytes, as the database gives a piece of them. */
const holding = (bytes: Buffer | null) => {
  const asked: unknown[][] = [];
  const query = (_sql: string, values: unknown[] = []) => {
    asked.push(values);
    const [from, length] = values as [number, number];
    return Promise.resolve({ rows: [{ piece: bytes === null ? null : bytes.subarray(from - 1, from - 1 + length) }], rowCount: 1 });
  };
  return { asked, tx: { query: query as never } };
};

describe('readBytes', () => {
  it('reads every byte, a piece at a time', async () => {
    const bytes = Buffer.from(Uint8Array.from({ length: PIECE_BYTES * 2 + 7 }, (_, i) => i % 251));
    const { asked, tx } = holding(bytes);
    expect(Buffer.compare(await readBytes(tx, bytes.length, 'SELECT', ['id']), bytes)).toBe(0);
    expect(asked).toEqual([
      [1, PIECE_BYTES, 'id'],
      [PIECE_BYTES + 1, PIECE_BYTES, 'id'],
      [PIECE_BYTES * 2 + 1, PIECE_BYTES, 'id'],
    ]);
  });

  it('refuses a file that is shorter than it says, or gone', async () => {
    await expect(readBytes(holding(Buffer.alloc(5)).tx, 6, 'SELECT', [])).rejects.toThrow('not as long');
    await expect(readBytes(holding(null).tx, 6, 'SELECT', [])).rejects.toThrow('not as long');
    await expect(readBytes({ query: () => Promise.resolve({ rows: [], rowCount: 0 }) }, 6, 'SELECT', [])).rejects.toThrow('not as long');
  });
});

describe('inTurn', () => {
  it(`runs at most ${READS_AT_ONCE} reads at once, the rest in the order they came, one that fails included`, async () => {
    const began: number[] = [];
    const ends: ((failed?: boolean) => void)[] = [];
    const reads = Array.from({ length: 5 }, (_, i) =>
      inTurn(() => {
        began.push(i);
        return new Promise<number>((resolve, reject) => {
          ends[i] = (failed = false) => (failed ? reject(new Error('gone')) : resolve(i));
        });
      }).catch(() => 'failed'),
    );
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    await settle();
    expect(began).toEqual([0, 1]);
    ends[1]?.(true);
    await settle();
    expect(began).toEqual([0, 1, 2]);
    ends[0]?.();
    await settle();
    expect(began).toEqual([0, 1, 2, 3]);
    ends[2]?.();
    ends[3]?.();
    await settle();
    ends[4]?.();
    expect(await Promise.all(reads)).toEqual([0, 'failed', 2, 3, 4]);
    // Every turn came back.
    expect(await Promise.all([inTurn(() => Promise.resolve('a')), inTurn(() => Promise.resolve('b'))])).toEqual(['a', 'b']);
  });
});
