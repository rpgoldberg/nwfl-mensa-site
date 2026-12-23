-- 0047_name_history.sql: NAME-HISTORY. A member may change their name after the membership
-- check confirmed it. The names they had before are kept, for the Admin and the Membership Officer alone (the API is
-- the wall: MembershipService GetMember and ListSignupRecords).
--
--   member_name_history              one row for each change of a name on an approved sign-up, the member's profile (0028):
--                                    the account (its sub), the names as they were before, whether the membership check had
--                                    confirmed those very names, when they were changed, and by whom: the member (the
--                                    only way there is today), an officer or the check. A repair by hand names itself with
--                                    set_config('nwfl.name_changed_by', 'officer', true) in its transaction.
--   signup_request.names_confirmed   whether the check confirmed the two names the row holds now. first_name_matched
--                                    (0033) stays as the check gave it when the names change after it, so it cannot say.
--
-- Both are written by triggers on signup_request, in the statement that changes the names, whatever makes the change: an
-- API from before 0047 runs unchanged, and its changes are kept too. The same names again write nothing.
--
-- ERASED: when the record is erased (0036 signup_request_erase) or its names go because the account is removed (0036
-- signup_request_erase_profile), the same trigger deletes every earlier name of that person, in the same statement.
-- Nothing else deletes one. No planner statistics are kept of the sub and the names, so pg_stats never holds one.
-- 0036's functions and guards are unchanged.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: member_name_history is LISTED: enabled and forced, with 0037's one policy, so a refused row's DETAIL
--     is never built, for the app role, the owner or the triggers' definer. names_confirmed is on signup_request,
--     LISTED since 0037.
--   * Foreign-key actions: none. There is no foreign key on the new table (its sub is one the trigger read from the
--     sign-up), so no key check and no key action ever reads or writes a name with row security off.
--   * Triggers: two, on signup_request: signup_request_names_confirmed (BEFORE INSERT OR UPDATE) sets the one new
--     column, and signup_request_name_history (AFTER UPDATE) writes or deletes earlier names. Neither raises, and no
--     foreign key writes signup_request, so neither runs inside a key action. By name the first runs after
--     signup_request_decision_final, which therefore still compares the rows as the caller wrote them. No rule.
--   * Domain CHECKs: no domain. The one new CHECK is over fixed words (changed_by).
--   * Defaults: names_confirmed false, changed_at now(), changed_by 'member', and the identity. None can raise.
--   Conclusion: nothing here can raise an error that holds a name.
--
-- Locks: ADD COLUMN and CREATE TRIGGER take ACCESS EXCLUSIVE on signup_request for this one short transaction.
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. Whether the check confirmed the names on file. For a row from before this file: it confirmed the number, the last
--    name and the first name, no fresh check was asked for with other names and left unconfirmed, and the audit has no
--    change of the names since. When in doubt, not confirmed.
ALTER TABLE signup_request ADD COLUMN names_confirmed boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN signup_request.names_confirmed IS 'NAME-HISTORY: whether the membership check confirmed the two names as they are now. Set by a trigger alone.';
UPDATE signup_request s SET names_confirmed = true
 WHERE s.verification IN ('verified_local', 'verified_other_group', 'email_mismatch') AND s.first_name_matched
   AND num_nonnulls(s.first_name, s.last_name) = 2 AND s.reopened_at IS NULL AND s.erased_at IS NULL
   AND s.recheck_requested_at IS NULL AND s.recheck_outcome IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM audit_event c WHERE c.subject_kind = 'signup_request' AND c.subject_id = s.id::text AND c.action = 'profile_update'
        AND c.at > coalesce((SELECT max(r.at) FROM audit_event r WHERE r.subject_kind = 'signup_request' AND r.subject_id = s.id::text
                               AND (r.action = 'recheck_confirmed_email_mismatch'
                                    OR (r.action IN ('verification_report', 'recheck_report') AND r.to_state IN ('verified_local', 'verified_other_group', 'email_mismatch')))), '-infinity'));

-- 2. The earlier names.
CREATE TABLE member_name_history (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  sub        text        NOT NULL,
  first_name text,
  last_name  text,
  confirmed  boolean     NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  changed_by text        NOT NULL DEFAULT 'member' CONSTRAINT member_name_history_changed_by CHECK (changed_by IN ('member', 'officer', 'check'))
);
CREATE INDEX member_name_history_sub ON member_name_history (sub, id);
ALTER TABLE member_name_history ALTER COLUMN sub SET STATISTICS 0, ALTER COLUMN first_name SET STATISTICS 0, ALTER COLUMN last_name SET STATISTICS 0;
COMMENT ON TABLE member_name_history IS 'NAME-HISTORY: the names a member''s profile held before each change. For the Admin and the Membership Officer; emptied with the person''s record.';
COMMENT ON COLUMN member_name_history.confirmed IS 'Whether the membership check had confirmed these very names.';

ALTER TABLE member_name_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_name_history FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON member_name_history AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
REVOKE ALL ON member_name_history FROM nwfl;
GRANT SELECT ON member_name_history TO nwfl;

-- 3. names_confirmed, for every write. A caller's own value is never kept.
CREATE FUNCTION signup_request_names_confirmed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_says boolean := NEW.verification IN ('verified_local', 'verified_other_group', 'email_mismatch') AND coalesce(NEW.first_name_matched, false);
BEGIN
  IF num_nonnulls(NEW.first_name, NEW.last_name) < 2 THEN
    NEW.names_confirmed := false;
  ELSIF TG_OP = 'INSERT' THEN
    NEW.names_confirmed := v_says;
  ELSIF OLD.recheck_requested_at IS NOT NULL AND NEW.recheck_requested_at IS NULL AND NEW.recheck_outcome = 'not_found' THEN
    -- A fresh check about these names did not find the person: the newest answer counts.
    NEW.names_confirmed := false;
  ELSIF NEW.recheck_requested_at IS NULL AND NEW.recheck_outcome IS NULL
        AND ((OLD.verification = 'unchecked' AND NEW.verification <> 'unchecked') OR OLD.recheck_requested_at IS NOT NULL OR OLD.recheck_outcome = 'email_mismatch') THEN
    -- The check answered about these names: a first check, a fresh one, or one an approver settled.
    NEW.names_confirmed := v_says;
  ELSIF (NEW.first_name, NEW.last_name) IS DISTINCT FROM (OLD.first_name, OLD.last_name) THEN
    -- Changed: confirmed only when it is back to names the check confirmed, and as they stood when last left.
    NEW.names_confirmed := coalesce((SELECT h.confirmed FROM member_name_history h
                                      WHERE h.sub = NEW.sub AND h.first_name = NEW.first_name AND h.last_name = NEW.last_name ORDER BY h.id DESC LIMIT 1), false);
  ELSE
    NEW.names_confirmed := OLD.names_confirmed;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER signup_request_names_confirmed BEFORE INSERT OR UPDATE ON signup_request
  FOR EACH ROW EXECUTE FUNCTION signup_request_names_confirmed();

-- 4. The one writer of the earlier names, and the one that deletes them.
CREATE FUNCTION signup_request_name_history() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF num_nonnulls(NEW.first_name, NEW.last_name) = 0 THEN
    DELETE FROM member_name_history WHERE sub = OLD.sub;
  ELSIF num_nonnulls(OLD.first_name, OLD.last_name) > 0 THEN
    INSERT INTO member_name_history (sub, first_name, last_name, confirmed, changed_by)
      VALUES (OLD.sub, OLD.first_name, OLD.last_name, OLD.names_confirmed, coalesce(nullif(current_setting('nwfl.name_changed_by', true), ''), 'member'));
  END IF;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER signup_request_name_history AFTER UPDATE ON signup_request
  FOR EACH ROW WHEN ((OLD.first_name, OLD.last_name) IS DISTINCT FROM (NEW.first_name, NEW.last_name)
                     OR (OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL))
  EXECUTE FUNCTION signup_request_name_history();

REVOKE EXECUTE ON FUNCTION signup_request_names_confirmed(), signup_request_name_history() FROM PUBLIC;
