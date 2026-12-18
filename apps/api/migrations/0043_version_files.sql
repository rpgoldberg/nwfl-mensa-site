-- 0043_version_files.sql: a version made from the one that is live keeps that version's files
-- (PUBLISH-TRUTH P8).
--
-- Restoring a piece that was taken down, or editing one, makes a new version (workflow.ts
-- newVersion). Files belong to a version, so the new one had none, and a piece put back on the site
-- came back without its PDFs. A version's files are frozen once it is approved (0010, 0011, 0029),
-- so they cannot be moved: the new version gets its own rows, with the same bytes.
--
-- Why in the database: the app role may not read an original's bytes (0015), nor write an approved
-- link (0024, the loader's alone) or the anchor that ties a privacy mark to a file (0020), and
-- without its anchors the read rule hides the whole piece. version_files_carry is the one way, and
-- the caller gives it nothing but the two versions and who they are: the bytes, the audience, the
-- links and the anchors all come from the source's own rows.
--
-- It refuses (42501, or 22023 and 55000) unless:
--   * the caller holds the seat of the item's office, or is the Admin: the rule Restore and Save
--     have (auth/roles.ts requireOffice). The groups are this chapter's, as the gate passes them
--     (groups.ts): another chapter's are dropped there, and are no nwfl- group here;
--   * source and target are versions of ONE item, the source its live version (the one being
--     restored or revised), and the target its working draft, written by the caller, with no file.
--     Content rows name no chapter: the schema is this one's alone (0012). A privacy mark does, and
--     an item marked under another is refused;
--   * as many anchors are written as the source's files had. All of it is one statement of the
--     caller's transaction: anything refused leaves no version, file, link or anchor behind.
--
-- What is copied, by kind of file: every file's row (name, type, size, sha256, audience, role, public
-- copy). A PDF's bytes too (pdf_original, byte for byte: the new row's sha256 is the source's), its
-- anchors and its links. A picture or any other non-PDF file: its row only, with no bytes, because no
-- table stores such bytes yet (production prints pictures from NO_PICTURE_STORE). The picture store
-- (item 24) must carry them; test/migrations/version-files-0043.test.ts fails until it does.
--
-- A carried link gets an id of its own, as a link is one file's (0024), with the approval it came
-- under, and its latest status: one turned off stays off. A carried PDF is queued for its copies, so
-- they are ready when the piece is published. Until then nothing reads it: a file is served only for
-- its item's live version.
--
-- Nothing existing changes: no table, column, constraint, default, policy, grant or trigger; one
-- function is added, SECURITY DEFINER with a fixed search_path, EXECUTE revoked from PUBLIC and
-- granted to the app role. An api from before this file never calls it.

CREATE FUNCTION version_files_carry(p_from uuid, p_to uuid, p_sub text, p_groups text[], p_trace text)
  RETURNS TABLE (source_file uuid, carried_file uuid)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_item    content_item;
  v_office  text;
  v_old     uuid[];
  v_new     uuid[];
  v_links   text[];
  v_linked  text[];
  v_expect  integer;
  v_anchors integer;
BEGIN
  IF coalesce(p_sub, '') = '' THEN
    RAISE EXCEPTION 'carrying a version''s files needs who does it' USING ERRCODE = '42501';
  END IF;
  -- The item's lock, as a publish, a withdrawal and a restore take it: its live and working versions stand still.
  SELECT i.* INTO v_item FROM content_item i JOIN content_version v ON v.item_id = i.id WHERE v.id = p_to FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such version' USING ERRCODE = '22023';
  END IF;
  SELECT o.slug INTO v_office FROM office o WHERE o.id = v_item.office_id;
  IF NOT coalesce('nwfl-admin' = ANY (p_groups) OR 'nwfl-office-' || v_office = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'only the item''s office or the Admin carries its files' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR v_item.live_version_id IS DISTINCT FROM p_from THEN
    RAISE EXCEPTION 'files are carried from the item''s own live version' USING ERRCODE = '22023';
  END IF;
  IF v_item.working_version_id IS DISTINCT FROM p_to
     OR NOT EXISTS (SELECT 1 FROM content_version WHERE id = p_to AND status = 'draft' AND created_by_sub = p_sub) THEN
    RAISE EXCEPTION 'files are carried to the item''s working draft, by who made it' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM stored_file WHERE version_id = p_to) THEN
    RAISE EXCEPTION 'a version''s files are carried once' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM redaction_mark WHERE content_item_id = v_item.id AND tenant_id <> 'nwflorida') THEN
    RAISE EXCEPTION 'the item is another chapter''s' USING ERRCODE = '42501';
  END IF;

  v_old := ARRAY(SELECT f.id FROM stored_file f WHERE f.version_id = p_from ORDER BY f.id);
  IF cardinality(v_old) = 0 THEN
    RETURN;
  END IF;
  v_new := ARRAY(SELECT gen_random_uuid() FROM unnest(v_old));

  INSERT INTO stored_file (id, version_id, object_key, filename, mime_type, size_bytes, sha256, audience, role, public_copy_of)
    SELECT c.new, p_to, 'carried/' || c.new, f.filename, f.mime_type, f.size_bytes, f.sha256, f.audience, f.role,
           coalesce(t.new, f.public_copy_of)
      FROM unnest(v_old, v_new) AS c(old, new)
      JOIN stored_file f ON f.id = c.old
      LEFT JOIN unnest(v_old, v_new) AS t(old, new) ON t.old = f.public_copy_of;
  INSERT INTO pdf_original (file_id, bytes, stored_by_sub)
    SELECT c.new, o.bytes, o.stored_by_sub FROM unnest(v_old, v_new) AS c(old, new) JOIN pdf_original o ON o.file_id = c.old;
  PERFORM pdf_regen_request(v_new);

  -- The anchors, every one, or nothing at all.
  SELECT count(*) INTO v_expect FROM redaction_mark_anchor WHERE file_id = ANY (v_old);
  INSERT INTO redaction_mark_anchor (tenant_id, mark_id, file_id)
    SELECT a.tenant_id, a.mark_id, c.new FROM unnest(v_old, v_new) AS c(old, new) JOIN redaction_mark_anchor a ON a.file_id = c.old;
  SELECT count(*) INTO v_anchors FROM redaction_mark_anchor WHERE file_id = ANY (v_new);
  IF v_anchors <> v_expect THEN
    RAISE EXCEPTION 'a privacy mark was not carried with its file' USING ERRCODE = '55000';
  END IF;

  -- The approved links, each under a random id of the kind the checker mints: 26 base32 characters (130 bits; two
  -- random uuids hold 244).
  SELECT coalesce(array_agg(l.id), '{}'), coalesce(array_agg(l.minted), '{}') INTO v_links, v_linked
    FROM (SELECT k.id, (SELECT string_agg(substr('abcdefghijklmnopqrstuvwxyz234567', 1 + get_byte(k.random, n) % 32, 1), '' ORDER BY n)
                          FROM generate_series(0, 25) AS n) AS minted
            FROM (SELECT id, sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())) AS random
                    FROM pdf_link WHERE file_id = ANY (v_old) OFFSET 0) k) l;
  INSERT INTO pdf_link (id, file_id, page, rect, url, host, kind, confirm, approval_reference, links_sha256, created_by_sub)
    SELECT m.new, c.new, l.page, l.rect, l.url, l.host, l.kind, l.confirm, l.approval_reference, l.links_sha256, l.created_by_sub
      FROM unnest(v_links, v_linked) AS m(old, new) JOIN pdf_link l ON l.id = m.old JOIN unnest(v_old, v_new) AS c(old, new) ON c.old = l.file_id;
  INSERT INTO pdf_link_status (link_id, status, reason, by_sub)
    SELECT m.new, s.status, s.reason, s.by_sub
      FROM unnest(v_links, v_linked) AS m(old, new)
     CROSS JOIN LATERAL (SELECT status, reason, by_sub FROM pdf_link_status WHERE link_id = m.old ORDER BY at DESC, id DESC LIMIT 1) s;

  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'version_files_carry', 'content_version', p_to::text, NULL, 'draft',
    jsonb_build_object('from_version', p_from, 'files', cardinality(v_new), 'anchors', v_anchors, 'links', cardinality(v_linked)));
  RETURN QUERY SELECT c.old, c.new FROM unnest(v_old, v_new) AS c(old, new);
END
$fn$;
REVOKE EXECUTE ON FUNCTION version_files_carry(uuid, uuid, text, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION version_files_carry(uuid, uuid, text, text[], text) TO nwfl;
