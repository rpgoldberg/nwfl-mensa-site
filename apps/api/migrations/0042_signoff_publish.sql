-- 0042_signoff_publish.sql: NEWS-RENDER R5b-2 (2026-12-06). The Member at Large's sign-off of an issue before it is
-- frozen, and Publish (A26, THE SIGN-OFF RULE v2).
--
--   signoff_request   One ask for a sign-off of an OPEN edition: the pair it is for (the members and public input
--                     sha256 GetFreezeCheck gives for the edition as it would be frozen, A17), who asked and when
--                     (the DB clock), when the Editor or the Admin recorded "the Member at Large was told" (the
--                     DB clock: no tier clock runs before it), and how it ended: open, signed, sent_back or
--                     superseded (a newer request of the edition closed it). At most one open per edition; seq
--                     orders them (the edition's newest request is the one that counts, S-9).
--   signoff_away      The Member at Large's own "away until <date>" or "I stand aside for this issue", per edition:
--                     the President's tier opens at once (A26 S3).
--   signoff_decision  One per request (its key): signed or sent_back, the pair (the request's, by a composite key),
--                     the signer, the tier and its reason, decided_at (the DB clock). The send-back's note (1 to 2000
--                     characters) lives ONLY here: never in audit_event, a log line or an error message (S-5).
--   signoff_wait()    The 72 hours each later tier waits: the ONE place the number lives (A26 S3).
--   signoff_seat()    A seat as the roster has it today (America/Chicago): 'vacant' only when its office row is
--                     active, a term covering today is 'vacant' and none covering today is 'active' or 'acting';
--                     'filled' when one is; 'none' (no term, no such office or an inactive one) is NOT vacant.
--   signoff_tiers()   When each tier of a request opens, why, and whether a send-back of the same pair bars it
--                     (A26 S3, B2, B3): the chain T1 at once; T2 at notified_at (the Member at Large's seat vacant),
--                     else notified_at + 72 h, or at once on the Member at Large's own away or stand-aside; T3 at
--                     T2's opening (the President's seat vacant), else T2's opening + 72 h. A tier that sent this
--                     pair back, in any request of the edition, bars every later tier unless its seat is vacant.
--   edition           members_pdf_file_id: the members final released to members by Publish (a members file of
--                     THAT edition, by a composite key as 0007's public one); members_pdf_audience its constant.
--                     signoff_request_id (fix round 1, S-1): the signed request the edition was frozen under, pinned
--                     by edition_freeze_signoff in the freeze's own transaction, once; the A26 S8 floor and Publish
--                     read only it, never "the newest request". published_at (N-12): set by edition_publish alone; a
--                     CHECK makes 'published' need it (an edition published before 0042 is given its updated_at).
--                     The app role LOSES UPDATE on public_pdf_file_id (A29 B-4), on the frozen pair and on the status
--                     'published' (the CHECK), never had the other new columns, and inserts none of them: only
--                     edition_freeze_signoff, edition_publish and the worker's finish set them.
--   set once          (A35 B-2 (2)) the pin and both frozen_*_input_sha256 are set once, by column grants and one
--                     definer, with no CHECK and no trigger: neither the app role nor the worker holds INSERT or UPDATE
--                     on them; edition_freeze_signoff writes them only while the pin is NULL and the edition is 'proof'.
--                     Only the owner (migrations) can write them otherwise.
--   guard             (A35 S-10, A36) 0042 refuses to apply over an edition frozen through the site (section 0).
--   row security      (fix round 1, S-1) a RESTRICTIVE policy on signoff_request, signoff_decision and signoff_away:
--                     no row is written, and no request changed, unless its edition is open. The tables are forced,
--                     so it binds the app role and the owner alike; the worker has no grant on them.
--   edition_freeze_signoff()  The freeze's step, SECURITY DEFINER: the edition 'proof' and not yet pinned, its newest
--                     request signed (a 'signed' decision) for exactly the pair given; it sets the frozen pair, the
--                     pin and frozen_at (A38: the app role no longer updates frozen_at). Anything else is refused
--                     (55000) and the freeze rolls back.
--   edition_publish() Publish (A26 S7), SECURITY DEFINER: the Webmaster's or the Admin's groups (a trust, as 0016's
--                     original read), publication_ledger_lock() then the edition row; status 'proof'; no final of
--                     the edition queued (S-2); the edition's PINNED request signed for exactly the pair it was
--                     frozen with; each copy's newest final done, kept (gate-passed: a refused one stores none) and
--                     the file the API checked current; then it sets both files, 'published', and one 0016 row per
--                     copy. The API checks "not withheld" (the fingerprint, A21.5) under the same two locks first:
--                     only the TS lens computes it, and SQL keeps no withheld or out-of-date state to refuse on
--                     (A34, S-2). A file published out of date by direct SQL still reads as not_ready (ReadFile).
--   render_job        kind gains 'signoff' (the sign-off proof: the check's input, no waiting piece, its input_sha256
--                     the check's hash).
--   render_job_finish A final's finish takes publication_ledger_lock() then the edition row (A26 S8), as Publish
--                     does. An edition still 'proof': stored as before. 'published': a done final that is the newest
--                     of its copy re-points that copy's hosted file and writes 0016 rows (the new file served, the
--                     old one no longer); a final the PDF gate refused withdraws that copy's hosted file (NULL, an
--                     0016 row), and the issue page says it is being corrected (N-12).
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Foreign keys: signoff_request.edition_id, signoff_away.edition_id -> edition (id); signoff_decision (request_id,
--     edition_id, members_input_sha256, public_input_sha256) -> signoff_request (the same four, UNIQUE there);
--     edition (members_pdf_file_id, id, members_pdf_audience) -> stored_file (id, edition_id, audience); edition
--     (signoff_request_id, id) -> signoff_request (id, edition_id). Every one NO ACTION (ON DELETE and ON UPDATE): no
--     code runs inside a key action. Their checks run with row security off. On the three new tables (LISTED, below)
--     a key error's DETAIL reads "Key is not present in table ..." with no value in it, for the app role and the
--     owner; edition's DETAIL holds uuids and a fixed word only.
--   * No trigger, no rule and no domain is added. The CHECKs are table CHECKs (hash lengths, fixed words, the note's
--     length and that only a send-back has one, a tier and its reason, whole notified fields, published needs
--     published_at), added in place. The RESTRICTIVE policies read edition.status only; a refusal is "new row violates
--     row-level security policy" with no value.
--   * Non-constant defaults: requested_at, declared_at and decided_at DEFAULT now(), and signoff_request.seq an
--     identity; each runs in its inserting statement, never inside a key action, and cannot raise a value-bearing
--     error. members_pdf_audience is a constant generated column, as 0007's public one.
--   * signoff_request (subjects), signoff_away (a subject) and signoff_decision (the note, a subject) hold a person's
--     id or text, so all three are LISTED: RLS ENABLE and FORCE with 0037's one policy (lgn4_grants_only), and a
--     failing CHECK or key reaches the app role and the owner with no DETAIL (test/migrations/signoff-0042.test.ts).
--   * edition stays NOT_LISTED: it holds only public fields (an issue's slug, title, dates, status and ids). Its new
--     keys' DETAIL carries uuids and a fixed word; its new CHECK (edition_published_by_publish) carries the failing
--     row, title included, as any CHECK on an unlisted table does: public fields only.
--   * The definers (edition_freeze_signoff, edition_publish, render_job_finish, render_job_let_go) have a fixed
--     search_path, EXECUTE revoked from PUBLIC, and are granted only where the code needs them: the first two and
--     render_job_let_go to the app role, render_job_finish as 0040 gave it (nwfl_worker_grants() moves it to the
--     worker). signoff_tiers, signoff_seat and signoff_wait are invokers.
--   * render_job_let_go (fix round 1, N-5; round 2, RS-1): as 0041's, and a 'signoff' proof's bytes go once its edition
--     is frozen, never before (an open issue's copy may be current again after an undo); still never a final's.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 0. A35 S-10, A36: an edition frozen through the site's freeze before 0042 has no sign-off, so it could never be
--    published (and has no floor). 0042 refuses to apply while one exists, naming only the count. The predicate (the
--    NEWS-ROLL pre-apply check uses the same): frozen_at IS NOT NULL OR frozen_members_input_sha256 IS NOT NULL OR
--    frozen_public_input_sha256 IS NOT NULL. The issue loader's issues are document items with no edition row, and an
--    edition published by hand was never frozen: neither counts.
DO $guard$
DECLARE
  v_stranded bigint;
BEGIN
  SELECT count(*) INTO v_stranded FROM edition
   WHERE frozen_at IS NOT NULL OR frozen_members_input_sha256 IS NOT NULL OR frozen_public_input_sha256 IS NOT NULL;
  IF v_stranded > 0 THEN
    RAISE EXCEPTION '0042 refuses to apply: % editions were frozen through the site with no sign-off', v_stranded USING ERRCODE = '55000';
  END IF;
END
$guard$;

-- 1. The requests.
CREATE TABLE signoff_request (
  id                   uuid        PRIMARY KEY,
  seq                  bigint      GENERATED ALWAYS AS IDENTITY CONSTRAINT signoff_request_seq UNIQUE,
  edition_id           uuid        NOT NULL REFERENCES edition (id),
  members_input_sha256 bytea       NOT NULL CONSTRAINT signoff_request_members CHECK (octet_length(members_input_sha256) = 32),
  public_input_sha256  bytea       NOT NULL CONSTRAINT signoff_request_public CHECK (octet_length(public_input_sha256) = 32),
  status               text        NOT NULL DEFAULT 'open' CONSTRAINT signoff_request_status CHECK (status IN ('open', 'signed', 'sent_back', 'superseded')),
  requested_by_sub     text        NOT NULL CONSTRAINT signoff_request_by CHECK (char_length(requested_by_sub) BETWEEN 1 AND 255),
  requested_at         timestamptz NOT NULL DEFAULT now(),
  notified_at          timestamptz,
  notified_by_sub      text        CONSTRAINT signoff_request_notified_by CHECK (char_length(notified_by_sub) BETWEEN 1 AND 255),
  notified_how         text        CONSTRAINT signoff_request_notified_how CHECK (notified_how IN ('phone', 'email', 'mail', 'in_person')),
  closed_at            timestamptz,
  CONSTRAINT signoff_request_notified_whole CHECK (num_nulls(notified_at, notified_by_sub, notified_how) IN (0, 3)),
  CONSTRAINT signoff_request_closed_when_over CHECK ((status = 'open') = (closed_at IS NULL)),
  CONSTRAINT signoff_request_pair UNIQUE (id, edition_id, members_input_sha256, public_input_sha256)
);
CREATE UNIQUE INDEX signoff_request_one_open ON signoff_request (edition_id) WHERE status = 'open';
CREATE INDEX signoff_request_of_edition ON signoff_request (edition_id, seq);

-- 2. The Member at Large's away or stand-aside, per edition.
CREATE TABLE signoff_away (
  id              uuid        PRIMARY KEY,
  edition_id      uuid        NOT NULL REFERENCES edition (id),
  kind            text        NOT NULL CONSTRAINT signoff_away_kind CHECK (kind IN ('declared_away', 'stood_aside')),
  away_until      date,
  declared_by_sub text        NOT NULL CONSTRAINT signoff_away_by CHECK (char_length(declared_by_sub) BETWEEN 1 AND 255),
  declared_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT signoff_away_until CHECK ((kind = 'declared_away') = (away_until IS NOT NULL))
);
CREATE INDEX signoff_away_of_edition ON signoff_away (edition_id, declared_at);

-- 3. The decisions: one per request.
CREATE TABLE signoff_decision (
  request_id           uuid        PRIMARY KEY,
  edition_id           uuid        NOT NULL,
  members_input_sha256 bytea       NOT NULL,
  public_input_sha256  bytea       NOT NULL,
  decision             text        NOT NULL CONSTRAINT signoff_decision_kind CHECK (decision IN ('signed', 'sent_back')),
  note                 text,
  signer_sub           text        NOT NULL CONSTRAINT signoff_decision_by CHECK (char_length(signer_sub) BETWEEN 1 AND 255),
  tier                 smallint    NOT NULL CONSTRAINT signoff_decision_tier CHECK (tier BETWEEN 1 AND 3),
  reason               text        NOT NULL CONSTRAINT signoff_decision_reason
                                   CHECK (reason IN ('holder', 'vacant', 'no_answer', 'declared_away', 'stood_aside')),
  decided_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT signoff_decision_note CHECK ((decision = 'signed' AND note IS NULL) OR (decision = 'sent_back' AND note IS NOT NULL AND char_length(note) BETWEEN 1 AND 2000)),
  CONSTRAINT signoff_decision_tier_reason CHECK ((tier = 1) = (reason = 'holder')),
  CONSTRAINT signoff_decision_of_request FOREIGN KEY (request_id, edition_id, members_input_sha256, public_input_sha256)
    REFERENCES signoff_request (id, edition_id, members_input_sha256, public_input_sha256)
);
CREATE INDEX signoff_decision_of_edition ON signoff_decision (edition_id, members_input_sha256, public_input_sha256);

-- What the app role may do: ask, close and record "told"; record an away; decide once. Nothing is deleted, and a
-- decision is never changed.
REVOKE ALL ON signoff_request, signoff_away, signoff_decision FROM nwfl;
GRANT SELECT, INSERT (id, edition_id, members_input_sha256, public_input_sha256, requested_by_sub) ON signoff_request TO nwfl;
GRANT UPDATE (status, closed_at, notified_at, notified_by_sub, notified_how) ON signoff_request TO nwfl;
GRANT SELECT, INSERT (id, edition_id, kind, away_until, declared_by_sub) ON signoff_away TO nwfl;
GRANT SELECT, INSERT (request_id, edition_id, members_input_sha256, public_input_sha256, decision, note, signer_sub, tier, reason) ON signoff_decision TO nwfl;

ALTER TABLE signoff_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE signoff_request FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signoff_request AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
ALTER TABLE signoff_away ENABLE ROW LEVEL SECURITY;
ALTER TABLE signoff_away FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signoff_away AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
ALTER TABLE signoff_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE signoff_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON signoff_decision AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- Fix round 1 (S-1): a sign-off is asked, decided and declared, and a request changed, only while its edition is open,
-- so nothing can supersede or add to the sign-off a frozen edition was pinned under. Reads are not restricted.
CREATE POLICY signoff_open_edition ON signoff_request AS RESTRICTIVE FOR INSERT TO PUBLIC
  WITH CHECK (EXISTS (SELECT 1 FROM edition e WHERE e.id = edition_id AND e.status IN ('planning', 'collecting', 'drafting')));
CREATE POLICY signoff_open_edition_change ON signoff_request AS RESTRICTIVE FOR UPDATE TO PUBLIC
  USING (EXISTS (SELECT 1 FROM edition e WHERE e.id = edition_id AND e.status IN ('planning', 'collecting', 'drafting')))
  WITH CHECK (EXISTS (SELECT 1 FROM edition e WHERE e.id = edition_id AND e.status IN ('planning', 'collecting', 'drafting')));
CREATE POLICY signoff_open_edition ON signoff_decision AS RESTRICTIVE FOR INSERT TO PUBLIC
  WITH CHECK (EXISTS (SELECT 1 FROM edition e WHERE e.id = edition_id AND e.status IN ('planning', 'collecting', 'drafting')));
CREATE POLICY signoff_open_edition ON signoff_away AS RESTRICTIVE FOR INSERT TO PUBLIC
  WITH CHECK (EXISTS (SELECT 1 FROM edition e WHERE e.id = edition_id AND e.status IN ('planning', 'collecting', 'drafting')));

-- 4. The tiers, from the DB clock (N-7). The 72 hours live here and nowhere else.
CREATE FUNCTION signoff_wait() RETURNS interval
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $fn$ SELECT interval '72 hours' $fn$;

CREATE FUNCTION signoff_seat(p_slug text) RETURNS text
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  WITH today AS (SELECT (now() AT TIME ZONE 'America/Chicago')::date AS d),
  terms AS (
    SELECT t.status FROM office o JOIN office_term t ON t.office_id = o.id, today
     WHERE o.slug = p_slug AND o.active AND t.starts_on <= today.d AND (t.ends_on IS NULL OR t.ends_on >= today.d))
  SELECT CASE WHEN EXISTS (SELECT 1 FROM terms WHERE status IN ('active', 'acting')) THEN 'filled'
              WHEN EXISTS (SELECT 1 FROM terms WHERE status = 'vacant') THEN 'vacant'
              ELSE 'none' END
$fn$;

CREATE FUNCTION signoff_tiers(p_request uuid)
  RETURNS TABLE (tier integer, opens_at timestamptz, reason text, barred boolean, open boolean, after_told integer, wait_hours integer)
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_req  signoff_request;
  v_away signoff_away;
  v_mal  text := signoff_seat('member-at-large');
  v_pres text := signoff_seat('president');
  v_t2   timestamptz;
  v_r2   text;
  v_t3   timestamptz;
  v_r3   text;
  v_bar  integer;
  -- Fix round 1 (S-8): each turn's hours after "told" (the Member at Large not away), and the wait, for the words.
  v_hours integer := (extract(epoch FROM signoff_wait()) / 3600)::integer;
  v_o2   integer := CASE WHEN v_mal = 'vacant' THEN 0 ELSE (extract(epoch FROM signoff_wait()) / 3600)::integer END;
  v_o3   integer;
BEGIN
  v_o3 := v_o2 + CASE WHEN v_pres = 'vacant' THEN 0 ELSE v_hours END;
  SELECT * INTO v_req FROM signoff_request WHERE id = p_request;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The Member at Large's own away (until a day not yet past, Central) or stand-aside for this edition.
  SELECT * INTO v_away FROM signoff_away a
   WHERE a.edition_id = v_req.edition_id
     AND (a.kind = 'stood_aside' OR a.away_until >= (now() AT TIME ZONE 'America/Chicago')::date)
   ORDER BY a.declared_at DESC, a.id LIMIT 1;
  IF FOUND THEN
    v_t2 := greatest(v_req.requested_at, v_away.declared_at);
    v_r2 := v_away.kind;
  ELSIF v_req.notified_at IS NULL THEN
    v_t2 := NULL;
  ELSIF v_mal = 'vacant' THEN
    v_t2 := v_req.notified_at;
    v_r2 := 'vacant';
  ELSE
    v_t2 := v_req.notified_at + signoff_wait();
    v_r2 := 'no_answer';
  END IF;
  IF v_t2 IS NOT NULL THEN
    IF v_pres = 'vacant' THEN
      v_t3 := v_t2;
      v_r3 := 'vacant';
    ELSE
      v_t3 := v_t2 + signoff_wait();
      v_r3 := 'no_answer';
    END IF;
  END IF;
  -- B2: the earliest tier that sent this pair back, in any request of the edition, whose seat is not vacant today.
  SELECT min(d.tier) INTO v_bar FROM signoff_decision d
   WHERE d.edition_id = v_req.edition_id AND d.members_input_sha256 = v_req.members_input_sha256
     AND d.public_input_sha256 = v_req.public_input_sha256 AND d.decision = 'sent_back'
     AND NOT (d.tier = 1 AND v_mal = 'vacant') AND NOT (d.tier = 2 AND v_pres = 'vacant');
  RETURN QUERY SELECT x.tier, x.opens_at, x.reason, coalesce(x.tier > v_bar, false), (x.opens_at IS NOT NULL AND x.opens_at <= now()), x.after_told, v_hours
    FROM (VALUES (1, v_req.requested_at, 'holder', 0), (2, v_t2, v_r2, v_o2), (3, v_t3, v_r3, v_o3)) AS x (tier, opens_at, reason, after_told);
END
$fn$;

REVOKE EXECUTE ON FUNCTION signoff_wait(), signoff_seat(text), signoff_tiers(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION signoff_wait(), signoff_seat(text), signoff_tiers(uuid) TO nwfl;

-- 5. The members final released to members, and who may point an edition at its files.
ALTER TABLE signoff_request ADD CONSTRAINT signoff_request_id_edition UNIQUE (id, edition_id);
ALTER TABLE edition
  ADD COLUMN members_pdf_file_id uuid,
  ADD COLUMN members_pdf_audience text GENERATED ALWAYS AS ('members') STORED,
  ADD COLUMN signoff_request_id uuid,
  ADD COLUMN published_at timestamptz,
  ADD CONSTRAINT edition_members_pdf_is_members_of_edition
    FOREIGN KEY (members_pdf_file_id, id, members_pdf_audience) REFERENCES stored_file (id, edition_id, audience),
  ADD CONSTRAINT edition_signoff_of_edition FOREIGN KEY (signoff_request_id, id) REFERENCES signoff_request (id, edition_id);
-- N-12: 'published' only through edition_publish. An edition published before 0042 is dated by its updated_at first (a
-- write of published_at alone: neither edition trigger fires, as both are UPDATE OF status), so the CHECK holds for
-- every row and no later write of such a row is refused.
UPDATE edition SET published_at = updated_at WHERE status = 'published';
ALTER TABLE edition ADD CONSTRAINT edition_published_by_publish CHECK (status <> 'published' OR published_at IS NOT NULL);
REVOKE INSERT, UPDATE ON edition FROM nwfl;
GRANT INSERT (id, slug, volume, issue_number, title, kind, period_start, period_end, submission_deadline, status, frozen_at, created_at, updated_at)
  ON edition TO nwfl;
-- A38: frozen_at too is set only by the freeze's pin (edition_freeze_signoff), in the freeze's transaction.
GRANT UPDATE (slug, volume, issue_number, title, kind, period_start, period_end, submission_deadline, status, updated_at) ON edition TO nwfl;

-- 6. The sign-off proof: a render job of its own kind.
ALTER TABLE render_job DROP CONSTRAINT render_job_kind;
ALTER TABLE render_job ADD CONSTRAINT render_job_kind CHECK (kind IN ('proof', 'final', 'signoff'));

-- 7. The freeze's pin (fix round 1, S-1): in the freeze's own transaction, after it set the status 'proof'. The edition
--    must be frozen and not yet pinned, and its newest request signed for exactly this pair; then the frozen pair and the
--    pin are set together. The app role writes neither column itself.
CREATE FUNCTION edition_freeze_signoff(p_edition uuid, p_members bytea, p_public bytea) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_ed  edition;
  v_req signoff_request;
BEGIN
  SELECT * INTO v_ed FROM edition WHERE id = p_edition FOR UPDATE;
  IF NOT FOUND OR v_ed.status <> 'proof' OR v_ed.signoff_request_id IS NOT NULL THEN
    RAISE EXCEPTION 'only an edition being frozen is pinned to its sign-off, once' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_req FROM signoff_request WHERE edition_id = p_edition ORDER BY seq DESC LIMIT 1;
  IF NOT FOUND OR v_req.status <> 'signed'
     OR NOT EXISTS (SELECT 1 FROM signoff_decision d WHERE d.request_id = v_req.id AND d.decision = 'signed')
     OR v_req.members_input_sha256 IS DISTINCT FROM p_members OR v_req.public_input_sha256 IS DISTINCT FROM p_public THEN
    RAISE EXCEPTION 'the issue is not signed off as it is frozen' USING ERRCODE = '55000';
  END IF;
  UPDATE edition SET frozen_members_input_sha256 = p_members, frozen_public_input_sha256 = p_public, signoff_request_id = v_req.id, frozen_at = now()
   WHERE id = p_edition;
  RETURN v_req.id;
END
$fn$;

REVOKE EXECUTE ON FUNCTION edition_freeze_signoff(uuid, bytea, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION edition_freeze_signoff(uuid, bytea, bytea) TO nwfl;

-- 8. Publish.
CREATE FUNCTION edition_publish(p_edition uuid, p_members_file uuid, p_public_file uuid, p_groups text[]) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_ed  edition;
  v_req signoff_request;
  v_job render_job;
  v_copy text;
  v_file uuid;
BEGIN
  IF NOT coalesce('nwfl-admin' = ANY (p_groups) OR 'nwfl-webmaster' = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'the Webmaster or the Admin publishes an issue' USING ERRCODE = '42501';
  END IF;
  PERFORM publication_ledger_lock();
  SELECT * INTO v_ed FROM edition WHERE id = p_edition FOR UPDATE;
  IF NOT FOUND OR v_ed.status <> 'proof' THEN
    RAISE EXCEPTION 'only a frozen issue that is not yet published can be published' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM render_job WHERE edition_id = p_edition AND kind = 'final' AND status = 'queued') THEN
    RAISE EXCEPTION 'a final PDF of the issue is still being made' USING ERRCODE = '55000';
  END IF;
  SELECT * INTO v_req FROM signoff_request WHERE id = v_ed.signoff_request_id AND edition_id = p_edition;
  IF NOT FOUND OR v_req.status <> 'signed'
     OR NOT EXISTS (SELECT 1 FROM signoff_decision d WHERE d.request_id = v_req.id AND d.decision = 'signed')
     OR v_req.members_input_sha256 IS DISTINCT FROM v_ed.frozen_members_input_sha256
     OR v_req.public_input_sha256 IS DISTINCT FROM v_ed.frozen_public_input_sha256 THEN
    RAISE EXCEPTION 'the issue was not frozen under a sign-off' USING ERRCODE = '55000';
  END IF;
  FOREACH v_copy IN ARRAY ARRAY['members', 'public'] LOOP
    v_file := CASE v_copy WHEN 'members' THEN p_members_file ELSE p_public_file END;
    SELECT * INTO v_job FROM render_job WHERE edition_id = p_edition AND kind = 'final' AND audience = v_copy ORDER BY created_at DESC, id DESC LIMIT 1;
    IF NOT FOUND OR v_job.status <> 'done' OR v_job.file_id IS DISTINCT FROM v_file
       OR NOT EXISTS (SELECT 1 FROM render_payload p WHERE p.job_id = v_job.id AND p.pdf IS NOT NULL) THEN
      RAISE EXCEPTION 'the % final PDF is not ready', v_copy USING ERRCODE = '55000';
    END IF;
    PERFORM publication_ledger_record('stored_file', v_file, v_copy, v_job.sha256,
      jsonb_build_object('served', 'final', 'edition', p_edition, 'job', v_job.id, 'input_sha256', encode(v_job.input_sha256, 'hex'), 'request', v_req.id), 0);
  END LOOP;
  UPDATE edition SET status = 'published', public_pdf_file_id = p_public_file, members_pdf_file_id = p_members_file, published_at = now(),
                     updated_at = now()
   WHERE id = p_edition;
  RETURN v_req.id;
END
$fn$;

REVOKE EXECUTE ON FUNCTION edition_publish(uuid, uuid, uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION edition_publish(uuid, uuid, uuid, text[]) TO nwfl;

-- 9. The finish, as 0041's; a final's takes the ledger lock and then its edition's row first (A26 S8), and a final of a
--    PUBLISHED edition re-points (or, refused by the gate, withdraws) that copy's hosted file, with its 0016 rows.
CREATE OR REPLACE FUNCTION render_job_finish(p_job uuid, p_claim uuid, p_pdf bytea, p_pages integer, p_warnings jsonb, p_refusal text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_job render_job;
  v_ed  edition;
  v_sha bytea;
  v_file uuid;
  v_old uuid;
BEGIN
  SELECT * INTO v_job FROM render_job WHERE id = p_job AND claim = p_claim AND status = 'queued';
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_job.kind = 'final' THEN
    PERFORM publication_ledger_lock();
    SELECT * INTO v_ed FROM edition WHERE id = v_job.edition_id FOR UPDATE;
  END IF;
  SELECT * INTO v_job FROM render_job WHERE id = p_job AND claim = p_claim AND status = 'queued' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF (p_pdf IS NULL) = (p_refusal IS NULL) OR (p_pdf IS NULL) <> (p_pages IS NULL) THEN
    RAISE EXCEPTION 'a job ends with a PDF and its pages, or with a refusal' USING ERRCODE = '22023';
  END IF;
  IF p_pdf IS NOT NULL THEN
    v_sha := sha256(p_pdf);
    IF v_job.kind = 'final' THEN
      INSERT INTO stored_file (edition_id, object_key, filename, mime_type, size_bytes, sha256, audience, role)
        SELECT e.id, 'render-final/' || p_job, left(e.slug, 150) || '-' || v_job.audience || '.pdf', 'application/pdf', octet_length(p_pdf), v_sha, v_job.audience, 'primary'
          FROM edition e WHERE e.id = v_job.edition_id
        RETURNING id INTO v_file;
    END IF;
    UPDATE render_job SET status = 'done', pages = p_pages, size_bytes = octet_length(p_pdf), sha256 = v_sha, file_id = v_file,
                          claim = NULL, claimed_until = NULL, finished_at = clock_timestamp() WHERE id = p_job;
  ELSE
    UPDATE render_job SET status = 'refused', refusal = p_refusal, claim = NULL, claimed_until = NULL, finished_at = clock_timestamp() WHERE id = p_job;
  END IF;
  UPDATE render_payload SET pdf = p_pdf, warnings = warnings || coalesce(p_warnings, '[]'::jsonb),
                            input = '{}'::jsonb, image_ids = '{}', images = '{}', quotes = '{}' WHERE job_id = p_job;
  INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id, payload)
    VALUES ('system', 'render', 'edition', v_job.edition_id::text,
            jsonb_build_object('job', p_job, 'kind', v_job.kind, 'audience', v_job.audience, 'pages', p_pages,
                               'size_bytes', octet_length(p_pdf), 'sha256', encode(v_sha, 'hex'), 'refusal', p_refusal)
            || CASE WHEN v_file IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('file', v_file) END);
  -- A26 S8: a final of a published edition. The newest of its copy (by when it was queued) re-points the hosted file;
  -- one the gate refused withdraws it. Each change is an 0016 row: the new file served, the old one no longer.
  IF v_job.kind = 'final' AND v_ed.status = 'published'
     AND NOT EXISTS (SELECT 1 FROM render_job n WHERE n.edition_id = v_job.edition_id AND n.kind = 'final' AND n.audience = v_job.audience
                       AND n.status <> 'refused' AND n.id <> v_job.id AND (n.created_at, n.id) > (v_job.created_at, v_job.id))
     AND (v_file IS NOT NULL OR p_refusal = 'gate') THEN
    v_old := CASE v_job.audience WHEN 'public' THEN v_ed.public_pdf_file_id ELSE v_ed.members_pdf_file_id END;
    IF v_job.audience = 'public' THEN
      UPDATE edition SET public_pdf_file_id = v_file, updated_at = now() WHERE id = v_ed.id;
    ELSE
      UPDATE edition SET members_pdf_file_id = v_file, updated_at = now() WHERE id = v_ed.id;
    END IF;
    IF v_old IS NOT NULL AND v_old IS DISTINCT FROM v_file THEN
      PERFORM publication_ledger_record('stored_file', v_old, v_job.audience, NULL,
        jsonb_build_object('served', 'final', 'edition', v_ed.id, 'replaced_by_job', p_job, 'refusal', p_refusal), 0);
    END IF;
    IF v_file IS NOT NULL THEN
      PERFORM publication_ledger_record('stored_file', v_file, v_job.audience, v_sha,
        jsonb_build_object('served', 'final', 'edition', v_ed.id, 'job', p_job, 'input_sha256', encode(v_job.input_sha256, 'hex')), 0);
    END IF;
  END IF;
  -- A proof (or a sign-off proof) keeps the newest 3 by when they finished; a final only the newest by when it was QUEUED.
  UPDATE render_payload p SET pdf = NULL, input = '{}'::jsonb, image_ids = '{}', images = '{}', quotes = '{}'
    WHERE p.pdf IS NOT NULL AND p.job_id IN (
      SELECT j.id FROM render_job j
       WHERE j.edition_id = v_job.edition_id AND j.audience = v_job.audience AND j.kind = v_job.kind AND j.status = 'done'
       ORDER BY CASE WHEN v_job.kind = 'final' THEN j.created_at ELSE j.finished_at END DESC, j.id DESC
       OFFSET CASE WHEN v_job.kind = 'final' THEN 1 ELSE 3 END);
  RETURN true;
END
$fn$;
SELECT nwfl_worker_grants();

-- 10. The app role's let-go (0041), and fix rounds 1-2 (N-5, RS-1): a 'signoff' proof's bytes also go once its edition
--     is frozen (the sign-off is over), never while it is open. Never a final's.
CREATE OR REPLACE FUNCTION render_job_let_go(p_job uuid, p_now bytea) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF p_now IS NULL OR octet_length(p_now) <> 32 THEN
    RAISE EXCEPTION 'an input hash is 32 bytes' USING ERRCODE = '22023';
  END IF;
  UPDATE render_payload p SET pdf = NULL
    FROM render_job j JOIN edition e ON e.id = j.edition_id
   WHERE p.job_id = p_job AND j.id = p_job AND j.status = 'done' AND p.pdf IS NOT NULL
     AND ((j.kind = 'proof' AND j.input_sha256 <> p_now AND e.status IN ('proof', 'published'))
       OR (j.kind = 'signoff' AND e.status IN ('proof', 'published')));
  RETURN FOUND;
END
$fn$;
