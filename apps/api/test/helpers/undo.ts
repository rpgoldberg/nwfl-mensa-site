// COMPOSE C2: a database put back to just before a migration, for a test of what that migration does to issues frozen
// before it. The code under test needs every table it reads, so the issues are frozen at the head; then what the later
// migrations added is dropped, as the superuser, and their ledger rows with it: what is left is the schema, and the
// rows, of that earlier number. The caller migrates to the head again.
import type pg from 'pg';

/** What each migration added that its removal drops. Only additive ones can be listed. */
const UNDO: Readonly<Record<number, string>> = {
  44: `DROP TABLE issue_report_tick`,
  45: `ALTER TABLE edition_item DROP COLUMN choice_section, DROP COLUMN choice_rank, DROP COLUMN choice_size; DROP TABLE layout_preference`,
  // The functions 0046 replaced in place keep its bodies, and work again once 0046 is back: who may call them changes no row.
  46: `DROP FUNCTION redaction_system_change(text, text, text, text, text, text);
       DROP FUNCTION redaction_propose(text, text, text, text, text, text[], text);
       ALTER FUNCTION redaction_change_cell(text, text, text, text, text, text[], text) RENAME TO redaction_propose;
       ALTER FUNCTION redaction_propose(text, text, text, text, text, text[], text) SECURITY DEFINER;
       GRANT EXECUTE ON FUNCTION redaction_propose(text, text, text, text, text, text[], text) TO nwfl;
       DROP FUNCTION redaction_policy_require_officer(text, text[]);
       DROP FUNCTION redaction_mark_allowed(uuid, text[]);
       DROP INDEX audit_event_signoff_refused`,
  47: `DROP TRIGGER signup_request_names_confirmed ON signup_request; DROP TRIGGER signup_request_name_history ON signup_request; DROP FUNCTION signup_request_names_confirmed(), signup_request_name_history(); ALTER TABLE signup_request DROP COLUMN names_confirmed; DROP TABLE member_name_history`,
  48: `DROP TRIGGER signup_request_late_check_erased ON signup_request; DROP FUNCTION signup_request_late_check_erased(); DROP TABLE signup_late_check`,
  // The function 0050 replaced in place keeps its body.
  50: `DROP TRIGGER signup_request_one_number ON signup_request; DROP FUNCTION signup_request_one_number(); DROP INDEX signup_request_one_number`,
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
