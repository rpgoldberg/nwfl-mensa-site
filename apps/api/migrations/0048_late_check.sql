-- 0048_late_check.sql: an answer of the membership check that came after an approver approved the sign-up without it.
--
--   signup_late_check   one row for such a sign-up, by its id: what the check answered and when, and which approver has
--                       seen it. Kept apart from signup_request on purpose: the check's answers there decide what an
--                       account may read and whether its officer tools open, and a late answer changes nothing by itself.
--                       The API writes it with the report (MembershipVerifierService ReportVerification), shows it to
--                       the approvers (ListSignupRequests late_checks) and marks it seen (MarkLateCheckSeen).
--
-- ERASED: with the sign-up's record and with the removal of the account (0036), by a trigger on signup_request, in the
-- same statement, as the check's other answers are. The app role cannot delete one.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: signup_late_check is LISTED: it holds the reported local group and an approver's sub. Enabled and
--     forced, with 0037's one policy, so a refused row's DETAIL is never built.
--   * Foreign-key actions: none. No foreign key: request_id and conflicting_request_id are ids the API has just read, a
--     decided sign-up is never deleted (0026), and no key check then reads the table with row security off.
--   * Triggers: one, signup_request_late_check_erased, AFTER UPDATE on signup_request; it deletes one row by its id,
--     raises nothing, and no foreign key writes signup_request, so it never runs inside a key action. No rule.
--   * Domain CHECKs: no domain. The table CHECKs are those 0033 puts on the same values.
--   * Defaults: reported_at now(), which cannot raise.
--   Conclusion: nothing here can raise an error that holds a value.
--
-- ADDITIVE: an API from before 0048 never reads or writes the table and runs unchanged.
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

CREATE TABLE signup_late_check (
  request_id             uuid        PRIMARY KEY,
  outcome                text        NOT NULL
    CONSTRAINT signup_late_check_outcome CHECK (outcome IN ('verified_local', 'verified_other_group', 'not_found', 'error', 'email_mismatch', 'duplicate_claim')),
  reported_on            date        NOT NULL,
  reported_at            timestamptz NOT NULL DEFAULT now(),
  first_name_matched     boolean,
  local_group            text
    CONSTRAINT signup_late_check_local_group_text CHECK (length(local_group) BETWEEN 1 AND 120 AND local_group !~ '[[:cntrl:]]'),
  conflicting_request_id uuid,
  seen_at                timestamptz,
  seen_by_sub            text        CONSTRAINT signup_late_check_seen_by CHECK (length(seen_by_sub) BETWEEN 1 AND 255),
  CONSTRAINT signup_late_check_seen_recorded CHECK ((seen_at IS NULL) = (seen_by_sub IS NULL)),
  CONSTRAINT signup_late_check_reported_with_check
    CHECK (outcome IN ('verified_local', 'verified_other_group', 'email_mismatch') OR (first_name_matched IS NULL AND local_group IS NULL)),
  CONSTRAINT signup_late_check_conflict CHECK (conflicting_request_id IS NULL OR (outcome = 'duplicate_claim' AND conflicting_request_id <> request_id))
);
-- No planner statistics of the group or the sub, so pg_stats never holds one (0036 STATS).
ALTER TABLE signup_late_check ALTER COLUMN local_group SET STATISTICS 0, ALTER COLUMN seen_by_sub SET STATISTICS 0;
COMMENT ON TABLE signup_late_check IS 'The membership check''s answer for a sign-up approved by hand before it came. Shown to the approvers; it changes nothing by itself.';

ALTER TABLE signup_late_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE signup_late_check FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signup_late_check AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- The app role keeps an answer and marks it seen; it never changes one, nor deletes it.
REVOKE ALL ON signup_late_check FROM nwfl;
GRANT SELECT, INSERT ON signup_late_check TO nwfl;
GRANT UPDATE (seen_at, seen_by_sub) ON signup_late_check TO nwfl;

CREATE FUNCTION signup_request_late_check_erased() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  DELETE FROM signup_late_check WHERE request_id = OLD.id;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER signup_request_late_check_erased AFTER UPDATE ON signup_request
  FOR EACH ROW WHEN ((OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL) OR (OLD.membership_number IS NOT NULL AND NEW.membership_number IS NULL))
  EXECUTE FUNCTION signup_request_late_check_erased();
REVOKE EXECUTE ON FUNCTION signup_request_late_check_erased() FROM PUBLIC;
