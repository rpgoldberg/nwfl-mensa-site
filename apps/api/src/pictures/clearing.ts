// ============================================================================
// The nightly clearing of the picture store. In the api's own process, as the
// store answers to its identity alone, and the worker, which opens files from
// outside, sees no picture. From three in the morning on, Central, whoever writes
// the night's row (picture_clearing) does its work, once:
//
//   1 mark      pictures that no version under way shows, a day after they came:
//               uploads that never ended, or whose saving got no answer
//               (picture_clear_unused). What a restore needs is kept.
//   2 erase     every removed picture's file, MAX_DELETES a night in all. The mark is
//               the database's own, so this asks nothing of the store's list and
//               never waits for it. Those a person took down come first; one the
//               store failed to delete goes behind all others.
//   3 compare   the store's list with the database. The list comes first: an
//               upload reserves its id before the store hears of it, so it is
//               known by the time the database is asked. A removed picture that is
//               still or again there is deleted again, and an id nobody knows on
//               the third night it is seen, two days after the first.
//
// Before anything is deleted by the comparison stand the brakes. A database put back
// from a backup does not know its newest pictures, and a store can answer with too
// little. So the comparison ends there when the list is no list, more than
// MAX_STRANGERS ids are unknown, more than a tenth of the pictures in use are
// missing, or it is shorter than half of the last one. A picture that is in use is
// never deleted, whatever the list says.
//
// The log has counts, never an id; each picture has its row in the audit trail. A
// night that fails is not repeated: the next one finds the same work.
// ============================================================================
import { setTimeout as pause } from 'node:timers/promises';
import { traceId } from '../audit/audit.js';
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { ZONE, addDays, localDateOf } from '../events/zone.js';
import type { StructuredLogger } from '../platform/logger.js';
import { eraseInStore } from './erase.js';
import { NO_STORE, type PictureStore, StoreError } from './store.js';

const FROM_HOUR = 3;
/** One file may be stuck in the store. So many deletes in a row without an answer mean that the store is away. */
const MAX_SILENT = 3;
export const MAX_DELETES = 200;
export const MAX_STRANGERS = 10;
/** A stranger is deleted on this night of being seen, and no sooner than two days after the first. */
const NIGHTS = 3;
/** 500 ids each: far more than twenty pictures a set will make. */
const MAX_PAGES = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ClearingDeps {
  db: Db;
  logger: StructuredLogger;
  store: PictureStore;
  /** Ends the night's work between two deletes. */
  signal?: AbortSignal | undefined;
}

export interface Night {
  /** Pictures newly marked as needed by nobody. */
  marked: number;
  /** Files deleted, strangers' too; and those the store would not delete. */
  erased: number;
  failed: number;
  /** Ids in the store's list. */
  listed: number;
  /** Pictures in use that it does not have. */
  missing: number;
  /** Ids nobody knows; and removed pictures that were in the store again. */
  strangers: number;
  back: number;
  /** Why the night ended early: from here on nothing was deleted. */
  stopped: 'store' | 'list' | 'strangers' | 'missing' | 'shorter' | 'stopping' | undefined;
}

const HOUR = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour: 'numeric', hourCycle: 'h23' });
/** The night `now` belongs to, by its date; none before three in the morning. */
export const nightOf = (now: Date): string | undefined => (Number(HOUR.format(now)) < FROM_HOUR ? undefined : localDateOf(now));

/** Every id in the store; undefined when what came cannot be a list of them. */
async function listed(store: PictureStore, signal: AbortSignal | undefined): Promise<Set<string> | undefined> {
  const ids = new Set<string>();
  const seen = new Set<string>();
  let after = '';
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { ids: more, next } = await store.list(after, undefined, signal);
    for (const id of more) {
      if (!UUID.test(id) || ids.has(id)) return undefined;
      ids.add(id);
    }
    if (next === '') return ids;
    if (seen.has(next)) return undefined;
    seen.add(next);
    after = next;
  }
  return undefined;
}

/** One night's work; undefined when another process has it, or it is done. */
export async function clearNight({ db, logger, store, signal }: ClearingDeps, night: string): Promise<Night | undefined> {
  const claimed = await inTransaction(db, (client) => client.query(`INSERT INTO picture_clearing (night) VALUES ($1) ON CONFLICT DO NOTHING`, [night]));
  if (claimed.rowCount === 0) return undefined;
  const done: Night = { marked: 0, erased: 0, failed: 0, listed: 0, missing: 0, strangers: 0, back: 0, stopped: undefined };
  /** What the next night compares its list with; none when this one's could not be right. */
  let left: number | null = null;
  const finish = async (): Promise<Night> => {
    await inTransaction(db, (client) => client.query(`UPDATE picture_clearing SET finished_at = now(), listed = $2 WHERE night = $1`, [night, left]));
    return done;
  };
  const away = (error: unknown): Promise<Night> => {
    done.stopped = 'store';
    logger.warn({ night, reason: StoreError.from(error).reason, marked: done.marked, erased: done.erased, failed: done.failed }, 'the picture store could not be cleared');
    return finish();
  };
  const brake = (why: NonNullable<Night['stopped']>, since?: string): Promise<Night> => {
    done.stopped = why;
    logger.error({ night, why, listed: done.listed, strangers: done.strangers, missing: done.missing, erased: done.erased, ...(since === undefined ? {} : { since }) }, 'the picture store was not compared: its list cannot be right');
    return finish();
  };

  const over = (): Promise<Night> => {
    const { stopped, ...counts } = done;
    logger.info({ night, ...counts, ...(stopped === undefined ? {} : { stopped }) }, 'the picture store was cleared');
    return finish();
  };
  let spent = 0;
  let silent = 0;
  /** `run` for each, while the night has deletes left; its end, when the store is away or the process stops. One that fails is counted, and passed. */
  const each = async (ids: readonly string[], run: (id: string) => Promise<void>): Promise<Night | undefined> => {
    for (const id of ids) {
      if (spent === MAX_DELETES) return undefined;
      if (signal?.aborted === true) {
        done.stopped = 'stopping';
        return over();
      }
      spent += 1;
      try {
        await run(id);
        silent = 0;
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        done.failed += 1;
        silent = error.reason === 'UNAVAILABLE' || error.reason === 'TIMED_OUT' ? silent + 1 : 0;
        if (silent === MAX_SILENT) return away(error);
      }
    }
    return undefined;
  };

  const { rows: sets } = await db.query<{ item_id: string }>(
    `SELECT DISTINCT p.item_id FROM picture p
      WHERE p.removed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM picture_entry e JOIN content_version v ON v.id = e.version_id WHERE e.picture_id = p.id AND v.status NOT IN ('superseded', 'discarded'))`,
  );
  for (const { item_id } of sets) {
    const { rows } = await inTransaction(db, (client) => client.query<{ n: number }>(`SELECT picture_clear_unused($1, $2) AS n`, [item_id, traceId()]));
    done.marked += rows[0]!.n;
  }

  const { rows: marked } = await db.query<{ id: string }>(
    `SELECT id FROM picture WHERE removed_at IS NOT NULL AND store_erased_at IS NULL
      ORDER BY erase_failed_at NULLS FIRST, removal <> 'taken_down', removed_at, id LIMIT $1`,
    [MAX_DELETES],
  );
  const ended = await each(
    marked.map(({ id }) => id),
    async (id) => {
      try {
        await eraseInStore({ db, store }, id);
      } catch (error) {
        if (error instanceof StoreError) await inTransaction(db, (client) => client.query(`UPDATE picture SET erase_failed_at = now() WHERE id = $1`, [id]));
        throw error;
      }
      done.erased += 1;
    },
  );
  if (ended !== undefined) return ended;

  const { rows: used } = await db.query<{ id: string }>(`SELECT id FROM picture WHERE stored_at IS NOT NULL AND removed_at IS NULL`);
  let there: Set<string> | undefined;
  try {
    there = await listed(store, signal);
  } catch (error) {
    return away(error);
  }
  if (there === undefined) return brake('list');
  done.listed = there.size;
  const { rows: known } = await db.query<{ id: string; removed: boolean; erased: boolean }>(
    `SELECT id, removed_at IS NOT NULL AS removed, store_erased_at IS NOT NULL AS erased FROM picture WHERE id = ANY ($1::uuid[]) ORDER BY random()`,
    [[...there, ...used.map(({ id }) => id)]],
  );
  // In no order, here and for the strangers: files that are stuck do not stand in front of the others every night.
  const facts = new Map(known.map((row) => [row.id, row]));
  const strangers = [...there].filter((id) => !facts.has(id));
  done.strangers = strangers.length;
  // One removed since it was looked up is missed by nobody.
  done.missing = used.filter(({ id }) => !there.has(id) && facts.get(id)?.removed === false).length;
  /** Writes down tonight's strangers, and forgets those that are gone. A night counts as a look only when `looked`: not while there are too many. */
  const note = (looked: boolean): Promise<{ due: string[]; since: string }> =>
    inTransaction(db, async (client) => {
      await client.query(`DELETE FROM picture_stray WHERE NOT id = ANY ($1::uuid[])`, [strangers]);
      await client.query(
        `INSERT INTO picture_stray AS s (id, first_night, last_night) SELECT id, $2::date, $2::date FROM unnest($1::uuid[]) AS id
           ON CONFLICT (id) DO UPDATE SET last_night = greatest(s.last_night, EXCLUDED.last_night), nights = s.nights + ($3 AND EXCLUDED.last_night > s.last_night)::int`,
        [strangers, night, looked],
      );
      const { rows } = await client.query<{ id: string; due: boolean; since: string }>(`SELECT id, nights >= $1 AND first_night <= $2::date AS due, min(first_night) OVER ()::text AS since FROM picture_stray ORDER BY random()`, [NIGHTS, addDays(night, -2)]);
      return { due: rows.filter((row) => row.due).map(({ id }) => id), since: rows[0]?.since ?? night };
    });
  if (strangers.length > MAX_STRANGERS) return brake('strangers', (await note(false)).since);
  if (done.missing * 10 > used.length) return brake('missing');
  left = there.size;
  const last = (await db.query<{ listed: number }>(`SELECT listed FROM picture_clearing WHERE listed IS NOT NULL AND night < $1 ORDER BY night DESC LIMIT 1`, [night])).rows[0]?.listed ?? 0;
  if (there.size * 2 < last) return brake('shorter');
  if (done.missing > 0) logger.warn({ night, missing: done.missing }, 'pictures in use are missing in the picture store');

  const { due } = await note(true);
  if (strangers.length > 0) logger.warn({ night, strangers: strangers.length, due: due.length }, 'the picture store has pictures nobody knows');

  const back = known.filter((row) => row.removed && row.erased && there.has(row.id)).map(({ id }) => id);
  const again = await each(back, async (id) => {
    await store.delete(id);
    done.back += 1;
    left = (left as number) - 1;
  });
  if (again !== undefined) return again;
  const gone = await each(due, async (id) => {
    await store.delete(id);
    await inTransaction(db, async (client) => {
      await client.query(`DELETE FROM picture_stray WHERE id = $1`, [id]);
      await client.query(`INSERT INTO audit_event (trace_id, actor_kind, actor_sub, action, subject_kind, subject_id, to_state) VALUES ($1, 'system', 'system:picture-clearing', 'picture_stranger_deleted', 'picture', $2, 'removed')`, [traceId(), id]);
    });
    done.erased += 1;
    left = (left as number) - 1;
  });
  if (gone !== undefined) return gone;
  return over();
}

export interface Clearing {
  stop(): Promise<void>;
}

/** Looks every `everyMs` whether it is night and its work is still to do, once `ready()` says so (the tenant verified). */
export function startPictureClearing({ everyMs = 10 * 60_000, now = () => new Date(), ready = () => true, ...deps }: Omit<ClearingDeps, 'signal'> & { everyMs?: number; now?: () => Date; ready?: () => boolean }): Clearing {
  const over = new AbortController();
  if (deps.store === NO_STORE) return { stop: () => Promise.resolve() };
  let last: string | undefined;
  const run = async (): Promise<void> => {
    while (!over.signal.aborted) {
      await pause(everyMs, undefined, { signal: over.signal, ref: false }).catch(() => undefined);
      const night = nightOf(now());
      if (over.signal.aborted || night === undefined || night === last || !ready()) continue;
      try {
        await clearNight({ ...deps, signal: over.signal }, night);
        last = night;
      } catch (error) {
        deps.logger.error({ night, error_name: error instanceof Error ? error.name : 'unknown', error_code: (error as { code?: string }).code }, 'clearing the picture store failed');
      }
    }
  };
  const running = run();
  return {
    stop: () => {
      over.abort();
      return running;
    },
  };
}
