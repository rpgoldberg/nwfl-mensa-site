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
  // The picture sets: the triggers on the content tables go with their functions. The two lists are
  // as 0045 left them, for new rows. Sets stay as items and every used picture id is forgotten: for tests, never a way
  // back for a site.
  49: `DROP FUNCTION content_item_picture_set_kind(), content_item_picture_set_published(), content_version_picture_set(), picture_set_in_no_issue() CASCADE;
       DROP TABLE picture_place, picture_entry, picture_rendition, picture, picture_rule;
       DROP FUNCTION picture_sets_are_open(), picture_sets_hold(), picture_read_committed(), picture_text_letters(text), picture_set_step(uuid, text, boolean), picture_sets_open(boolean, text, text), picture_rule_refuses(text, text, text), picture_set_problems(uuid, text), picture_never_emptied(), picture_guard(), picture_rendition_guard(),
         picture_draft_only(uuid), picture_entry_guard(), picture_place_guard(), picture_rule_set(text, text, text, text[], text),
         picture_take_down(uuid, boolean, uuid, text, text[], text), picture_set_clear(uuid, text, text[], text), picture_set_carry(uuid, uuid, text, text[], text), picture_servable(uuid, text);
       ALTER TABLE content_item DROP CONSTRAINT content_item_kind_check,
         ADD CONSTRAINT content_item_kind_check CHECK (kind IN ('article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page')) NOT VALID;
       ALTER TABLE audit_event DROP CONSTRAINT audit_event_subject_kind_check,
         ADD CONSTRAINT audit_event_subject_kind_check CHECK (subject_kind IN ('content_item', 'content_version', 'stored_file', 'edition', 'event_series', 'event_occurrence', 'venue', 'office',
           'office_term', 'member_account', 'signup_request', 'redaction_policy', 'redaction_change', 'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list', 'treasurer_report',
           'membership_stats', 'layout_preference')) NOT VALID`,
  // The function 0050 replaced in place keeps its body.
  50: `DROP TRIGGER signup_request_one_number ON signup_request; DROP FUNCTION signup_request_one_number(); DROP INDEX signup_request_one_number`,
  // The CHECK and the four functions 0051 wrote again apply as well over themselves.
  51: `DROP TRIGGER member_account_hold_officer_tools ON member_account; DROP FUNCTION member_account_hold_officer_tools(); DROP TABLE officer_tools_hold; DROP FUNCTION officer_tools_hold_guard()`,
  52: `DROP TRIGGER signup_request_check_erased ON signup_request; DROP FUNCTION signup_request_check_erased(); DROP TABLE signup_check`,
  // The two functions 0053 replaced in place keep its bodies, and work again once 0053 is back. 0049's take-down is made
  // again as a name alone, for 0049's own removal to drop.
  53: `ALTER TABLE picture DROP COLUMN erase_failed_at; DROP TABLE picture_clearing, picture_stray; DROP FUNCTION picture_clear_unused(uuid, text), picture_take_down(uuid, text, text, text[], text);
       CREATE FUNCTION picture_take_down(uuid, boolean, uuid, text, text[], text) RETURNS boolean LANGUAGE sql AS 'SELECT false'`,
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
