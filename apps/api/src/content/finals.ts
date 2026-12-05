// ============================================================================
// NEWS-RENDER R5b-1: the finals keeper. Every frozen edition with a snapshot
// has its finals kept current (render/finals.ts): a takedown, a mark added or
// lifted, a policy cell changed, an event changed past what its pin allows
// (A6 B2(2), A21, A25) makes a stored final out of date; the read withholds it
// at once (proof-jobs.ts), and the keeper queues it again for the worker,
// whose finish lets the old one's bytes go. Queued, never rendered inline.
//
// Fix round 1:
//   N-7  a pass runs only when something that can change a rendering moved
//        since the last clean pass (a pass that skipped a held edition is not
//        clean, fix round 2 RB-2) (changeStamp: the 0016 ledger head's stamp,
//        which a takedown, a mark and a policy change take; the events, series
//        and venues, whose writes do not take it but set updated_at; the
//        finals' own endings; a final whose retry fell due). Each edition is
//        planned with no lock held, then its row is taken FOR UPDATE SKIP
//        LOCKED only to queue (another run holding it is skipped: no final is
//        queued twice);
//   S-2  one edition that cannot be kept is reported by id and the pass goes
//        on with the others;
//   B-3  a copy given up MAX_FINAL_TRIES times for one input stays so, named
//        on the issue page, until its input changes or the Editor or the
//        Admin asks again (RemakeFinals, content/proofs.ts).
// The API process runs it every FINALS_KEEPER_MS (main.ts), once the tenant
// is verified.
// ============================================================================
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { type KeptFinals, RETRY_AFTER_MS, planFinals, queueFinals } from '../render/finals.js';
import type { BuildDeps } from '../render/issue-input.js';
import { EDITION_SELECT, type EditionRow } from './editions.js';

export interface KeeperDeps extends Omit<BuildDeps, 'db'> {
  db: Db;
}

/** One pass over every frozen edition with a snapshot, oldest first; returns how many finals it queued. */
export async function keepAllFinals(
  deps: KeeperDeps,
  onKept?: (editionId: string, kept: KeptFinals) => void,
  onError?: (editionId: string, error: unknown) => void,
  onSkipped?: (editionId: string) => void,
): Promise<number> {
  const { rows } = await deps.db.query<EditionRow>(
    `${EDITION_SELECT} WHERE e.status IN ('proof', 'published') AND EXISTS (SELECT 1 FROM edition_snapshot s WHERE s.edition_id = e.id) ORDER BY e.frozen_at, e.id`,
  );
  let queued = 0;
  for (const edition of rows) {
    try {
      // Built with no lock held (N-7); only the queueing takes the edition's row.
      const plan = await planFinals(deps, edition);
      if (plan === undefined) continue;
      const kept = await inTransaction(deps.db, async (client) => {
        const held = (await client.query(`SELECT 1 FROM edition WHERE id = $1 FOR UPDATE SKIP LOCKED`, [edition.id])).rows.length > 0;
        return held ? queueFinals(client, plan, { now: (deps.now ?? (() => new Date()))() }) : undefined;
      });
      // Another run holds the row (fix round 2, RB-2): the caller hears it, so the pass is not taken as clean.
      if (kept === undefined) {
        onSkipped?.(edition.id);
        continue;
      }
      queued += kept.queued.length;
      onKept?.(edition.id, kept);
    } catch (error) {
      if (onError === undefined) throw error;
      onError(edition.id, error);
    }
  }
  return queued;
}

/**
 * What a pass would see that can change a rendering (N-7), as one string: the ledger head (its seq and stamp, which a
 * takedown, a mark and a policy change move); a digest of every event, series and venue row's id and updated_at, and
 * of every final's id, status and ending; the frozen editions; and how many refused finals are past their retry wait.
 * Fix round 2 (RN-4): digests, not count and latest time, so a write whose transaction began before an earlier commit
 * (its updated_at older than the latest seen) still changes the string once it commits.
 */
export async function changeStamp(db: Pick<Db, 'query'>): Promise<string> {
  const digest = (table: string, columns: string, where = ''): string =>
    `(SELECT count(*) || ':' || coalesce(sum(hashtextextended(${columns}, 0)), 0) FROM ${table} ${where})`;
  const { rows } = await db.query<{ stamp: string }>(
    `SELECT concat_ws('|',
       (SELECT seq || ':' || stamp::text FROM publication_ledger_head),
       ${digest('event_occurrence', `id::text || updated_at::text`)},
       ${digest('event_series', `id::text || updated_at::text`)},
       ${digest('venue', `id::text || updated_at::text`)},
       ${digest('render_job', `id::text || status || coalesce(finished_at::text, '')`, `WHERE kind = 'final'`)},
       ${digest('edition', `id::text || status`, `WHERE status IN ('proof', 'published')`)},
       (SELECT count(*) FROM render_job WHERE kind = 'final' AND status = 'refused' AND refusal IN ('unavailable', 'gave_up', 'aborted')
           AND finished_at < now() - make_interval(secs => $1))) AS stamp`,
    [RETRY_AFTER_MS / 1000],
  );
  return (rows[0] as { stamp: string }).stamp;
}

export interface FinalsKeeper {
  stop(): Promise<void>;
}

/**
 * Runs a pass every `intervalMs` while `ready()` says so (the tenant verified) and something moved since the last clean
 * pass (N-7). `onError` hears a failed pass, or an edition that could not be kept (with its id; the pass goes on, S-2),
 * and the next tick tries again; `onKept` hears each edition whose finals it changed; `onPass` each pass run.
 */
export function startFinalsKeeper(
  options: KeeperDeps & {
    intervalMs: number;
    ready?: () => boolean;
    onError?: (error: unknown, editionId?: string) => void;
    onKept?: (editionId: string, kept: KeptFinals) => void;
    onPass?: () => void;
  },
): FinalsKeeper {
  let stopped = false;
  let current: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  let last: string | undefined;
  const changed = (editionId: string, kept: KeptFinals): void => {
    if (kept.queued.length + kept.tooLarge.length + kept.spent.length > 0) options.onKept?.(editionId, kept);
  };
  const pass = async (): Promise<void> => {
    if (options.ready?.() === false) return;
    const stamp = await changeStamp(options.db);
    if (stamp === last) return;
    options.onPass?.();
    let clean = true;
    await keepAllFinals(
      options,
      changed,
      (editionId, error) => {
        clean = false;
        options.onError?.(error, editionId);
      },
      () => {
        clean = false;
      },
    );
    if (clean) last = stamp;
  };
  const schedule = (): void => {
    timer = setTimeout(tick, options.intervalMs);
    timer.unref();
  };
  function tick(): void {
    current = pass().then(
      () => undefined,
      (error: unknown) => options.onError?.(error),
    );
    void current.then(() => {
      if (!stopped) schedule();
    });
  }
  schedule();
  return {
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await current;
    },
  };
}
