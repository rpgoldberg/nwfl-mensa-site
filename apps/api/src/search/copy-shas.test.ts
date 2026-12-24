// ARCH-SCALE: what is remembered of a stored copy's hash, against a stand-in table: a row's bytes are hashed once while
// the row stands as written, again once anything has written it, and never for a copy that is not there. That the
// database gives a rewritten row another xmin is tested against a real Postgres in test/search/archive-scale.test.ts.
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/pool.js';
import { HASH_BATCH, MOST, copyShas, startCopyWarmer } from './copy-shas.js';

interface Row {
  id: string;
  file_id: string;
  written: string;
  bytes: string;
}
const sha = (bytes: string): Buffer => createHash('sha256').update(bytes).digest();
const key = (n: number) => ({ fileId: `file-${n}`, hash: Buffer.from(`key-${n}`) });

function table(rows: Row[]) {
  const hashed: string[][] = [];
  const texts: string[] = [];
  const self = { started: '1' };
  /** As the database answers: the server's start goes with the row's xmin only when the statement asks for it. */
  const stamp = (text: string, written: string): string => (text.includes('pg_postmaster_start_time()') ? `${self.started}/${written}` : written);
  const query = (text: string, values: unknown[]): Promise<{ rows: unknown[] }> => {
    texts.push(text);
    if (text.includes('unnest')) return Promise.resolve({ rows: rows.filter((row) => (values[0] as string[]).includes(row.file_id)).map(({ id, file_id, written }) => ({ id, file_id, written: stamp(text, written) })) });
    const ids = values[0] as string[];
    hashed.push(ids);
    return Promise.resolve({ rows: rows.filter((row) => ids.includes(row.id) && row.bytes !== 'gone').map((row) => ({ id: row.id, written: stamp(text, row.written), sha: sha(row.bytes) })) });
  };
  return Object.assign(self, { db: { query } as unknown as Pick<Db, 'query'>, hashed, texts });
}
const row = (n: number): Row => ({ id: `copy-${n}`, file_id: `file-${n}`, written: '100', bytes: `bytes ${n}` });

describe('the hashes of stored copies', () => {
  it('hashes each copy once, however often it is asked for', async () => {
    const t = table([row(1), row(2)]);
    const shas = copyShas();
    for (let n = 0; n < 3; n++) expect(await shas.of(t.db, [key(1), key(2)])).toEqual(new Map([['file-1', sha('bytes 1')], ['file-2', sha('bytes 2')]]));
    expect(t.hashed).toEqual([['copy-1', 'copy-2']]);
  });

  it('hashes a copy again once its row was written again, or another row stands in its place', async () => {
    const rows = [row(1)];
    const t = table(rows);
    const shas = copyShas();
    await shas.of(t.db, [key(1)]);
    rows[0] = { ...row(1), written: '101', bytes: 'other bytes' };
    expect((await shas.of(t.db, [key(1)])).get('file-1')).toEqual(sha('other bytes'));
    rows[0] = { ...row(1), id: 'copy-1b', bytes: 'a third' };
    expect((await shas.of(t.db, [key(1)])).get('file-1')).toEqual(sha('a third'));
    expect(t.hashed).toHaveLength(3);
  });

  // The transaction numbers of a database put back to an earlier time, or of another one in its place, run again from where
  // they were: the same id and xmin could then stand for other bytes.
  it('hashes everything again once another server answers, though the id and the xmin are the same', async () => {
    const rows = [row(1)];
    const t = table(rows);
    const shas = copyShas();
    await shas.of(t.db, [key(1)]);
    rows[0] = { ...row(1), bytes: 'the restored bytes' };
    t.started = '2';
    expect((await shas.of(t.db, [key(1)])).get('file-1')).toEqual(sha('the restored bytes'));
    // Told by the database in the very statement that reads the rows: never by an earlier one.
    expect(t.texts.filter((text) => text.includes('xmin')).every((text) => text.includes('pg_postmaster_start_time()'))).toBe(true);
  });

  it('gives nothing for a copy that is not there, remembered or not, and asks nothing for no copies', async () => {
    const rows = [row(1)];
    const t = table(rows);
    const shas = copyShas();
    await shas.of(t.db, [key(1)]);
    rows.length = 0;
    expect((await shas.of(t.db, [key(1), key(2)])).size).toBe(0);
    rows.push({ ...row(3), bytes: 'gone' });
    expect((await shas.of(t.db, [key(3)])).size).toBe(0);
    const none = { query: () => Promise.reject(new Error('asked')) } as unknown as Pick<Db, 'query'>;
    expect((await shas.of(none, [])).size).toBe(0);
  });

  it('hashes in batches, stops between two when told to, and keeps what it had hashed', async () => {
    const all = Array.from({ length: 25 }, (_unused, n) => n);
    const t = table(all.map(row));
    const shas = copyShas();
    let left = 2;
    await expect(
      shas.of(t.db, all.map(key), () => {
        if (left-- === 0) throw new Error('out of time');
      }),
    ).rejects.toThrow('out of time');
    expect(t.hashed.map((ids) => ids.length)).toEqual([HASH_BATCH, HASH_BATCH]);
    expect((await shas.of(t.db, all.map(key))).size).toBe(25);
    expect(t.hashed.map((ids) => ids.length)).toEqual([HASH_BATCH, HASH_BATCH, 5]);
  });

  it('remembers no more than it is allowed, dropping the oldest', async () => {
    const t = table([row(1), row(2), row(3)]);
    const shas = copyShas(2);
    for (const n of [1, 2, 3]) await shas.of(t.db, [key(n)]);
    await shas.of(t.db, [key(2), key(3)]);
    expect(t.hashed).toHaveLength(3);
    await shas.of(t.db, [key(1)]);
    expect(t.hashed).toHaveLength(4);
  });
});

describe('the copies hashed ahead of any search', () => {
  /** A stand-in table that also lists every copy, as the warmer asks. */
  function listed(rows: Row[]) {
    const t = table(rows);
    const lists: unknown[][] = [];
    const db = {
      query: (text: string, values: unknown[]) => {
        if (!text.includes('NOT c.stale')) return (t.db.query as (text: string, values: unknown[]) => Promise<unknown>)(text, values);
        lists.push(values);
        return Promise.resolve({ rows: rows.map(({ id, written }) => ({ id, written: text.includes('pg_postmaster_start_time()') ? `${t.started}/${written}` : written })) });
      },
    } as unknown as Pick<Db, 'query'>;
    return { db, hashed: t.hashed, lists };
  }

  it('hashes every copy served now, in batches with a pause after each, so the first search hashes none; and later only what is new', async () => {
    const rows = Array.from({ length: 25 }, (_unused, n) => row(n));
    const t = listed(rows);
    const shas = copyShas();
    let paused = 0;
    expect(await shas.warm(t.db, () => (paused++, Promise.resolve(true)))).toBe(25);
    expect(t.hashed.map((ids) => ids.length)).toEqual([HASH_BATCH, HASH_BATCH, 5]);
    expect(paused).toBe(3);
    expect((await shas.of(t.db, rows.map((_row, n) => key(n)))).size).toBe(25);
    rows.push(row(25));
    expect(await shas.warm(t.db, () => Promise.resolve(true))).toBe(1);
    expect(t.hashed).toHaveLength(4);
    // It never asks for more than it may remember.
    expect(t.lists[0]).toEqual([MOST]);
  });

  it('stops between two batches when told to', async () => {
    const t = listed(Array.from({ length: 25 }, (_unused, n) => row(n)));
    expect(await copyShas().warm(t.db, () => Promise.resolve(false))).toBe(HASH_BATCH);
    expect(t.hashed).toHaveLength(1);
  });

  it('starts at once, comes back after its interval, hears a failure by its code alone and goes on, and stops when asked', async () => {
    const codes: string[] = [];
    let runs = 0;
    const shas = { of: () => Promise.reject(new Error('not asked')), warm: () => (runs++, runs === 1 ? Promise.reject(Object.assign(new Error('a message with a secret'), { code: '57P01' })) : runs === 2 ? Promise.reject(new Error('no code')) : Promise.resolve(0)) };
    const warmer = startCopyWarmer({ db: {} as Db, shas, intervalMs: 1, pauseMs: 0, ready: () => true, onError: (code) => codes.push(code) });
    await vi.waitFor(() => expect(runs).toBeGreaterThanOrEqual(3));
    await warmer.stop();
    const after = runs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs).toBe(after);
    expect(codes).toEqual(['57P01', 'unknown']);
  });

  it('does nothing until it may, and a stop during a run ends it at the next batch', async () => {
    const t = listed(Array.from({ length: 25 }, (_unused, n) => row(n)));
    let may = false;
    const warmer = startCopyWarmer({ db: t.db, shas: copyShas(), intervalMs: 1, pauseMs: 30, ready: () => may, onError: () => {} });
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(t.hashed).toEqual([]);
    may = true;
    await vi.waitFor(() => expect(t.hashed.length).toBeGreaterThanOrEqual(1));
    await warmer.stop();
    expect(t.hashed.length).toBeLessThan(3);
  });
});
