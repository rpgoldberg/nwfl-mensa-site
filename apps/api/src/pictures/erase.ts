// Deleting a removed picture's file in the store, and noting it: at once after a take-down, and by the nightly clearing
// (clearing.ts) for whatever that could not reach. Only a picture the database has marked removed is ever noted, once.
import type { Db } from '../db/pool.js';
import { inTransaction } from '../db/tx.js';
import type { PictureStore } from './store.js';

/** Rejects with the store's refusal (StoreError), or the database's. */
export async function eraseInStore({ db, store }: { db: Db; store: Pick<PictureStore, 'delete'> }, id: string): Promise<void> {
  await store.delete(id);
  await inTransaction(db, (client) => client.query(`UPDATE picture SET store_erased_at = now() WHERE id = $1 AND removed_at IS NOT NULL AND store_erased_at IS NULL`, [id]));
}
