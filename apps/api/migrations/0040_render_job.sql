-- 0040_render_job.sql: NEWS-RENDER R5a (2026-12-02). The Editor's proof of an issue, rendered by the
-- worker through the render sidecar, and the freeze's snapshot of the issue's render input.
--
--   render_job       One render, queued by the API (the Editor's or the Admin's "Build proof") and done by
--                    the worker: its edition, its kind (proof; R5b adds the finals), its audience copy
--                    (members or public), the sha256 of what it renders, its claim and lease (as pdf_regen's), its attempts, and how it
--                    ended: done (pages, size, sha256) or refused (a fixed code). Ids, words, counters,
--                    hashes and times only.
--   render_payload   What a job renders and what it made: the issue-render/1 input the API built through
--                    the audience's lens, the creation time, its pictures, the warnings, and the PDF. The
--                    proof is never a stored_file, so it can never be an edition's public_pdf_file_id; the
--                    API reads it to the Editor and the Admin only (ReadProof), never stored by a browser.
--   edition_snapshot The freeze's issue-render/1 input per audience copy (B2(1)), as the very text whose
--                    sha256 the edition keeps (0039, S11; json, not jsonb, which would reorder it), and its
--                    pins, in the input's order: each printed piece's and standing page's (its item and version
--                    ids; A18), and each event's (its series, occurrence and venue ids, its date, the ids of the
--                    marks already applied to it, and how much of it the copy prints, a fixed word; A21).
--                    Every read of it (the frozen proof now, R5b's finals) obeys the redaction as it is THEN:
--                    each box is built again from its pin or left out, and an event the copy may no longer have
--                    is left out (render/proof.ts, frozen-events.ts): a raw read is never rendered.
--
-- render_job.input_sha256 tells a finished proof of a frozen edition that today's redaction would change
-- (A21.5): the API gives it only while the same build still has that hash.
--
-- The worker reaches these only through three definer functions (claim, input, finish), which
-- nwfl_worker_grants() moves to the worker's role where it exists (0017), as the regeneration
-- functions. render_job_finish writes the result and the one audit row of the render (item 21) in one
-- statement: an audit row that cannot be written refuses the render (nothing is stored, the job stays
-- queued). A job claimed 6 times without finishing (so rendered at most 5 times: the worker's
-- MAX_RENDER_ATTEMPTS) is refused as gave_up by the next claim, with no audit row (no render ended).
-- A job's issue text (its input and pictures) is let go as soon as it ends, done, refused or given up
-- (FIX-R5a-1 S-8, A18); a done job keeps its PDF, and only the newest 3 per copy keep that.
-- render_job_finish takes a claim whose lease ran out as long as no other run took the job over (the
-- claim is still the job's): the render is whole, and refusing it would only render it again (N-3).
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Foreign keys: all NO ACTION (ON DELETE and ON UPDATE). Their checks run with row security off, but
--     their DETAIL holds only uuids, and no key does anything on delete, so no code runs inside a key action.
--   * No trigger, no rule and no domain is added. The CHECKs are table CHECKs (kind, audience, status,
--     counters, sizes, hash lengths, the refusal code, the JSON types). The three definer functions run only when called.
--   * The only non-constant default is created_at DEFAULT now(): it runs in the inserting statement, never
--     inside a key action, and cannot raise. Every other default is a constant; ids come from the API.
--   * render_job holds ids, fixed words, counters, two hashes and times only, so it is NOT_LISTED (no RLS),
--     with that reason (test/migrations/render-job-0040.test.ts). render_payload and edition_snapshot hold
--     the issue's text, so they are LISTED: RLS enabled and forced, with 0037's one policy, so a CHECK's
--     error on them carries no DETAIL for the app role, the worker or the owner.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The jobs.
CREATE TABLE render_job (
  id            uuid        PRIMARY KEY,
  edition_id    uuid        NOT NULL REFERENCES edition (id),
  kind          text        NOT NULL CONSTRAINT render_job_kind CHECK (kind IN ('proof')),
  audience      text        NOT NULL CONSTRAINT render_job_audience CHECK (audience IN ('members', 'public')),
  input_sha256  bytea       NOT NULL CONSTRAINT render_job_input_sha256 CHECK (octet_length(input_sha256) = 32),
  status        text        NOT NULL DEFAULT 'queued' CONSTRAINT render_job_status CHECK (status IN ('queued', 'done', 'refused')),
  claim         uuid,
  claimed_until timestamptz,
  attempts      integer     NOT NULL DEFAULT 0 CONSTRAINT render_job_attempts CHECK (attempts BETWEEN 0 AND 100),
  pages         integer     CONSTRAINT render_job_pages CHECK (pages BETWEEN 1 AND 100000),
  size_bytes    integer     CONSTRAINT render_job_size CHECK (size_bytes BETWEEN 1 AND 20971520),
  sha256        bytea       CONSTRAINT render_job_sha256 CHECK (octet_length(sha256) = 32),
  refusal       text        CONSTRAINT render_job_refusal
                            CHECK (refusal IN ('input', 'timeout', 'output', 'limit', 'typst', 'aborted', 'unavailable', 'root', 'gave_up', 'unreadable')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CONSTRAINT render_job_claim_whole CHECK (num_nulls(claim, claimed_until) IN (0, 2)),
  CONSTRAINT render_job_done_whole CHECK ((status = 'done') = (pages IS NOT NULL AND size_bytes IS NOT NULL AND sha256 IS NOT NULL)),
  CONSTRAINT render_job_refused_has_code CHECK ((status = 'refused') = (refusal IS NOT NULL)),
  CONSTRAINT render_job_finished_when_over CHECK ((status = 'queued') = (finished_at IS NULL))
);
CREATE INDEX render_job_queued ON render_job (created_at) WHERE status = 'queued';
CREATE INDEX render_job_of_edition ON render_job (edition_id, audience, created_at);

-- 2. What a job renders and what it made.
CREATE TABLE render_payload (
  job_id           uuid    PRIMARY KEY REFERENCES render_job (id),
  input            jsonb   NOT NULL CONSTRAINT render_payload_input CHECK (jsonb_typeof(input) = 'object'),
  creation_seconds bigint  NOT NULL CONSTRAINT render_payload_creation CHECK (creation_seconds >= 0),
  image_ids        uuid[]  NOT NULL DEFAULT '{}',
  images           bytea[] NOT NULL DEFAULT '{}',
  warnings         jsonb   NOT NULL DEFAULT '[]' CONSTRAINT render_payload_warnings CHECK (jsonb_typeof(warnings) = 'array'),
  pdf              bytea   CONSTRAINT render_payload_pdf CHECK (octet_length(pdf) BETWEEN 1 AND 20971520),
  CONSTRAINT render_payload_images_paired CHECK (cardinality(image_ids) = cardinality(images) AND cardinality(images) <= 64)
);
ALTER TABLE render_payload ALTER COLUMN pdf SET STORAGE EXTERNAL;

-- 3. The freeze's render input, per audience copy.
CREATE TABLE edition_snapshot (
  edition_id   uuid        NOT NULL REFERENCES edition (id),
  audience     text        NOT NULL CONSTRAINT edition_snapshot_audience CHECK (audience IN ('members', 'public')),
  input        json        NOT NULL CONSTRAINT edition_snapshot_input CHECK (json_typeof(input) = 'object'),
  input_sha256 bytea       NOT NULL CONSTRAINT edition_snapshot_sha256 CHECK (octet_length(input_sha256) = 32),
  pins         jsonb       NOT NULL CONSTRAINT edition_snapshot_pins CHECK (jsonb_typeof(pins) = 'object'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (edition_id, audience)
);

-- The app role queues a job and its payload, reads them back, and writes a snapshot once; it changes
-- none of them afterwards (only the definer functions finish a job).
REVOKE ALL ON render_job, render_payload, edition_snapshot FROM nwfl;
GRANT SELECT, INSERT (id, edition_id, kind, audience, input_sha256) ON render_job TO nwfl;
GRANT INSERT (job_id, input, creation_seconds, image_ids, images, warnings) ON render_payload TO nwfl;
GRANT SELECT (job_id, warnings, pdf) ON render_payload TO nwfl;
GRANT SELECT, INSERT ON edition_snapshot TO nwfl;

-- 0037's row security on the two tables that hold the issue's text.
ALTER TABLE render_payload ENABLE ROW LEVEL SECURITY;
ALTER TABLE render_payload FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON render_payload AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
ALTER TABLE edition_snapshot ENABLE ROW LEVEL SECURITY;
ALTER TABLE edition_snapshot FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON edition_snapshot AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- 4. The worker's three functions. A claim leases the oldest queued job no live lease holds and counts the
--    attempt; first, a queued job claimed 6 times without finishing (a worker that died, an audit write
--    refused each time) is refused as gave_up, unleased, so retries end.
CREATE FUNCTION render_job_claim(p_lease_seconds integer) RETURNS TABLE (job_id uuid, claim uuid, attempts integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'a lease is 1 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  WITH gone AS (
    UPDATE render_job j SET status = 'refused', refusal = 'gave_up', claim = NULL, claimed_until = NULL, finished_at = clock_timestamp()
      WHERE j.status = 'queued' AND j.attempts >= 6 AND (j.claimed_until IS NULL OR j.claimed_until < clock_timestamp())
      RETURNING j.id)
  UPDATE render_payload p SET input = '{}'::jsonb, image_ids = '{}', images = '{}' FROM gone WHERE p.job_id = gone.id;
  RETURN QUERY
    WITH next AS (
      SELECT r.id FROM render_job r
       WHERE r.status = 'queued' AND (r.claimed_until IS NULL OR r.claimed_until < clock_timestamp())
       ORDER BY r.created_at, r.id LIMIT 1 FOR UPDATE SKIP LOCKED)
    UPDATE render_job r SET claim = gen_random_uuid(), claimed_until = clock_timestamp() + make_interval(secs => p_lease_seconds),
                            attempts = r.attempts + 1
      FROM next WHERE r.id = next.id
      RETURNING r.id, r.claim, r.attempts;
END
$fn$;

-- The input of a job its caller holds the live lease on.
CREATE FUNCTION render_job_input(p_job uuid, p_claim uuid)
  RETURNS TABLE (input jsonb, creation_seconds bigint, image_ids uuid[], images bytea[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM render_job j WHERE j.id = p_job AND j.claim = p_claim AND j.status = 'queued' AND j.claimed_until >= clock_timestamp()) THEN
    RAISE EXCEPTION 'the job is not held under this claim' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT p.input, p.creation_seconds, p.image_ids, p.images FROM render_payload p WHERE p.job_id = p_job;
END
$fn$;

-- Ends a job its caller holds: done with the PDF and its page count, or refused with a code; its warnings
-- are added to the payload's. In the same statement, the render's one audit row (item 21): the edition,
-- the audience, the pages, the size and the sha256, never any text. Returns false when the claim is not
-- the job's (another run holds it, or it is over). Keeps the newest 3 proofs' bytes per edition and
-- audience; older ones keep their job row, warnings and audit row, and lose their PDF.
CREATE FUNCTION render_job_finish(p_job uuid, p_claim uuid, p_pdf bytea, p_pages integer, p_warnings jsonb, p_refusal text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_job render_job;
  v_sha bytea;
BEGIN
  SELECT * INTO v_job FROM render_job WHERE id = p_job AND claim = p_claim AND status = 'queued' FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF (p_pdf IS NULL) = (p_refusal IS NULL) OR (p_pdf IS NULL) <> (p_pages IS NULL) THEN
    RAISE EXCEPTION 'a job ends with a PDF and its pages, or with a refusal' USING ERRCODE = '22023';
  END IF;
  IF p_pdf IS NOT NULL THEN
    v_sha := sha256(p_pdf);
    UPDATE render_job SET status = 'done', pages = p_pages, size_bytes = octet_length(p_pdf), sha256 = v_sha,
                          claim = NULL, claimed_until = NULL, finished_at = clock_timestamp() WHERE id = p_job;
  ELSE
    UPDATE render_job SET status = 'refused', refusal = p_refusal, claim = NULL, claimed_until = NULL, finished_at = clock_timestamp() WHERE id = p_job;
  END IF;
  UPDATE render_payload SET pdf = p_pdf, warnings = warnings || coalesce(p_warnings, '[]'::jsonb),
                            input = '{}'::jsonb, image_ids = '{}', images = '{}' WHERE job_id = p_job;
  INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id, payload)
    VALUES ('system', 'render', 'edition', v_job.edition_id::text,
            jsonb_build_object('job', p_job, 'kind', v_job.kind, 'audience', v_job.audience, 'pages', p_pages,
                               'size_bytes', octet_length(p_pdf), 'sha256', encode(v_sha, 'hex'), 'refusal', p_refusal));
  UPDATE render_payload p SET pdf = NULL, input = '{}'::jsonb, image_ids = '{}', images = '{}'
    WHERE p.pdf IS NOT NULL AND p.job_id IN (
      SELECT j.id FROM render_job j
       WHERE j.edition_id = v_job.edition_id AND j.audience = v_job.audience AND j.kind = v_job.kind AND j.status = 'done'
       ORDER BY j.finished_at DESC, j.id DESC OFFSET 3);
  RETURN true;
END
$fn$;

REVOKE EXECUTE ON FUNCTION render_job_claim(integer), render_job_input(uuid, uuid),
  render_job_finish(uuid, uuid, bytea, integer, jsonb, text) FROM PUBLIC;
-- The app role runs the job until the worker role exists (0017); nwfl_worker_grants() moves it.
GRANT EXECUTE ON FUNCTION render_job_claim(integer), render_job_input(uuid, uuid),
  render_job_finish(uuid, uuid, bytea, integer, jsonb, text) TO nwfl;

-- 0034's function, with the render job's three: the worker's alone once the role exists.
CREATE OR REPLACE FUNCTION nwfl_worker_grants() RETURNS boolean
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nwfl_worker') THEN
    RAISE NOTICE 'role nwfl_worker does not exist: the app role keeps the regeneration path; run SELECT nwfl_worker_grants() once it exists';
    RETURN false;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO nwfl_worker', current_database());
  GRANT USAGE ON SCHEMA public TO nwfl_worker;
  -- inputsFor, renderFile and pdf_file_items (an invoker function).
  GRANT SELECT (id, audience, sha256, version_id, edition_id) ON stored_file TO nwfl_worker;
  GRANT SELECT (file_id) ON pdf_original TO nwfl_worker;
  GRANT SELECT (file_id, input_hash, status, bytes) ON pdf_copy TO nwfl_worker;
  GRANT SELECT (tenant_id, audience, category, action) ON redaction_policy TO nwfl_worker;
  GRANT SELECT (id, tenant_id, status, content_item_id, quote, category) ON redaction_mark TO nwfl_worker;
  GRANT SELECT (id, item_id) ON content_version TO nwfl_worker;
  GRANT SELECT (edition_id, item_id) ON edition_item TO nwfl_worker;
  -- inputsFor's links (LINKS L3): the active ones, as of a time.
  GRANT SELECT (id, file_id, page, rect, url, host, created_at) ON pdf_link TO nwfl_worker;
  GRANT SELECT (id, link_id, status, at) ON pdf_link_status TO nwfl_worker;
  GRANT EXECUTE ON FUNCTION pdf_regen_claim(integer), pdf_regen_original(uuid, uuid),
    pdf_copy_put(uuid, uuid, bytea, text, bytea, text, text[]), pdf_regen_finish(uuid, uuid, bytea[]), pdf_file_items(uuid),
    publication_ledger_lock(), publication_ledger_record_file(uuid, uuid, text, bytea, jsonb, integer),
    pdf_regen_request_files(uuid[]), search_page_put(uuid, text, bytea, integer, text[], text[]),
    search_page_lacking(integer), search_page_sweep(),
    render_job_claim(integer), render_job_input(uuid, uuid), render_job_finish(uuid, uuid, bytea, integer, jsonb, text) TO nwfl_worker;
  REVOKE EXECUTE ON FUNCTION publication_ledger_record(text, uuid, text, bytea, jsonb, integer),
    search_item_put(uuid, text, bytea, text, text) FROM nwfl_worker;
  REVOKE EXECUTE ON FUNCTION pdf_regen_claim(integer), pdf_regen_original(uuid, uuid),
    pdf_copy_put(uuid, uuid, bytea, text, bytea, text, text[]), pdf_regen_finish(uuid, uuid, bytea[]),
    publication_ledger_original(bigint, text, text[], text),
    publication_ledger_record_file(uuid, uuid, text, bytea, jsonb, integer),
    pdf_regen_request_files(uuid[]), search_page_put(uuid, text, bytea, integer, text[], text[]),
    search_page_lacking(integer), search_page_sweep(),
    render_job_claim(integer), render_job_input(uuid, uuid), render_job_finish(uuid, uuid, bytea, integer, jsonb, text) FROM nwfl;
  RETURN true;
END
$fn$;

SELECT nwfl_worker_grants();
