// NEWS-RENDER R5b-2 fix round 1 (N-12, 0042): an edition reaches 'published' only through edition_publish, which sets
// published_at; the app role can neither set that status nor the column. A fixture that needs a published edition
// inserts it at 'proof' and marks it published here, as the database owner, as edition_publish would.
import pg from 'pg';
import { url } from './pg.js';

/** The status a fixture inserts as the app role: 'published' is reached afterwards, by markPublished. */
export const insertable = (status: string): string => (status === 'published' ? 'proof' : status);

/** Marks an edition published as the owner of `pool`'s database, with published_at, as edition_publish would. */
export async function markPublished(pool: Pick<pg.Pool, 'query'>, editionId: string): Promise<void> {
  const db = (await pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
  const target = new URL(url as string);
  target.pathname = `/${db}`;
  const client = new pg.Client({ connectionString: target.toString() });
  await client.connect();
  try {
    await client.query(`UPDATE edition SET status = 'published', published_at = now() WHERE id = $1`, [editionId]);
  } finally {
    await client.end();
  }
}
