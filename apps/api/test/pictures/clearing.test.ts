// The nightly clearing of the picture store (src/pictures/clearing.ts), against a real database and the made-up store.
//   MARK      what nobody needs is marked removed: an upload that never ended, one whose saving got no answer.
//   ERASE     every removed picture's file goes, also one a night before could not reach.
//   COMPARE   what the store has and the database does not know waits two nights; what is in use is never touched.
//   BRAKES    a list that cannot be right deletes nothing.
//   NIGHT     one process does a night's work, once, after three in the morning, Central.
import { createRouterTransport } from '@connectrpc/connect';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ClearingDeps, clearNight, nightOf, startPictureClearing } from '../../src/pictures/clearing.js';
import { NO_STORE, type PictureStore, StoreError, pictureStore } from '../../src/pictures/store.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { type Api, insertId, startApi } from '../helpers/api.js';
import { png } from '../helpers/made-up-pictures.js';
import { live, url, withClient } from '../helpers/pg.js';
import { enterPicture, storedPicture } from '../helpers/picture-sets.js';
import { FakePictureStore, putParts } from '../helpers/picture-store.js';
import { captureLogs } from '../helpers/servers.js';

/** A version as an approval and a publishing leave it. */
const APPROVED = `UPDATE content_version SET status = 'approved', content_hash = sha256('x'), ready_at = now(), approved_at = now(), approved_by_sub = 'sub-treasurer', approval_kind = 'normal', approval_rule = 'two_person', public_ast = '{}', published_at = now(), published_by_sub = 'sub-webmaster' WHERE id = $1`;

describe('nightOf', () => {
  it('is the day in Central time, from three in the morning on', () => {
    expect(nightOf(new Date('2026-12-24T08:59:59Z'))).toBeUndefined();
    expect(nightOf(new Date('2026-12-24T09:00:00Z'))).toBe('2026-12-24');
    expect(nightOf(new Date('2026-12-25T05:59:00Z'))).toBe('2026-12-24');
    expect(nightOf(new Date('2026-12-25T06:00:00Z'))).toBeUndefined();
    // In summer an hour earlier by the world's clock.
    expect(nightOf(new Date('2026-07-01T08:00:00Z'))).toBe('2026-07-01');
  });
});

describe.skipIf(!live)('the nightly clearing', () => {
  let api: Api;
  let office: string;
  let fake: FakePictureStore;
  let real: PictureStore;
  let instead: Partial<PictureStore>;
  let deleted: string[];
  let n = 0;
  let day = 0;
  let logs: ReturnType<typeof captureLogs>;
  const past = async (sql: string, values: unknown[] = []): Promise<void> => {
    const target = new URL(url as string);
    target.pathname = `/${api.db}`;
    await withClient(target.toString(), async (root) => {
      await root.query(`SET session_replication_role = replica`);
      await root.query(sql, values);
    });
  };
  const inStore = async (id: string): Promise<void> => {
    const { PictureStoreService } = await import('../../src/gen/media/pictures/v1/picture_store_pb.js');
    const { createClient } = await import('@connectrpc/connect');
    await createClient(PictureStoreService, createRouterTransport(fake.routes('nwfl'))).putPicture(putParts(id, png(60, 40, id)));
  };
  const has = (id: string): boolean => [...fake.objects.keys()].some((name) => name.includes(id));
  /** A set of `count` published pictures, each in the store too. */
  const published = async (count: number): Promise<{ item: string; version: string; ids: string[] }> => {
    n += 1;
    const item = await insertId(api.pool, `INSERT INTO content_item (kind, slug, office_id, state) VALUES ('picture_set', $1, $2, 'draft') RETURNING id`, [`clearing-${n}`, office]);
    const version = await insertId(api.pool, `INSERT INTO content_version (item_id, n, title, status, visibility, target_newsletter, target_email, created_by_sub, acting_office_id) VALUES ($1, 1, 'Made-up set', 'draft', 'public', false, false, 'sub-pub', $2) RETURNING id`, [item, office]);
    await api.pool.query(`UPDATE content_item SET working_version_id = $2 WHERE id = $1`, [item, version]);
    const ids: string[] = [];
    for (let at = 1; at <= count; at += 1) {
      const id = await storedPicture(api.pool, item);
      await enterPicture(api.pool, item, id, at);
      await inStore(id);
      ids.push(id);
    }
    await past(APPROVED, [version]);
    await past(`UPDATE content_item SET state = 'published', live_version_id = $2, working_version_id = NULL WHERE id = $1`, [item, version]);
    return { item, version, ids };
  };
  const removed = (ids: string[], sql = 'now()') => past(`UPDATE picture SET removed_at = ${sql}, removed_by_sub = 'sub-x', removal = 'taken_down' WHERE id = ANY ($1)`, [ids]);
  const deps = (): ClearingDeps => ({
    db: api.pool,
    logger: createStructuredLogger({ sink: logs.sink }),
    store: { ...real, list: (...args) => (instead.list ?? real.list)(...args), delete: (...args) => (deleted.push(args[0]), (instead.delete ?? real.delete)(...args)) },
  });
  const night = () => `2027-01-${String((day += 1)).padStart(2, '0')}`;
  const clear = (at = night(), over: Partial<ClearingDeps> = {}) => clearNight({ ...deps(), ...over }, at);
  const lines = () => logs.lines.map((line) => line);
  const erased = async (id: string) => (await api.pool.query<{ done: boolean }>(`SELECT store_erased_at IS NOT NULL AS done FROM picture WHERE id = $1`, [id])).rows[0]!.done;

  beforeAll(async () => {
    api = await startApi('nwfl_picclearing');
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  }, 120_000);
  beforeEach(async () => {
    // Every test starts with a site and a store that know nothing of each other's past.
    await past(`DELETE FROM picture_entry`);
    await past(`DELETE FROM picture_rendition`);
    await past(`DELETE FROM picture`);
    await past(`DELETE FROM picture_stray`);
    await past(`DELETE FROM picture_clearing`);
    fake = new FakePictureStore();
    real = pictureStore(createRouterTransport(fake.routes('nwfl')), { pauseMs: 1 });
    instead = {};
    deleted = [];
    day = 0;
    logs = captureLogs();
  });
  afterAll(async () => {
    await api?.close();
  });

  it('leaves what is in use, and says what it did in counts alone', async () => {
    const { ids } = await published(3);
    expect(await clear()).toEqual({ marked: 0, erased: 0, failed: 0, listed: 3, missing: 0, strangers: 0, back: 0, stopped: undefined });
    expect(deleted).toEqual([]);
    expect(ids.every(has)).toBe(true);
    expect(lines()).toEqual([expect.objectContaining({ msg: 'the picture store was cleared', night: '2027-01-01', listed: 3 })]);
    for (const id of ids) expect(JSON.stringify(lines())).not.toContain(id);
  });

  describe('MARK and ERASE', () => {
    it('erases an upload nobody finished, once it is a day old, whether or not the store has it', async () => {
      const { item, ids } = await published(1);
      const reserve = async (age: string) => {
        const id = randomUUID();
        await past(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub, created_at) VALUES ($1::uuid, $2, sha256('z'), 5, 'sub-pub', now() - $3::interval)`, [id, item, age]);
        return id;
      };
      const [unsaved, nothing, underWay] = [await reserve('25 hours'), await reserve('25 hours'), await reserve('1 minute')];
      await inStore(unsaved);
      await inStore(underWay);
      expect(await clear()).toMatchObject({ marked: 2, erased: 2, strangers: 0 });
      expect([has(unsaved), has(underWay), has(ids[0]!)]).toEqual([false, true, true]);
      expect(await erased(nothing)).toBe(true);
    });

    it('erases what was taken down and what a newer version replaced, in withdrawn sets too, and keeps what a restore needs', async () => {
      const [a, b] = [await published(2), await published(1)];
      await removed([a.ids[0]!]);
      await past(`UPDATE content_item SET state = 'withdrawn', withdrawn_at = now() WHERE id = $1`, [b.item]);
      const old = await published(1);
      await past(`UPDATE content_version SET status = 'superseded' WHERE id = $1`, [old.version]);
      await past(`UPDATE content_item SET live_version_id = NULL, state = 'draft' WHERE id = $1`, [old.item]);
      expect(await clear()).toMatchObject({ marked: 1, erased: 2 });
      expect([a.ids[0]!, a.ids[1]!, b.ids[0]!, old.ids[0]!].map(has)).toEqual([false, true, true, false]);
    });

    it('goes on the next night when the store was away: one line, and what was marked stays marked', async () => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      instead = { list: () => Promise.reject(new StoreError('UNAVAILABLE', false)), delete: () => Promise.reject(new StoreError('UNAVAILABLE', false)) };
      expect(await clear()).toMatchObject({ erased: 0, stopped: 'store' });
      expect(lines()).toEqual([expect.objectContaining({ msg: 'the picture store could not be cleared', reason: 'UNAVAILABLE' })]);
      expect(await erased(ids[0]!)).toBe(false);
      // What is marked goes though the list cannot be had.
      instead = { list: () => Promise.reject(new StoreError('UNAVAILABLE', false)) };
      expect(await clear()).toMatchObject({ erased: 1, stopped: 'store' });
      expect(has(ids[0]!)).toBe(false);
    });

    it('goes past one the store will not delete, and counts it', async () => {
      const { ids } = await published(12);
      await removed(ids.slice(0, 2));
      instead = { delete: (id, signal) => (id === ids[0] ? Promise.reject(new StoreError('WRONG_ANSWER', true)) : real.delete(id, signal)) };
      expect(await clear()).toMatchObject({ erased: 1, failed: 1, stopped: undefined });
    });

    it('deletes again what is back in the store after its erasure, as a store that only says so leaves it', async () => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      instead = { delete: () => Promise.resolve(6) };
      expect(await clear()).toMatchObject({ erased: 1, back: 1 });
      expect([await erased(ids[0]!), has(ids[0]!)]).toEqual([true, true]);
      instead = {};
      expect(await clear()).toMatchObject({ erased: 0, back: 1 });
      expect(has(ids[0]!)).toBe(false);
    });

    describe('whose turn it is', () => {
      /** `count` removed pictures, older than any other, which the store never had. */
      const older = async (item: string, count: number, removal: string): Promise<string[]> => {
        const ids = Array.from({ length: count }, () => randomUUID());
        await past(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub, removed_at, removed_by_sub, removal) SELECT id, $2, sha256('x'), 5, 'sub-x', now() - interval '9 days', 'sub-x', $3 FROM unnest($1::uuid[]) AS id`, [ids, item, removal]);
        return ids;
      };
      /** The store refuses these, or never answers for them. */
      const stuck = (ids: string[], reason: 'WRONG_ANSWER' | 'TIMED_OUT') => {
        instead = { delete: (id, signal) => (ids.includes(id) ? Promise.reject(new StoreError(reason, true)) : real.delete(id, signal)) };
      };

      it('is first that of one a person took down, though 200 others have waited longer', async () => {
        const { item, ids } = await published(12);
        for (const removal of ['unused', 'replaced']) await older(item, 100, removal);
        await removed([ids[0]!]);
        expect(await clear()).toMatchObject({ erased: 200 });
        expect(deleted[0]).toBe(ids[0]);
      });

      it('comes for the others before those the store refused the night before', async () => {
        const { item, ids } = await published(12);
        const refused = await older(item, 200, 'taken_down');
        await removed([ids[0]!]);
        stuck(refused, 'WRONG_ANSWER');
        expect(await clear()).toMatchObject({ erased: 0, failed: 200, stopped: undefined });
        deleted = [];
        expect(await clear()).toMatchObject({ erased: 1, failed: 199 });
        expect([deleted[0], has(ids[0]!)]).toEqual([ids[0], false]);
        // The one that had no second try comes before those that had.
        const rested = refused.find((id) => !deleted.includes(id));
        deleted = [];
        await clear();
        expect(deleted[0]).toBe(rested);
      });

      it('goes past two the store never answers for; after three in a row it is away, and the next night starts with the others', async () => {
        const { item, ids } = await published(12);
        const silent = await older(item, 2, 'taken_down');
        await removed(ids.slice(0, 1));
        stuck(silent, 'TIMED_OUT');
        expect(await clear()).toMatchObject({ erased: 1, failed: 2, stopped: undefined });
        silent.push(...(await older(item, 3, 'taken_down')));
        await removed(ids.slice(1, 3));
        expect(await clear()).toMatchObject({ erased: 0, failed: 3, stopped: 'store' });
        expect(lines().at(-1)).toMatchObject({ msg: 'the picture store could not be cleared', reason: 'TIMED_OUT', failed: 3 });
        expect(await clear()).toMatchObject({ erased: 2, failed: 3, stopped: 'store' });
        expect(ids.slice(0, 3).some(has)).toBe(false);
      });

      it('counts only silence in a row: an answer between, or a refusal, starts it over', async () => {
        const { item } = await published(12);
        const all = (await older(item, 8, 'taken_down')).sort();
        const answers = ['TIMED_OUT', 'UNAVAILABLE', undefined, 'TIMED_OUT', 'UNAVAILABLE', 'WRONG_ANSWER', 'TIMED_OUT', 'UNAVAILABLE'] as const;
        instead = { delete: (id) => { const reason = answers[all.indexOf(id)]; return reason === undefined ? Promise.resolve(0) : Promise.reject(new StoreError(reason, true)); } };
        expect(await clear()).toMatchObject({ erased: 1, failed: 7, stopped: undefined });
        expect(deleted).toEqual(all);
      });

      it('comes for every picture nobody knows, and every one that is back, whichever three the store never answers for', async () => {
        const { item, ids } = await published(12);
        const strangers = Array.from({ length: 5 }, () => randomUUID()).sort();
        for (const id of strangers) await inStore(id);
        for (let at = 0; at < 2; at += 1) await clear();
        stuck(strangers.slice(0, 3), 'TIMED_OUT');
        for (let at = 0; at < 14; at += 1) await clear();
        expect(strangers.map(has)).toEqual([true, true, true, false, false]);
        const back = (await older(item, 5, 'taken_down')).sort();
        await past(`UPDATE picture SET store_erased_at = now() WHERE id = ANY ($1)`, [back]);
        for (const id of back) await inStore(id);
        stuck(back.slice(0, 3), 'TIMED_OUT');
        for (let at = 0; at < 14; at += 1) await clear();
        expect(back.map(has)).toEqual([true, true, true, false, false]);
        expect(ids.every(has)).toBe(true);
      });
    });

    it('deletes at most 200 a night', async () => {
      const { item } = await published(1);
      await past(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub, removed_at, removed_by_sub, removal) SELECT gen_random_uuid(), $1, sha256('x'), 5, 'sub-x', now(), 'sub-x', 'unused' FROM generate_series(1, 230)`, [item]);
      // One more is back in the store after its erasure: it has to wait too.
      const again = randomUUID();
      await past(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub, removed_at, removed_by_sub, removal, store_erased_at) VALUES ($1, $2, sha256('x'), 5, 'sub-x', now(), 'sub-x', 'unused', now())`, [again, item]);
      await inStore(again);
      expect(await clear()).toMatchObject({ erased: 200, back: 0 });
      expect(await clear()).toMatchObject({ erased: 30, back: 1 });
    });
  });

  describe('COMPARE', () => {
    it('reports a stranger on two nights and deletes it on the third', async () => {
      const { ids } = await published(1);
      const stranger = randomUUID();
      await inStore(stranger);
      expect(await clear()).toMatchObject({ strangers: 1, erased: 0 });
      expect(await clear()).toMatchObject({ strangers: 1, erased: 0 });
      expect(has(stranger)).toBe(true);
      expect(lines().filter((line) => line['msg'] === 'the picture store has pictures nobody knows')).toHaveLength(2);
      expect(await clear()).toMatchObject({ strangers: 1, erased: 1 });
      expect([has(stranger), has(ids[0]!)]).toEqual([false, true]);
      expect((await api.pool.query(`SELECT 1 FROM picture_stray`)).rowCount).toBe(0);
      expect((await api.pool.query(`SELECT actor_kind, actor_sub, action, to_state FROM audit_event WHERE subject_id = $1`, [stranger])).rows).toEqual([{ actor_kind: 'system', actor_sub: 'system:picture-clearing', action: 'picture_stranger_deleted', to_state: 'removed' }]);
    });

    it('needs three looks: a night on which nobody looked is none', async () => {
      const { ids } = await published(1);
      const stranger = randomUUID();
      await inStore(stranger);
      for (const at of ['2027-01-05', '2027-01-08']) expect(await clear(at)).toMatchObject({ strangers: 1, erased: 0 });
      expect(await clear('2027-01-09')).toMatchObject({ erased: 1 });
      expect([has(stranger), has(ids[0]!)]).toEqual([false, true]);
    });

    it('starts over with a stranger that was gone for a night, and does not count a night twice', async () => {
      const { ids } = await published(1);
      const stranger = randomUUID();
      const seen = async () => (await api.pool.query<{ first: string; nights: number }>(`SELECT first_night::text AS first, nights FROM picture_stray`)).rows;
      const list = (there: boolean) => ({ list: () => Promise.resolve({ ids: there ? [...ids, stranger] : ids, next: '' }) });
      instead = list(true);
      await clear('2027-01-05');
      await clear('2027-01-06');
      expect(await seen()).toEqual([{ first: '2027-01-05', nights: 2 }]);
      instead = list(false);
      await clear('2027-01-07');
      expect(await seen()).toEqual([]);
      instead = list(true);
      expect(await clear('2027-01-08')).toMatchObject({ erased: 0 });
      // Three looks in three nights in a row, but not two days from the first: a clock that was put back.
      await past(`UPDATE picture_stray SET nights = 5, first_night = '2027-01-08'`);
      expect(await clear('2027-01-09')).toMatchObject({ erased: 0 });
      expect(await clear('2027-01-04')).toMatchObject({ erased: 0 });
      expect(await seen()).toEqual([{ first: '2027-01-08', nights: 6 }]);
      expect(deleted).toEqual([]);
    });

    it('never takes an upload that is under way for a stranger', async () => {
      const { item } = await published(1);
      const id = randomUUID();
      // The id is reserved before the store hears of it: here, between the store's list and the question to the database.
      instead = {
        list: async (...args) => {
          await api.pool.query(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, sha256('y'), 5, 'sub-pub')`, [id, item]);
          await inStore(id);
          return real.list(...args);
        },
      };
      expect(await clear()).toMatchObject({ strangers: 0, listed: 2 });
    });
  });

  describe('BRAKES', () => {
    /** The comparison is stopped; what is marked removed, `gone`, is erased all the same, and nothing else. */
    const stoppedBy = async (why: string, gone: string[] = []) => {
      deleted = [];
      expect(await clear()).toMatchObject({ erased: gone.length, back: 0, stopped: why });
      expect(deleted).toEqual(gone);
      for (const id of gone) expect(await erased(id)).toBe(true);
      expect(lines().at(-1)).toMatchObject({ level: 'error', msg: 'the picture store was not compared: its list cannot be right', why });
    };

    it('deletes no stranger when more than ten are unknown, as after a database is put back', async () => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      for (let at = 0; at < 11; at += 1) await inStore(randomUUID());
      await stoppedBy('strangers', [ids[0]!]);
      for (let at = 0; at < 3; at += 1) await stoppedBy('strangers');
      expect(fake.objects.size).toBe(22 * 6);
      // The line says how many, and since which night.
      expect(lines().at(-1)).toMatchObject({ strangers: 11, since: '2027-01-01' });
      // Once somebody has looked and one is gone, the ten that are left still wait two nights more.
      const one = (await api.pool.query<{ id: string }>(`SELECT id FROM picture_stray LIMIT 1`)).rows[0]!.id;
      await real.delete(one);
      expect(await clear()).toMatchObject({ strangers: 10, erased: 0, stopped: undefined });
      expect(await clear()).toMatchObject({ strangers: 10, erased: 10 });
    });

    it('compares nothing when more than a tenth of what is in use is missing, or the list is empty', async () => {
      const { ids } = await published(20);
      await removed([ids[0]!]);
      const without = (gone: number) => ({ list: () => Promise.resolve({ ids: ids.slice(gone), next: '' }) });
      instead = without(4);
      await stoppedBy('missing', [ids[0]!]);
      instead = { list: () => Promise.resolve({ ids: [], next: '' }) };
      await stoppedBy('missing');
      // One in 19 is no tenth: counted, and the night goes on.
      instead = without(2);
      expect(await clear()).toMatchObject({ missing: 1, erased: 0, stopped: undefined });
      expect(lines().some((line) => line['msg'] === 'pictures in use are missing in the picture store' && line['missing'] === 1)).toBe(true);
    });

    it("compares nothing when the list is shorter than half of last night's, and compares with the last night that had one", async () => {
      const { ids } = await published(3);
      await past(`INSERT INTO picture_clearing (night, finished_at, listed) VALUES ('2026-12-30', now(), 5), ('2026-12-31', now(), NULL)`);
      await removed([ids[0]!]);
      await stoppedBy('shorter', [ids[0]!]);
      // The next night has the shorter list to compare with.
      expect(await clear()).toMatchObject({ erased: 0, stopped: undefined });
    });

    it.each<[string, () => ReturnType<PictureStore['list']>]>([
      ['the same page for ever', () => Promise.resolve({ ids: [], next: 'again' })],
      ['ids that are none', () => Promise.resolve({ ids: ['../x'], next: '' })],
      ['one id twice', () => Promise.resolve({ ids: ['0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20', '0b9c1f5e-4c1a-4d55-9a3e-2f7d8e6a1b20'], next: '' })],
      ['no end of new pages', (() => { let at = 0; return () => Promise.resolve({ ids: [], next: `page ${(at += 1)}` }); })()],
    ])('compares nothing with a list of %s', async (_what, list) => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      instead = { list };
      await stoppedBy('list', [ids[0]!]);
    });
  });

  describe('NIGHT', () => {
    it('is worked once, by one of two that start together', async () => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      const both = await Promise.all([clear('2027-02-01'), clear('2027-02-01')]);
      expect(both.filter((one) => one === undefined)).toHaveLength(1);
      expect(deleted).toEqual([ids[0]]);
      expect(await clear('2027-02-01')).toBeUndefined();
      expect((await api.pool.query(`SELECT night::text, finished_at IS NOT NULL AS done, listed FROM picture_clearing`)).rows).toEqual([{ night: '2027-02-01', done: true, listed: 11 }]);
    });

    it('runs by itself once it is night, not before, not without the database verified, and stops', async () => {
      const { ids } = await published(12);
      await removed([ids[0]!]);
      let at = new Date('2027-03-01T08:00:00Z');
      let ready = false;
      const job = startPictureClearing({ ...deps(), everyMs: 5, now: () => at, ready: () => ready });
      const wait = () => new Promise((resolve) => setTimeout(resolve, 60));
      ready = true;
      await wait();
      at = new Date('2027-03-01T09:30:00Z');
      ready = false;
      await wait();
      expect(deleted).toEqual([]);
      ready = true;
      await vi.waitFor(() => expect(deleted).toEqual([ids[0]]));
      await vi.waitFor(async () => expect((await api.pool.query(`SELECT 1 FROM picture_clearing WHERE finished_at IS NOT NULL`)).rowCount).toBe(1));
      await job.stop();
      at = new Date('2027-03-02T09:30:00Z');
      await wait();
      expect((await api.pool.query(`SELECT 1 FROM picture_clearing`)).rowCount).toBe(1);
    });

    it('ends between two deletes when the process stops; the next night does the rest', async () => {
      const { ids } = await published(12);
      await removed(ids.slice(0, 3));
      const over = new AbortController();
      instead = { delete: (id) => (over.abort(), real.delete(id)) };
      expect(await clear(undefined, { signal: over.signal })).toMatchObject({ erased: 1, stopped: 'stopping' });
      instead = {};
      expect(await clear()).toMatchObject({ erased: 2, stopped: undefined });
    });

    it('says when it failed, and tries again; with no store it does nothing', async () => {
      const broken = { query: () => Promise.reject(new Error('made-up')), connect: () => Promise.reject(new Error('made-up')) } as unknown as ClearingDeps['db'];
      const job = startPictureClearing({ ...deps(), db: broken, everyMs: 5, now: () => new Date('2027-03-01T09:30:00Z') });
      await vi.waitFor(() => expect(lines().some((line) => line['msg'] === 'clearing the picture store failed' && line['error_name'] === 'Error')).toBe(true));
      await job.stop();
      const idle = startPictureClearing({ ...deps(), store: NO_STORE, everyMs: 5, now: () => new Date('2027-03-01T09:30:00Z') });
      await new Promise((resolve) => setTimeout(resolve, 40));
      await idle.stop();
      expect((await api.pool.query(`SELECT 1 FROM picture_clearing`)).rowCount).toBe(0);
    });
  });
});
