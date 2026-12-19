// COMPOSE C2: a database put back to just before a migration, for a test of what that migration does to issues frozen
// before it. The code under test needs every table it reads, so the issues are frozen at the head; then what the later
// migrations added is dropped, as the superuser, and their ledger rows with it: what is left is the schema, and the
// rows, of that earlier number. The caller migrates to the head again.
import type pg from 'pg';

/** What each migration added that its removal drops. Only additive ones can be listed. */
const UNDO: Readonly<Record<number, string>> = {
  44: `DROP TABLE issue_report_tick`,
  45: `ALTER TABLE edition_item DROP COLUMN choice_section, DROP COLUMN choice_rank, DROP COLUMN choice_size; DROP TABLE layout_preference`,
};

/** Drops migration `from` and every later one listed. Refuses to run past one it does not know. */
export async function undoFrom(owner: pg.Client, from: number): Promise<void> {
  const { rows } = await owner.query<{ filename: string }>(`SELECT filename FROM schema_migrations WHERE left(filename, 4)::int >= $1 ORDER BY filename DESC`, [from]);
  for (const { filename } of rows) {
    const sql = UNDO[Number(filename.slice(0, 4))];
    if (sql === undefined) throw new Error(`add ${filename} to test/helpers/undo.ts`);
    await owner.query(sql);
    await owner.query(`DELETE FROM schema_migrations WHERE filename = $1`, [filename]);
  }
}
