-- 0051_sign_up_again.sql: a person whose account ended may sign up again with the same sign-in.
--
-- Their earlier sign-up is closed with the mark a reopened one has (0026), by a fixed actor ('system:sign-up-again', as a
-- retry has its own), and stays as it is: the date and the decision, and nothing of what was erased. The new sign-up is a
-- row of its own, so the index "one open sign-up a person" (0026) stays as it is, and an API from before 0051 with it.
--
--   signup_request_reopen_only_rejected   takes an approved sign-up too, closed by that actor and holding no number.
--   signup_request_decision_final (0036)  closes one only when its account is removed, or its record erased.
--   signup_request_decision_final, signup_request_report_final, signup_request_erase_profile (0036)
--                                         "was approved" means by a sign-up that is not closed. Otherwise the details of a
--                                         new sign-up that is not approved would be erased at once, and a mistake could
--                                         not be judged.
--   officer_tools_hold                    one row a person who came back: their officer tools stay off until the Admin gives
--                                         them back. By the sign-in's id and nothing else, so it outlives a rejection, a
--                                         reopening and an erasure. A trigger on member_account writes it whenever a removed
--                                         account opens again, and holds them anew each time; another takes a lift only with
--                                         the Admin's audit row, never for oneself, and no deletion. The API reads it where
--                                         it decides which groups are in force (auth/caller.ts).
--   signup_request_release_claim (0027)   says nothing of a sign-up closed so: its number was released when the account was
--                                         removed, or the sign-up rejected.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: signup_request is LISTED since 0037, enabled and forced: a refused row's DETAIL is never built. So is
--     officer_tools_hold, from its first line.
--   * Foreign-key actions: no foreign key is added or changed.
--   * Triggers: two are added, with the caller's own rights and fixed words. Four functions are written again with the
--     rights they had (none is SECURITY DEFINER), and what they raise holds a sign-up's id at most, as before.
--   * Domain CHECKs: none. Defaults: one, the time now. One table CHECK is replaced by a wider one, so no row on file can fail it.
--   Conclusion: nothing here can raise an error that holds a value.
--
-- Locks: ACCESS EXCLUSIVE on signup_request for this one short transaction (the CHECK is read against every row).
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

ALTER TABLE signup_request
  DROP CONSTRAINT signup_request_reopen_only_rejected,
  ADD CONSTRAINT signup_request_reopen_only_rejected
    CHECK (reopened_at IS NULL OR decision = 'rejected' OR (decision = 'approved' AND reopened_by_sub = 'system:sign-up-again' AND membership_number IS NULL));
COMMENT ON COLUMN signup_request.reopened_by_sub IS
  'Who closed this sign-up so that its person can send another: the Admin or Membership Officer who reopened a rejected one, or a system actor (a retry; a sign-up after an account ended). The row is then final.';

-- As 0036 has it, but for the new rule (AGAIN) and which approval counts.
CREATE OR REPLACE FUNCTION signup_request_decision_final() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_removed boolean;
BEGIN
  -- REMOVE: only inside signup_request_erase, only a decided row, only the erasure, with its record.
  IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN
    IF current_setting('nwfl.signup_erase', true) IS DISTINCT FROM OLD.id::text
       OR OLD.decision = 'pending'
       OR (to_jsonb(NEW) - ARRAY['display_name', 'email', 'first_name', 'last_name', 'membership_number', 'erased_at', 'erased_by_sub',
                                 'first_name_matched', 'local_group', 'recheck_requested_at', 'recheck_outcome', 'recheck_first_name_matched', 'recheck_local_group'])
          IS DISTINCT FROM
          (to_jsonb(OLD) - ARRAY['display_name', 'email', 'first_name', 'last_name', 'membership_number', 'erased_at', 'erased_by_sub',
                                 'first_name_matched', 'local_group', 'recheck_requested_at', 'recheck_outcome', 'recheck_first_name_matched', 'recheck_local_group'])
       OR NOT EXISTS (SELECT 1 FROM audit_event e WHERE e.subject_kind = 'signup_request' AND e.subject_id = OLD.id::text
                        AND e.action = 'erase' AND e.at = now() AND e.actor_sub = NEW.erased_by_sub AND 'nwfl-admin' = ANY (e.actor_groups)) THEN
      RAISE EXCEPTION 'signup_request %: a sign-up is erased only by signup_request_erase, with its record', OLD.id
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    RETURN NEW;
  END IF;
  -- An erased row changes only by being reopened (a rejected one, once: the checks below and 0026).
  IF OLD.erased_at IS NOT NULL
     AND (to_jsonb(NEW) - ARRAY['reopened_at', 'reopened_by_sub']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['reopened_at', 'reopened_by_sub']) THEN
    RAISE EXCEPTION 'signup_request % is erased', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- REMOVAL: a removed member's profile goes from every decided sign-up of theirs, a reopened one too, only
  -- inside signup_request_erase_profile (a transaction-local marker naming the person): the three typed
  -- fields and what the check reported (0033), all to nothing, nothing else, and only for a person who was
  -- approved and is removed.
  IF current_setting('nwfl.profile_erase', true) = OLD.sub
     AND OLD.decision <> 'pending'
     AND num_nonnulls(NEW.first_name, NEW.last_name, NEW.membership_number, NEW.first_name_matched, NEW.local_group, NEW.recheck_requested_at,
                      NEW.recheck_outcome, NEW.recheck_first_name_matched, NEW.recheck_local_group) = 0
     AND (to_jsonb(NEW) - ARRAY['first_name', 'last_name', 'membership_number', 'first_name_matched', 'local_group', 'recheck_requested_at', 'recheck_outcome', 'recheck_first_name_matched', 'recheck_local_group'])
         = (to_jsonb(OLD) - ARRAY['first_name', 'last_name', 'membership_number', 'first_name_matched', 'local_group', 'recheck_requested_at', 'recheck_outcome', 'recheck_first_name_matched', 'recheck_local_group'])
     AND EXISTS (SELECT 1 FROM member_account a WHERE a.sub = OLD.sub AND a.status = 'removed')
     AND EXISTS (SELECT 1 FROM signup_request s WHERE s.sub = OLD.sub AND s.decision = 'approved' AND s.reopened_at IS NULL) THEN
    RETURN NEW;
  END IF;
  -- AGAIN: a sign-up is closed for the next one of its person only when their account is removed: an approved one, or a
  -- rejected one whose record is erased (any other rejection is reopened by an officer, 0026).
  IF OLD.reopened_at IS NULL AND NEW.reopened_at IS NOT NULL AND NEW.reopened_by_sub = 'system:sign-up-again'
     AND NOT ((OLD.decision = 'approved' OR (OLD.decision = 'rejected' AND OLD.erased_at IS NOT NULL))
              AND EXISTS (SELECT 1 FROM member_account a WHERE a.sub = OLD.sub AND a.status = 'removed')) THEN
    RAISE EXCEPTION 'signup_request %: closed for a new sign-up only once its account is removed', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF OLD.reopened_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'signup_request % is reopened', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;

  v_removed := EXISTS (SELECT 1 FROM member_account a WHERE a.sub = OLD.sub AND a.status = 'removed');
  IF NEW.membership_number IS DISTINCT FROM OLD.membership_number THEN
    IF NEW.membership_number IS NULL THEN
      -- REMOVAL: the profile of a removed account goes whole, never the number alone.
      IF NOT (OLD.decision = 'approved' AND v_removed AND NEW.first_name IS NULL AND NEW.last_name IS NULL) THEN
        RAISE EXCEPTION 'signup_request %: a membership number is never changed', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
      END IF;
    ELSIF current_setting('nwfl.signup_correct_number', true) IS DISTINCT FROM OLD.id::text
       -- CORRECT: only inside signup_request_correct_number, only the number, on a profile that has one.
       OR OLD.decision <> 'approved' OR OLD.membership_number IS NULL OR v_removed
       OR (to_jsonb(NEW) - 'membership_number') IS DISTINCT FROM (to_jsonb(OLD) - 'membership_number')
       OR NOT EXISTS (SELECT 1 FROM audit_event e WHERE e.subject_kind = 'signup_request' AND e.subject_id = OLD.id::text
                        AND e.action = 'correct_number' AND e.at = now() AND e.note IS NULL
                        AND e.to_state IN ('typed_wrong', 'card_differs', 'new_number') AND 'nwfl-admin' = ANY (e.actor_groups)) THEN
      RAISE EXCEPTION 'signup_request %: a membership number is never changed', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END IF;
  IF (NEW.first_name, NEW.last_name) IS DISTINCT FROM (OLD.first_name, OLD.last_name) THEN
    IF OLD.decision <> 'approved' THEN
      RAISE EXCEPTION 'signup_request %: only an approved sign-up''s names change', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    -- REMOVAL: a removed account's profile is erased whole, and stays erased.
    IF v_removed AND num_nonnulls(NEW.first_name, NEW.last_name, NEW.membership_number) > 0 THEN
      RAISE EXCEPTION 'signup_request %: a removed account''s profile stays erased', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
  END IF;
  -- REMOVAL: nor does a check's answer (0033), or a fresh check, land on a removed member's sign-up.
  IF v_removed AND OLD.decision = 'approved'
     AND num_nonnulls(NEW.first_name_matched, NEW.local_group, NEW.recheck_requested_at, NEW.recheck_outcome, NEW.recheck_first_name_matched, NEW.recheck_local_group) > 0
     AND (NEW.first_name_matched, NEW.local_group, NEW.recheck_requested_at, NEW.recheck_outcome, NEW.recheck_first_name_matched, NEW.recheck_local_group)
         IS DISTINCT FROM (OLD.first_name_matched, OLD.local_group, OLD.recheck_requested_at, OLD.recheck_outcome, OLD.recheck_first_name_matched, OLD.recheck_local_group) THEN
    RAISE EXCEPTION 'signup_request %: a removed account''s profile stays erased', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF OLD.decision <> 'pending'
     AND (NEW.decision, NEW.decided_at, NEW.decided_by_sub) IS DISTINCT FROM (OLD.decision, OLD.decided_at, OLD.decided_by_sub) THEN
    RAISE EXCEPTION 'signup_request % is decided', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$fn$;

-- As 0036 has it, but for which approval counts.
CREATE OR REPLACE FUNCTION signup_request_report_final() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF OLD.verification <> 'unchecked' AND OLD.recheck_requested_at IS NULL AND OLD.recheck_outcome IS DISTINCT FROM 'email_mismatch'
     AND (NEW.verification, NEW.first_name_matched, NEW.local_group) IS DISTINCT FROM (OLD.verification, OLD.first_name_matched, OLD.local_group)
     AND NOT (NEW.verification = OLD.verification AND NEW.first_name_matched IS NULL AND NEW.local_group IS NULL
              AND ((current_setting('nwfl.signup_erase', true) = OLD.id::text AND OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL)
                   OR (current_setting('nwfl.profile_erase', true) = OLD.sub
                       AND EXISTS (SELECT 1 FROM member_account a WHERE a.sub = OLD.sub AND a.status = 'removed')
                       AND EXISTS (SELECT 1 FROM signup_request s WHERE s.sub = OLD.sub AND s.decision = 'approved' AND s.reopened_at IS NULL)))) THEN
    RAISE EXCEPTION 'signup_request %: the report''s answers never change', OLD.id USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$fn$;

-- As 0036 has it, but for which approval counts.
CREATE OR REPLACE FUNCTION signup_request_erase_profile(p_sub text) RETURNS integer LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM member_account a WHERE a.sub = p_sub AND a.status = 'removed')
     OR NOT EXISTS (SELECT 1 FROM signup_request s WHERE s.sub = p_sub AND s.decision = 'approved' AND s.reopened_at IS NULL) THEN
    RETURN 0;
  END IF;
  PERFORM set_config('nwfl.profile_erase', p_sub, true);
  UPDATE signup_request s SET first_name = NULL, last_name = NULL, membership_number = NULL,
         first_name_matched = NULL, local_group = NULL, recheck_requested_at = NULL, recheck_outcome = NULL,
         recheck_first_name_matched = NULL, recheck_local_group = NULL
   WHERE s.sub = p_sub AND s.decision <> 'pending'
     AND num_nonnulls(s.first_name, s.last_name, s.membership_number, s.first_name_matched, s.local_group, s.recheck_requested_at,
                      s.recheck_outcome, s.recheck_first_name_matched, s.recheck_local_group) > 0;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('nwfl.profile_erase', '', true);
  RETURN v_count;
END
$fn$;

-- As 0027 has it, but for a sign-up closed for the next one.
CREATE OR REPLACE FUNCTION signup_request_release_claim() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF OLD.decision <> 'rejected' AND NEW.decision = 'rejected' THEN
    INSERT INTO signup_claim_release (request_id, kind) VALUES (NEW.id, 'rejected');
  END IF;
  -- An approved one was released when its account was removed.
  IF OLD.reopened_at IS NULL AND NEW.reopened_at IS NOT NULL AND NEW.reopened_by_sub <> 'system:sign-up-again' THEN
    INSERT INTO signup_claim_release (request_id, kind) VALUES (NEW.id, 'reopened');
  END IF;
  RETURN NULL;
END
$fn$;

CREATE TABLE officer_tools_hold (
  sub           text        PRIMARY KEY CHECK (length(sub) BETWEEN 1 AND 255),
  held_at       timestamptz NOT NULL DEFAULT now(),
  lifted_at     timestamptz,
  lifted_by_sub text        CHECK (length(lifted_by_sub) BETWEEN 1 AND 255),
  CONSTRAINT officer_tools_hold_lift_recorded CHECK ((lifted_at IS NULL) = (lifted_by_sub IS NULL))
);
COMMENT ON TABLE officer_tools_hold IS
  'Who came back after their account ended: while lifted_at is empty, the officer groups of their sign-in count for nothing. Kept for good, by id alone.';
ALTER TABLE officer_tools_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE officer_tools_hold FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON officer_tools_hold AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
REVOKE ALL ON officer_tools_hold FROM nwfl;
GRANT SELECT, INSERT ON officer_tools_hold TO nwfl;
GRANT UPDATE (held_at, lifted_at, lifted_by_sub) ON officer_tools_hold TO nwfl;

CREATE FUNCTION officer_tools_hold_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a hold on officer tools is kept' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- Holding is always allowed; lifting is the Admin's, on record in the same transaction, and never for oneself.
  IF NEW.lifted_at IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.lifted_by_sub = NEW.sub
          OR NOT EXISTS (SELECT 1 FROM audit_event e WHERE e.subject_kind = 'member_account' AND e.subject_id = NEW.sub AND e.action = 'give_officer_tools_back'
                           AND e.at = now() AND e.actor_sub = NEW.lifted_by_sub AND 'nwfl-admin' = ANY (e.actor_groups))) THEN
    RAISE EXCEPTION 'officer tools are given back by the Admin alone, on record' USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER officer_tools_hold_guard BEFORE INSERT OR UPDATE OR DELETE ON officer_tools_hold
  FOR EACH ROW EXECUTE FUNCTION officer_tools_hold_guard();

CREATE FUNCTION member_account_hold_officer_tools() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  INSERT INTO officer_tools_hold (sub) VALUES (NEW.sub)
    ON CONFLICT (sub) DO UPDATE SET held_at = now(), lifted_at = NULL, lifted_by_sub = NULL;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER member_account_hold_officer_tools AFTER UPDATE ON member_account
  FOR EACH ROW WHEN (OLD.status = 'removed' AND NEW.status <> 'removed') EXECUTE FUNCTION member_account_hold_officer_tools();
REVOKE EXECUTE ON FUNCTION officer_tools_hold_guard(), member_account_hold_officer_tools() FROM PUBLIC;
