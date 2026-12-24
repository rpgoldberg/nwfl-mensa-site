-- 0050_one_number.sql: at most one approved person holds a membership number. The number is held from the approval
-- until the account is removed, the record erased (0036 empties it with either) or the number corrected.
--
--   signup_request_one_number   a unique index over the approved sign-ups' numbers. A second approval waits for the first
--                               and is then refused, so no two calls can both pass, whatever they looked at before. One
--                               spelling of a number: the column takes 1 to 12 digits (0005), so zeros in front are the
--                               only second one, and they are left out here.
--   signup_request_one_number() a trigger that looks before the index does, and says no with object_not_in_prerequisite_state:
--                               an API from before 0050 answers that as a decision it cannot take, not as a fault. It names
--                               the index as the constraint, so the API says the same words whichever refused. The
--                               index alone holds the rule when two are written at once.
--   signup_request_correct_number (0036), written again with one change: a number another live sign-up holds is the
--                               same number with other zeros in front, too.
--
-- IT STOPS, and nothing of it is applied, when two approved people hold one number already: the message says how many
-- numbers, and none of them. The Admin corrects a number or erases a record (the member records page), and it is run again.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: signup_request is LISTED since 0037, enabled and forced. A refused row's DETAIL ("Key (...)=(...)
--     already exists") is therefore never built, for the app role, the owner or a definer, and no number reaches the log.
--   * Foreign-key actions: no foreign key is added, and none writes signup_request.
--   * Triggers: one, BEFORE INSERT OR UPDATE on signup_request, with the caller's own rights. It raises, with fixed words.
--   * Domain CHECKs and defaults: none.
--   Conclusion: nothing here can raise an error that holds a value.
--
-- Statistics: an index over an expression has its own, which would hold numbers; it is given none.
-- Locks: CREATE INDEX takes SHARE and CREATE TRIGGER takes SHARE ROW EXCLUSIVE on signup_request for this one short transaction.
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

LOCK TABLE signup_request IN SHARE ROW EXCLUSIVE MODE;

DO $do$
DECLARE
  v_shared int;
BEGIN
  SELECT count(*) INTO v_shared FROM (
    SELECT 1 FROM signup_request s WHERE s.decision = 'approved' AND s.membership_number IS NOT NULL
     GROUP BY ltrim(s.membership_number, '0') HAVING count(*) > 1) x;
  IF v_shared > 0 THEN
    RAISE EXCEPTION '% membership number(s) held by more than one approved person: settle each on the member records page, then run this again', v_shared
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END
$do$;

CREATE UNIQUE INDEX signup_request_one_number ON signup_request (ltrim(membership_number, '0'))
  WHERE decision = 'approved' AND membership_number IS NOT NULL;
ALTER INDEX signup_request_one_number ALTER COLUMN 1 SET STATISTICS 0;
COMMENT ON INDEX signup_request_one_number IS 'At most one approved person holds a membership number, however many zeros are written in front of it.';

CREATE FUNCTION signup_request_one_number() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  -- Approved already, and with this number: nothing new is held.
  IF TG_OP = 'UPDATE' AND OLD.decision = 'approved' AND OLD.membership_number IS NOT DISTINCT FROM NEW.membership_number THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM signup_request s WHERE s.decision = 'approved' AND s.id <> NEW.id AND s.membership_number IS NOT NULL
               AND ltrim(s.membership_number, '0') = ltrim(NEW.membership_number, '0')) THEN
    RAISE EXCEPTION 'another approved person holds this membership number'
      USING ERRCODE = 'object_not_in_prerequisite_state', CONSTRAINT = 'signup_request_one_number';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER signup_request_one_number BEFORE INSERT OR UPDATE ON signup_request
  FOR EACH ROW WHEN (NEW.decision = 'approved' AND NEW.membership_number IS NOT NULL)
  EXECUTE FUNCTION signup_request_one_number();
REVOKE EXECUTE ON FUNCTION signup_request_one_number() FROM PUBLIC;

-- As 0036 has it, but for the comparison of the two numbers. Its owner and who may run it stay.
CREATE OR REPLACE FUNCTION signup_request_correct_number(p_id uuid, p_number text, p_reason text, p_sub text, p_groups text[], p_trace text)
  RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_row signup_request;
BEGIN
  IF coalesce(p_sub, '') = '' OR NOT coalesce('nwfl-admin' = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'only the Admin corrects a membership number' USING ERRCODE = '42501';
  END IF;
  IF p_number IS NULL OR p_number !~ '^[0-9]{1,12}$' THEN
    RAISE EXCEPTION 'a membership number is 1 to 12 digits' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR p_reason NOT IN ('typed_wrong', 'card_differs', 'new_number') THEN
    RAISE EXCEPTION 'a correction''s reason is one of three codes' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM signup_request s WHERE s.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such sign-up' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_row.sub = p_sub THEN
    RAISE EXCEPTION 'no one corrects their own number' USING ERRCODE = '42501';
  END IF;
  IF v_row.decision <> 'approved' OR v_row.membership_number IS NULL
     OR NOT EXISTS (SELECT 1 FROM member_account a WHERE a.sub = v_row.sub AND a.status IN ('member', 'affiliate', 'lapsed')) THEN
    RAISE EXCEPTION 'only an approved member''s number is corrected' USING ERRCODE = '55000';
  END IF;
  IF v_row.membership_number = p_number THEN
    RAISE EXCEPTION 'that is the number already on the profile' USING ERRCODE = '55000';
  END IF;
  -- Never onto a number another live sign-up holds: one waiting, or an approved one not erased.
  IF EXISTS (SELECT 1 FROM signup_request s WHERE ltrim(s.membership_number, '0') = ltrim(p_number, '0') AND s.id <> v_row.id
               AND s.decision IN ('pending', 'approved') AND s.erased_at IS NULL) THEN
    RAISE EXCEPTION 'that number is already on another sign-up' USING ERRCODE = 'unique_violation';
  END IF;
  INSERT INTO audit_event (trace_id, actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id, to_state)
    VALUES (p_trace, 'user', p_sub, p_groups, 'correct_number', 'signup_request', v_row.id::text, p_reason);
  PERFORM set_config('nwfl.signup_correct_number', v_row.id::text, true);
  UPDATE signup_request s SET membership_number = p_number WHERE s.id = v_row.id;
  PERFORM set_config('nwfl.signup_correct_number', '', true);
END
$fn$;
