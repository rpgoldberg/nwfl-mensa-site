-- lgn4_rls_off.sql: the rollback of 0037_rls.sql (LGN4-RLS), kept OUTSIDE migrations/ so the migrate Job
-- never applies it by itself.
--
-- To roll back (fix forward; migrate.sh refuses an edited or back-dated file, exits 4 and 6):
--   1. Copy this file into apps/api/migrations as the next free number, e.g. 0038_lgn4_rls_off.sql
--      (its numbering must stay gapless: test/migrations/doctrine.test.ts).
--   2. Merge, build the migration image and roll it as any migration; the Job applies it once.
--   3. Read back: SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND
--      (relrowsecurity OR relforcerowsecurity) returns no row, and SELECT count(*) FROM pg_policy is 0.
-- Never delete 0037's ledger row by hand: the next Job would apply 0037 again.
--
-- What it restores: 0036's catalog exactly (flags, policies, grants, constraints, triggers), and with it
-- the DETAIL lines 0037 ended. One thing is kept on purpose: member_account_delete_only_reopened's message
-- stays without the account's sub (0037 section 1), since naming it was the leak, not the access.
-- Tested by test/migrations/rls-0037.test.ts (ROLLBACK): applied as 0038 after 0037, the catalog equals
-- 0036's but for that one function, every role's access is the same, and the leaks are back.
SET LOCAL lock_timeout = '5s';

DROP POLICY lgn4_grants_only ON approval_rule;
ALTER TABLE approval_rule NO FORCE ROW LEVEL SECURITY;
ALTER TABLE approval_rule DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON approval_rule_change;
ALTER TABLE approval_rule_change NO FORCE ROW LEVEL SECURITY;
ALTER TABLE approval_rule_change DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON audit_event;
ALTER TABLE audit_event NO FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_event DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON content_link_check;
ALTER TABLE content_link_check NO FORCE ROW LEVEL SECURITY;
ALTER TABLE content_link_check DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON content_version;
ALTER TABLE content_version NO FORCE ROW LEVEL SECURITY;
ALTER TABLE content_version DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON content_version_editor;
ALTER TABLE content_version_editor NO FORCE ROW LEVEL SECURITY;
ALTER TABLE content_version_editor DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON event_occurrence;
ALTER TABLE event_occurrence NO FORCE ROW LEVEL SECURITY;
ALTER TABLE event_occurrence DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON event_series;
ALTER TABLE event_series NO FORCE ROW LEVEL SECURITY;
ALTER TABLE event_series DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON member_account;
ALTER TABLE member_account NO FORCE ROW LEVEL SECURITY;
ALTER TABLE member_account DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON office_term;
ALTER TABLE office_term NO FORCE ROW LEVEL SECURITY;
ALTER TABLE office_term DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON pdf_link;
ALTER TABLE pdf_link NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pdf_link DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON pdf_link_status;
ALTER TABLE pdf_link_status NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pdf_link_status DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON pdf_original;
ALTER TABLE pdf_original NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pdf_original DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON redaction_change;
ALTER TABLE redaction_change NO FORCE ROW LEVEL SECURITY;
ALTER TABLE redaction_change DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON redaction_mark;
ALTER TABLE redaction_mark NO FORCE ROW LEVEL SECURITY;
ALTER TABLE redaction_mark DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON redaction_mark_removal;
ALTER TABLE redaction_mark_removal NO FORCE ROW LEVEL SECURITY;
ALTER TABLE redaction_mark_removal DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON redaction_policy;
ALTER TABLE redaction_policy NO FORCE ROW LEVEL SECURITY;
ALTER TABLE redaction_policy DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON search_item_members;
ALTER TABLE search_item_members NO FORCE ROW LEVEL SECURITY;
ALTER TABLE search_item_members DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON search_item_public;
ALTER TABLE search_item_public NO FORCE ROW LEVEL SECURITY;
ALTER TABLE search_item_public DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON search_page_members;
ALTER TABLE search_page_members NO FORCE ROW LEVEL SECURITY;
ALTER TABLE search_page_members DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON search_page_public;
ALTER TABLE search_page_public NO FORCE ROW LEVEL SECURITY;
ALTER TABLE search_page_public DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON signup_request;
ALTER TABLE signup_request NO FORCE ROW LEVEL SECURITY;
ALTER TABLE signup_request DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON stored_file;
ALTER TABLE stored_file NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stored_file DISABLE ROW LEVEL SECURITY;

DROP POLICY lgn4_grants_only ON venue;
ALTER TABLE venue NO FORCE ROW LEVEL SECURITY;
ALTER TABLE venue DISABLE ROW LEVEL SECURITY;
