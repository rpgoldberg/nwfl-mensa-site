-- 0052_signup_check.sql: each question put to the membership check, with its own id.
--
--   signup_check   one row for each time ListPendingVerifications gave a sign-up out as a new question: which sign-up,
--                  which asking, and a digest of the details that were given. ReportVerification returns the id, and the
--                  API then knows which question the answer belongs to. The answer is kept beside it, so that the same
--                  one sent again changes nothing.
--
-- asked_at: empty for a sign-up's first check; for a fresh one, signup_request.recheck_requested_at as it was.
-- digest: of the question's id, the number, the names and the email. It marks the sign-up's open question, one at most,
--   and goes when that is answered or replaced, or with the record.
--
-- ERASED: when a sign-up's record is erased, or its number goes with the removal of the account (0036), a trigger on
-- signup_request takes the digest and what the answers said of the person, in the same statement.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: signup_check is LISTED: it holds a digest of typed details and the reported local group. Enabled and
--     forced, with 0037's one policy, so a refused row's DETAIL is never built.
--   * Foreign-key actions: none. No foreign key: request_id and conflicting_request_id are ids the API has just read (as 0048).
--   * Triggers: one, signup_request_check_erased, AFTER UPDATE on signup_request, with the caller's own rights; it
--     empties columns by the sign-up's id and raises nothing. No rule.
--   * Domain CHECKs: no domain. The table CHECKs are those 0048 puts on the same values, and the digest's form.
--   * Defaults: a random id and the time now, which cannot raise.
--   Conclusion: nothing here can raise an error that holds a value.
--
-- ADDITIVE: an API from before 0052 never reads or writes the table and runs unchanged.
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

CREATE TABLE signup_check (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id             uuid        NOT NULL,
  given_at               timestamptz NOT NULL DEFAULT now(),
  asked_at               timestamptz,
  digest                 text        CONSTRAINT signup_check_digest CHECK (digest ~ '^[0-9a-f]{64}$'),
  answered_at            timestamptz,
  outcome                text
    CONSTRAINT signup_check_outcome CHECK (outcome IN ('verified_local', 'verified_other_group', 'not_found', 'error', 'email_mismatch', 'duplicate_claim')),
  first_name_matched     boolean,
  local_group            text
    CONSTRAINT signup_check_local_group_text CHECK (length(local_group) BETWEEN 1 AND 120 AND local_group !~ '[[:cntrl:]]'),
  conflicting_request_id uuid,
  CONSTRAINT signup_check_answered CHECK ((answered_at IS NULL) = (outcome IS NULL)),
  CONSTRAINT signup_check_open CHECK (digest IS NULL OR outcome IS NULL),
  CONSTRAINT signup_check_reported_with_check
    CHECK (coalesce(outcome IN ('verified_local', 'verified_other_group', 'email_mismatch'), false) OR (first_name_matched IS NULL AND local_group IS NULL)),
  CONSTRAINT signup_check_conflict
    CHECK (conflicting_request_id IS NULL OR (coalesce(outcome = 'duplicate_claim', false) AND conflicting_request_id <> request_id))
);
CREATE INDEX signup_check_request ON signup_check (request_id);
CREATE UNIQUE INDEX signup_check_one_open ON signup_check (request_id) WHERE digest IS NOT NULL;
-- No planner statistics of the digest or the group, so pg_stats never holds one (0036 STATS).
ALTER TABLE signup_check ALTER COLUMN digest SET STATISTICS 0, ALTER COLUMN local_group SET STATISTICS 0;
COMMENT ON TABLE signup_check IS 'The questions put to the membership check, each with the id its answer returns.';

ALTER TABLE signup_check ENABLE ROW LEVEL SECURITY;
ALTER TABLE signup_check FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signup_check AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- The app role puts a question and keeps its answer; which sign-up and which asking it was never changes, and none is deleted.
REVOKE ALL ON signup_check FROM nwfl;
GRANT SELECT, INSERT ON signup_check TO nwfl;
GRANT UPDATE (digest, answered_at, outcome, first_name_matched, local_group, conflicting_request_id) ON signup_check TO nwfl;

CREATE FUNCTION signup_request_check_erased() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  UPDATE signup_check SET digest = NULL, first_name_matched = NULL, local_group = NULL, conflicting_request_id = NULL WHERE request_id = OLD.id;
  RETURN NULL;
END
$fn$;
CREATE TRIGGER signup_request_check_erased AFTER UPDATE ON signup_request
  FOR EACH ROW WHEN ((OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL) OR (OLD.membership_number IS NOT NULL AND NEW.membership_number IS NULL))
  EXECUTE FUNCTION signup_request_check_erased();
REVOKE EXECUTE ON FUNCTION signup_request_check_erased() FROM PUBLIC;
