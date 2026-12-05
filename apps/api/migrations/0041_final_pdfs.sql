-- 0041_final_pdfs.sql: NEWS-RENDER R5b-1 (2026-12-05). The stored final PDFs of a frozen edition: one for the
-- members copy and one for the public copy, rendered by the worker from the freeze's snapshot as the redaction is
-- now (A18, A21), and kept until a newer one of the same copy is made.
--
-- No new table. A final is a render_job of kind 'final' (0040), its bytes in render_payload.pdf (LISTED: RLS
-- enabled and forced, 0037's one policy). Each DONE final is also a stored_file of its edition (A25): audience
-- members or public, role primary, its size and sha256, object_key 'render-final/<job id>' (where its bytes are),
-- named on its job (render_job.file_id), so that R5b-2's Publish can point edition.public_pdf_file_id at it (0007's
-- key needs a stored_file of that edition and audience public) and its ledger can name it. The file has no
-- pdf_original, so ReadFile (pdf/store.ts inputsFor) never serves it and the regeneration job never takes it.
-- Nothing in this file writes edition.public_pdf_file_id: R5b-2's Publish does, from the stored public final.
--
--   render_job.file_id  the stored_file a done final is (NULL for a proof and for any job not done). Ids only. Its
--                       name is the edition's slug (its first 150 characters) and the copy, within stored_file's
--                       200-character filename CHECK for any slug the slug CHECK allows.
--   render_job.asked    a final the Editor or the Admin asked for again (fix round 1, B-3); a constant default false.
--   render_job.kind     'proof' or 'final'.
--   render_job.refusal  gains 'gate' (the PDF gate refused the final: it printed what the copy withholds, or could not
--                       be read; no final of that copy is stored) and 'superseded' (a newer job of the same edition,
--                       kind and copy, built from another input, replaced it before it was rendered: A23 N-3).
--   render_payload.quotes  what the copy must not print (the members-only text and the marked passages the API
--                       found for it), for the worker's gate run on the final. Queued by the API, read by the worker
--                       only under its claim (render_job_input), never read back by the API, let go when the job ends.
--
-- The worker's three functions are replaced with the same arguments: the claim first refuses superseded jobs; the
-- input also gives the job's kind, copy and quotes (so render_job_input is dropped and made again: its result has
-- three more columns, its grants are given again, and nwfl_worker_grants() moves it to the worker as before); the
-- finish keeps the bytes of the newest final per edition and copy by when it was QUEUED (a stale final finishing
-- last never takes a newer one's place), a proof the newest 3 as before.
-- render_job_let_go is new and the APP role's: it lets go the bytes of a done PROOF of a FROZEN edition whose input
-- hash is not the one the API computed now (an out-of-date proof: A23 N-4). It can only clear bytes, never write
-- them, never an open edition's, and never a final's (fix round 1, B-2): a withheld final keeps its bytes, never
-- served, until the worker's finish stores a newer final of its copy.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Foreign keys: one added, render_job.file_id -> stored_file (id), NO ACTION (ON DELETE and ON UPDATE), like
--     every other key of render_job and render_payload. Its check runs with row security off, but its DETAIL holds
--     only uuids, and it does nothing on delete, so no code runs inside a key action.
--   * No trigger, no rule and no domain is added. The CHECKs are table CHECKs (kind, refusal, the quotes' count, a
--     file only on a done final), replaced or added in place. A final's stored_file row is inserted by
--     render_job_finish (a definer); stored_file's own triggers (0011, 0029) look only at a version's files, so they
--     run and pass for an edition's file. stored_file is LISTED (0037), so a CHECK there carries no DETAIL either.
--   * No new table; render_payload stays LISTED (RLS enabled and forced), so a CHECK's error on its new column
--     carries no DETAIL for the app role, the worker or the owner. render_job stays NOT_LISTED (ids, fixed words,
--     counters, hashes and times).
--   * The only defaults added are constants ('{}' for quotes, false for asked); no non-constant default is added.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The kinds and the refusal codes.
ALTER TABLE render_job DROP CONSTRAINT render_job_kind;
ALTER TABLE render_job ADD CONSTRAINT render_job_kind CHECK (kind IN ('proof', 'final'));
ALTER TABLE render_job DROP CONSTRAINT render_job_refusal;
ALTER TABLE render_job ADD CONSTRAINT render_job_refusal
  CHECK (refusal IN ('input', 'timeout', 'output', 'limit', 'typst', 'aborted', 'unavailable', 'root', 'gave_up', 'unreadable', 'gate', 'superseded'));

-- 2. The stored_file a done final is (A25).
ALTER TABLE render_job ADD COLUMN file_id uuid REFERENCES stored_file (id);
ALTER TABLE render_job ADD CONSTRAINT render_job_file_once UNIQUE (file_id);
ALTER TABLE render_job ADD CONSTRAINT render_job_file_is_final CHECK (file_id IS NULL OR (kind = 'final' AND status = 'done'));
-- Fix round 1 (B-3): a final the Editor or the Admin asked for again (RemakeFinals): the keeper's cap of 3 jobs per
-- copy and input counts from the newest asked one.
ALTER TABLE render_job ADD COLUMN asked boolean NOT NULL DEFAULT false;
GRANT INSERT (asked) ON render_job TO nwfl;

-- 3. The gate's quotes, queued with the job (the app role writes them and never reads them back).
ALTER TABLE render_payload ADD COLUMN quotes text[] NOT NULL DEFAULT '{}'
  CONSTRAINT render_payload_quotes CHECK (cardinality(quotes) <= 4096);
GRANT INSERT (quotes) ON render_payload TO nwfl;

-- 4. The claim: first, as before, a job claimed 6 times without finishing is refused gave_up; then a queued job that
--    no live lease holds and that a newer queued job of the same edition, kind and copy, built from another input,
--    replaces is refused superseded (A23 N-3: a proof or a final a mark made stale is never rendered). Neither writes
--    an audit row (no render ended). Then the oldest queued job no live lease holds is leased, as before.
CREATE OR REPLACE FUNCTION render_job_claim(p_lease_seconds integer) RETURNS TABLE (job_id uuid, claim uuid, attempts integer)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'a lease is 1 to 3600 seconds' USING ERRCODE = '22023';
  END IF;
  WITH gone AS (
    UPDATE render_job j SET status = 'refused', refusal = 'gave_up', claim = NULL, claimed_until = NULL, finished_at = clock_timestamp()
      WHERE j.status = 'queued' AND j.attempts >= 6 AND (j.claimed_until IS NULL OR j.claimed_until < clock_timestamp())
      RETURNING j.id)
  UPDATE render_payload p SET input = '{}'::jsonb, image_ids = '{}', images = '{}', quotes = '{}' FROM gone WHERE p.job_id = gone.id;
  WITH replaced AS (
    UPDATE render_job j SET status = 'refused', refusal = 'superseded', claim = NULL, claimed_until = NULL, finished_at = clock_timestamp()
      WHERE j.status = 'queued' AND (j.claimed_until IS NULL OR j.claimed_until < clock_timestamp())
        AND EXISTS (SELECT 1 FROM render_job n
                     WHERE n.edition_id = j.edition_id AND n.kind = j.kind AND n.audience = j.audience AND n.status = 'queued'
                       AND n.input_sha256 <> j.input_sha256 AND (n.created_at, n.id) > (j.created_at, j.id))
      RETURNING j.id)
  UPDATE render_payload p SET input = '{}'::jsonb, image_ids = '{}', images = '{}', quotes = '{}' FROM replaced WHERE p.job_id = replaced.id;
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

-- 5. The input of a job its caller holds the live lease on, with its kind, its copy and its gate quotes.
DROP FUNCTION render_job_input(uuid, uuid);
CREATE FUNCTION render_job_input(p_job uuid, p_claim uuid)
  RETURNS TABLE (input jsonb, creation_seconds bigint, image_ids uuid[], images bytea[], kind text, audience text, quotes text[])
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM render_job j WHERE j.id = p_job AND j.claim = p_claim AND j.status = 'queued' AND j.claimed_until >= clock_timestamp()) THEN
    RAISE EXCEPTION 'the job is not held under this claim' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT p.input, p.creation_seconds, p.image_ids, p.images, j.kind, j.audience, p.quotes
    FROM render_payload p JOIN render_job j ON j.id = p.job_id WHERE p.job_id = p_job;
END
$fn$;

-- 6. The finish, as 0040's, with the quotes let go too; a final keeps the bytes of the newest queued done one per
--    edition and copy only (the one before it was made from what the copy printed then), a proof the newest 3. A done final
--    becomes a stored_file of its edition (A25), named on its job and in its audit row.
CREATE OR REPLACE FUNCTION render_job_finish(p_job uuid, p_claim uuid, p_pdf bytea, p_pages integer, p_warnings jsonb, p_refusal text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_job render_job;
  v_sha bytea;
  v_file uuid;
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
  -- A proof keeps the newest 3 by when they finished; a final only the newest by when it was QUEUED (fix round 1,
  -- B-2, N-2): an older final that finishes after a newer one is stored never takes its place.
  UPDATE render_payload p SET pdf = NULL, input = '{}'::jsonb, image_ids = '{}', images = '{}', quotes = '{}'
    WHERE p.pdf IS NOT NULL AND p.job_id IN (
      SELECT j.id FROM render_job j
       WHERE j.edition_id = v_job.edition_id AND j.audience = v_job.audience AND j.kind = v_job.kind AND j.status = 'done'
       ORDER BY CASE WHEN v_job.kind = 'final' THEN j.created_at ELSE j.finished_at END DESC, j.id DESC
       OFFSET CASE WHEN v_job.kind = 'final' THEN 1 ELSE 3 END);
  RETURN true;
END
$fn$;

-- 7. The app role's let-go (A23 N-4): the bytes of a done PROOF of a frozen edition that today's redaction would no
--    longer render as they are (its input hash is not p_now, the one the API computed now). Returns whether bytes
--    were let go. Only ever clears, and never a final (fix round 1, B-2): a final's bytes go only when the worker's
--    finish stores a newer final of its copy; until then a withheld final is kept and never served.
CREATE FUNCTION render_job_let_go(p_job uuid, p_now bytea) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF p_now IS NULL OR octet_length(p_now) <> 32 THEN
    RAISE EXCEPTION 'an input hash is 32 bytes' USING ERRCODE = '22023';
  END IF;
  UPDATE render_payload p SET pdf = NULL
    FROM render_job j JOIN edition e ON e.id = j.edition_id
   WHERE p.job_id = p_job AND j.id = p_job AND j.kind = 'proof' AND j.status = 'done' AND p.pdf IS NOT NULL
     AND j.input_sha256 <> p_now AND e.status IN ('proof', 'published');
  RETURN FOUND;
END
$fn$;

REVOKE EXECUTE ON FUNCTION render_job_input(uuid, uuid), render_job_let_go(uuid, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION render_job_let_go(uuid, bytea) TO nwfl;
-- The app role runs the job until the worker role exists (0017); nwfl_worker_grants() moves it, as 0040's.
GRANT EXECUTE ON FUNCTION render_job_input(uuid, uuid) TO nwfl;
SELECT nwfl_worker_grants();
