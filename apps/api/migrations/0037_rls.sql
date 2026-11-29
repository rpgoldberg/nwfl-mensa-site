-- 0037_rls.sql: LGN4-RLS (2026-11-29). No member's value in any error's DETAIL in pg-nwfl's log.
--
-- Why: CNPG fixes log_destination = csvlog, and csvlog writes an error's DETAIL even under
-- log_error_verbosity = terse. A CHECK or NOT NULL violation's DETAIL is the whole row ("Failing row
-- contains (...)") and a unique violation's is its key ("Key (sub)=(...)"), so a member's sub, name, email,
-- a marked passage or an officer's typed note reached the log. Postgres builds neither DETAIL when row-level
-- security is on for the role that errs: any role but the owner, and the owner too under FORCE. The
-- SQLSTATE and the constraint's name stay, so src/db/errors.ts maps every error as before.
--
-- What: each table below that holds what a member (or an officer) types, or a member's or officer's sub,
-- gets ENABLE and FORCE ROW LEVEL SECURITY and ONE policy, PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH
-- CHECK (true). RLS grants nothing: a row is reached only with the GRANT and a policy that admits it, and
-- this policy admits every row, for every command, to every role (the owner, nwfl, nwfl_worker,
-- nwfl_verifier and any later one). So the GRANTs alone still decide who reads and writes what, as before;
-- FOR ALL covers the row locks (FOR UPDATE / NO KEY UPDATE / SHARE), ON CONFLICT DO UPDATE and RETURNING,
-- which a narrower policy set would turn into silently missing rows. FORCE is on every listed table: the
-- SECURITY DEFINER functions, the owner's fix-forward migrations and a hand repair as nwfl_migrator all
-- write as the owner. Tables of ids, hashes, enums and times only are left as they are (the list in
-- test/migrations/rls-0037.test.ts, NOT_LISTED, names each with its reason).
--
-- Also: member_account_delete_only_reopened's message named the account's sub (0026), which RLS does not
-- reach, since it is the MESSAGE, not the DETAIL. It now names no account; the SQLSTATE (55000) is the same.
--
-- What changes besides:
--   * pg_stats shows a role under RLS no row of these tables (its filter is relrowsecurity = false OR NOT
--     row_security_active). The app role and the owner no longer read the statistics 0036's erasures
--     analyse again; only a superuser does. 0036's header still says the app role reads them: it is
--     immutable, so the note is here.
--   * When it plans for a role under RLS, even with this always-true policy, the planner uses no column
--     statistics for a non-leakproof operator such as LIKE or a regex; @@ keeps them on 18.6. Results do not
--     change; the search read's plan is checked to be the same (rls-0037.test.ts, PLAN).
--
-- Ops (README, "Row-level security"):
--   * Hand writes run as nwfl or nwfl_migrator, never as postgres: a superuser bypasses RLS, so its errors
--     still log the row.
--   * A logical dump runs as postgres, or with pg_dump --enable-row-security --inserts: as the owner,
--     pg_dump (row_security = off) errors on every table here, and COPY ... FROM is refused for a role under
--     RLS. CNPG's backups and the restore drill are physical and unaffected.
--   * The rollback is apps/api/rollback/lgn4_rls_off.sql, OUTSIDE this directory, so the migrate Job never
--     applies it by itself. To roll back, copy it in as the next free number (fix forward).
--
-- Locks: ENABLE, FORCE and CREATE POLICY each take ACCESS EXCLUSIVE on their table, about 72 in one
-- transaction, against a live API. The first statement caps every wait at 5 s (the API's statements are
-- capped at 10 s): a migrate Job blocked longer fails whole (55P03, lock timeout; psql -1 rolls back every
-- statement and writes no ledger row) and the Job is retried. While it waits it holds the locks it already
-- took, so API requests on those tables queue behind it for up to 5 s per attempt: roll it at a quiet time.
SET LOCAL lock_timeout = '5s';

-- 1. The sub leaves member_account_delete_only_reopened's message. Same signature, owner and grants (the
--    REVOKE FROM PUBLIC of 0026 stays), same condition and SQLSTATE.
CREATE OR REPLACE FUNCTION member_account_delete_only_reopened() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF OLD.status <> 'removed' OR OLD.verified_on IS NOT NULL OR OLD.approved_by_sub IS NOT NULL OR OLD.affiliate_granted_by_sub IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM signup_request WHERE sub = OLD.sub AND reopened_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM signup_request WHERE sub = OLD.sub AND reopened_at IS NULL) THEN
    RAISE EXCEPTION 'member_account: only a rejection''s closed account is deleted, once its sign-up is reopened'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN OLD;
END
$fn$;

-- 2. Row-level security, forced, with the one policy that admits every row to every role and command.
ALTER TABLE approval_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON approval_rule AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE approval_rule_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_rule_change FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON approval_rule_change AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE audit_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_event FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON audit_event AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE content_link_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_link_check FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON content_link_check AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE content_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_version FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON content_version AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE content_version_editor ENABLE ROW LEVEL SECURITY;
ALTER TABLE content_version_editor FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON content_version_editor AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE event_occurrence ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_occurrence FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON event_occurrence AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE event_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_series FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON event_series AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE member_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_account FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON member_account AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE office_term ENABLE ROW LEVEL SECURITY;
ALTER TABLE office_term FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON office_term AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE pdf_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE pdf_link FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON pdf_link AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE pdf_link_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE pdf_link_status FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON pdf_link_status AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE pdf_original ENABLE ROW LEVEL SECURITY;
ALTER TABLE pdf_original FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON pdf_original AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE redaction_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE redaction_change FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON redaction_change AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE redaction_mark ENABLE ROW LEVEL SECURITY;
ALTER TABLE redaction_mark FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON redaction_mark AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE redaction_mark_removal ENABLE ROW LEVEL SECURITY;
ALTER TABLE redaction_mark_removal FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON redaction_mark_removal AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE redaction_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE redaction_policy FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON redaction_policy AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE search_item_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_item_members FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON search_item_members AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE search_item_public ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_item_public FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON search_item_public AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE search_page_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_page_members FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON search_page_members AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE search_page_public ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_page_public FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON search_page_public AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE signup_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE signup_request FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signup_request AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE stored_file ENABLE ROW LEVEL SECURITY;
ALTER TABLE stored_file FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON stored_file AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE venue ENABLE ROW LEVEL SECURITY;
ALTER TABLE venue FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON venue AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
