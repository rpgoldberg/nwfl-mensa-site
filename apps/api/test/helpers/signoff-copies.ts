// NEWS-RENDER R5b-2 fix round 2 (RS-1): a sign-off needs both sign-off copies of its pair made and kept. Suites that
// freeze through the shared helper run no renderer, so the helper marks the edition's queued sign-off copies done with a
// placeholder PDF, as the superuser, in the database startApi made: the state the worker's finish leaves.
import pg from 'pg';
import { url } from './pg.js';

const databases = new Set<string>();

/** startApi records each database it makes. */
export function registerDatabase(db: string): void {
  databases.add(db);
}

/** Marks the edition's queued sign-off copies done and kept (a placeholder PDF), in whichever registered database holds it. */
export async function makeSignoffCopies(editionId: string): Promise<void> {
  for (const db of databases) {
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    const client = new pg.Client({ connectionString: target.toString() });
    await client.connect();
    try {
      await client.query(
        `WITH j AS (
           UPDATE render_job SET status = 'done', pages = 1, size_bytes = 8, sha256 = sha256(convert_to('%PDF-1.7', 'UTF8')), finished_at = now(), claim = NULL, claimed_until = NULL
            WHERE edition_id = $1 AND kind = 'signoff' AND status = 'queued' RETURNING id)
         UPDATE render_payload p SET pdf = convert_to('%PDF-1.7', 'UTF8') FROM j WHERE p.job_id = j.id`,
        [editionId],
      );
    } finally {
      await client.end();
    }
  }
}
