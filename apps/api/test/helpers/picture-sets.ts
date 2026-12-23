// Picture sets for the tests, written as the app role writes them: a picture as the store would have answered it, and an
// entry with every question answered. Every text is made up.
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { MIGRATOR, MIGRATOR_PW, urlFor, withClient } from './pg.js';

export const FACTS: Readonly<Record<string, unknown>> = {
  caption: 'Lunch in Pensacola, October 2026',
  alt_text: 'Six people talking around a long table by a window',
  taken_month: '2026-10-01',
  people: 'nobody',
  names_in_text: 'none',
  child: 'no',
  taken_at_home: 'no',
  private_details: 'none',
  rights: 'own',
  audience: 'public',
};

/** Opens or closes the sets as the release's step does: the owner alone may. */
export const openSets = (db: string, open = true): Promise<unknown> =>
  withClient(urlFor(MIGRATOR, MIGRATOR_PW, db), (owner) => owner.query(`SELECT picture_sets_open($1, 'system:made-up-release', NULL)`, [open]));

/** A picture the store has, in the set `item`. */
export async function storedPicture(pool: pg.Pool, item: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`INSERT INTO picture (id, item_id, upload_sha256, upload_bytes, created_by_sub) VALUES ($1, $2, $3, 1000, 'sub-pub')`, [id, item, randomBytes(32)]);
  for (const [type, edge] of [['webp', 512], ['webp', 1024], ['webp', 1600], ['jpeg', 1024], ['jpeg', 2048]] as const) {
    await pool.query(`INSERT INTO picture_rendition (picture_id, rendition, mime_type, width, height, size_bytes, sha256) VALUES ($1, $2, $3, $4, $5, 900, $6)`, [
      id,
      `${type}_${edge}`,
      `image/${type}`,
      edge,
      Math.round(edge * 0.75),
      randomBytes(32),
    ]);
  }
  await pool.query(`UPDATE picture SET stored_at = now(), pipeline_version = 'made-up-1' WHERE id = $1`, [id]);
  return id;
}

/** Puts a picture into the item's working draft, at `position`. */
export async function enterPicture(pool: pg.Pool, item: string, picture: string, position: number, facts: Record<string, unknown> = {}): Promise<void> {
  const all = { ...FACTS, ...facts };
  const names = Object.keys(all);
  await pool.query(
    `INSERT INTO picture_entry (version_id, picture_id, item_id, position, ${names.join(', ')})
     SELECT i.working_version_id, $2, i.id, $3, ${names.map((_, at) => `$${at + 4}`).join(', ')} FROM content_item i WHERE i.id = $1`,
    [item, picture, position, ...Object.values(all)],
  );
}
