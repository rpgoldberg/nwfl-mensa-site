// ============================================================================
// NEWS-RENDER R5b-1: the finals keeper. Every frozen edition with a snapshot
// has its finals kept current (render/finals.ts keepFinals): a takedown, a
// mark added or lifted, a policy cell changed, an erasure, an event changed
// past what its pin allows (A6 B2(2), A21, A25) makes a stored final out of
// date; the read withholds it at once (proof-jobs.ts), and the keeper queues
// it again for the worker, whose finish lets the old one's bytes go. Queued, never rendered inline:
// the change's own request is never held up by a render.
//
// One edition at a time, each in a transaction of its own under the edition's
// row lock, skipping an edition another run holds (the freeze, a BuildProof,
// another API replica's keeper), so no final is queued twice. The API process
// runs it every FINALS_KEEPER_MS (main.ts), once the tenant is verified.
// ============================================================================
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import { type KeptFinals, keepFinals } from '../render/finals.js';
import type { BuildDeps } from '../render/issue-input.js';
import { EDITION_SELECT, type EditionRow } from './editions.js';

export interface KeeperDeps extends Omit<BuildDeps, 'db'> {
  db: Db;
}

/** One pass over every frozen edition with a snapshot, oldest first; returns how many finals it queued. */
export async function keepAllFinals(deps: KeeperDeps, onKept?: (editionId: string, kept: KeptFinals) => void): Promise<number> {
  const { rows } = await deps.db.query<{ id: string }>(
    `SELECT e.id FROM edition e WHERE e.status IN ('proof', 'published') AND EXISTS (SELECT 1 FROM edition_snapshot s WHERE s.edition_id = e.id) ORDER BY e.frozen_at, e.id`,
  );
  let queued = 0;
  for (const { id } of rows) {
    const kept = await inTransaction(deps.db, async (client) => {
      const edition = (await client.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1 FOR UPDATE OF e SKIP LOCKED`, [id])).rows[0];
      return edition === undefined ? undefined : keepFinals({ ...deps, db: client }, edition);
    });
    if (kept === undefined) continue;
    queued += kept.queued.length;
    onKept?.(id, kept);
  }
  return queued;
}

export interface FinalsKeeper {
  stop(): Promise<void>;
}

/**
 * Runs keepAllFinals every `intervalMs` while `ready()` says so (the tenant verified); `onError` hears a failed pass
 * and the next still runs; `onKept` hears each edition whose finals it changed. stop() waits for the current pass.
 */
export function startFinalsKeeper(
  options: KeeperDeps & { intervalMs: number; ready?: () => boolean; onError?: (error: unknown) => void; onKept?: (editionId: string, kept: KeptFinals) => void },
): FinalsKeeper {
  let stopped = false;
  let current: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const changed = (editionId: string, kept: KeptFinals): void => {
    if (kept.queued.length + kept.tooLarge.length > 0) options.onKept?.(editionId, kept);
  };
  const schedule = (): void => {
    timer = setTimeout(tick, options.intervalMs);
    timer.unref();
  };
  function tick(): void {
    current = (options.ready?.() === false ? Promise.resolve(0) : keepAllFinals(options, changed)).then(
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
