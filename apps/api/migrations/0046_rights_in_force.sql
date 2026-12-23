-- 0046_rights_in_force.sql: what a person may do comes from the groups they hold now.
--
-- 1. Marks and stored PDFs. Who may add them:
--      redaction_mark_add        an officer; or, on a content item, a holder of that item's office;
--      redaction_mark_add_file   the same, or the issue loader on an item it wrote;
--      pdf_original_put          an officer, or the issue loader for a version it wrote.
--    The issue loader is a command, not a person: no token may name a system: subject (src/auth/caller.ts).
--
-- 2. audit_event_signoff_refused: an index for counting one person's refused sign-offs of the last hour (src/audit/audit.ts).
--
-- 3. The redaction policy. redaction_propose and redaction_approve take an officer (nwfl-officers) and no one else, never
--    a caller named system:. A change the group has decided, made by an operator
--    and not by an officer on the site, has a function of its own:
--      redaction_system_change(tenant, audience, category, action, decision, reason)
--    It is run by the migrator (nwfl_migrator), which owns it; no other role may execute it: not the app role, not the
--    worker. It is not SECURITY DEFINER, so it lends no rights to whoever runs it. The change is recorded as proposed by
--    system:<decision>, with a 'system' audit row that keeps the reason. It opens nothing further to the public by itself:
--    under the two-person rule such a change waits for an officer's approval, as any other (0013, 0023).
--    How to make one: README, "A change of the redaction policy by decision".
--
-- As in 0013, the groups are what the API passes from the verified token; the database applies the same rule.
--
-- F3 (row security, 0037):
--   * No table, column, constraint, default, policy, trigger or rule is added or changed, so every listed table keeps FORCE
--     ROW LEVEL SECURITY and its one policy, and there is no new foreign key and no new code inside a key action. The one
--     index is not unique: it can refuse no row, so it can put no value in an error.
--   * The functions keep their owner (the migrator), so under FORCE an error inside one still carries no DETAIL. Their own
--     messages are fixed words: no subject, group, quote, decision, reason or id.
--   * redaction_system_change writes audit_event and redaction_change as the migrator, which FORCE holds to the policies too.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. Who marks: an officer anything; a holder of the item's office that item (p_item NULL: an event, the officers' alone).
CREATE FUNCTION redaction_mark_allowed(p_item uuid, p_groups text[]) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT coalesce('nwfl-officers' = ANY (p_groups), false)
      OR EXISTS (SELECT 1 FROM content_item i JOIN office o ON o.id = i.office_id
                  WHERE i.id = p_item AND 'nwfl-office-' || o.slug = ANY (p_groups))
$fn$;
REVOKE EXECUTE ON FUNCTION redaction_mark_allowed(uuid, text[]) FROM PUBLIC;

-- 0020's body, with redaction_mark_allowed. CREATE OR REPLACE keeps the owner and the grants, here and below.
CREATE OR REPLACE FUNCTION redaction_mark_add(p_kind text, p_subject uuid, p_field text, p_quote text, p_category text,
                                              p_sub text, p_groups text[], p_trace text) RETURNS redaction_mark
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_mark redaction_mark;
BEGIN
  IF coalesce(p_sub, '') = '' THEN
    RAISE EXCEPTION 'a redaction mark needs who made it' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('content_item', 'event_series', 'event_occurrence') THEN
    RAISE EXCEPTION 'a mark is on a content item, a series or an occurrence' USING ERRCODE = '22023';
  END IF;
  IF p_field = 'file' THEN
    RAISE EXCEPTION 'a file mark is added by redaction_mark_add_file, with the files its quote is found in' USING ERRCODE = '22023';
  END IF;
  IF NOT redaction_mark_allowed(CASE WHEN p_kind = 'content_item' THEN p_subject END, p_groups) THEN
    RAISE EXCEPTION 'an officer, or a holder of the item''s office, marks it' USING ERRCODE = '42501';
  END IF;
  INSERT INTO redaction_mark (content_item_id, series_id, occurrence_id, field, quote, category, created_by_sub)
    VALUES (CASE WHEN p_kind = 'content_item' THEN p_subject END,
            CASE WHEN p_kind = 'event_series' THEN p_subject END,
            CASE WHEN p_kind = 'event_occurrence' THEN p_subject END,
            p_field, p_quote, p_category, p_sub)
    RETURNING * INTO v_mark;
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'redaction_mark_add', 'redaction_mark', v_mark.id::text, NULL, 'active',
    jsonb_build_object('subject_kind', p_kind, 'subject_id', p_subject, 'field', p_field, 'category', p_category));
  RETURN v_mark;
END
$fn$;

-- 0020's body, with redaction_mark_allowed.
CREATE OR REPLACE FUNCTION redaction_mark_add_file(p_subject uuid, p_quote text, p_category text, p_files uuid[],
                                        p_sub text, p_groups text[], p_trace text) RETURNS redaction_mark
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_mark  redaction_mark;
  v_files uuid[];
BEGIN
  IF coalesce(p_sub, '') = '' THEN
    RAISE EXCEPTION 'a redaction mark needs who made it' USING ERRCODE = '42501';
  END IF;
  IF NOT redaction_mark_allowed(p_subject, p_groups)
     AND NOT (p_sub = 'system:issue-loader'
              AND EXISTS (SELECT 1 FROM content_version WHERE item_id = p_subject AND created_by_sub = p_sub)) THEN
    RAISE EXCEPTION 'an officer, or a holder of the item''s office, marks it' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM content_version v
                   JOIN stored_file f ON f.version_id = v.id
                   JOIN pdf_original o ON o.file_id = f.id
                  WHERE v.item_id = p_subject AND f.mime_type = 'application/pdf') THEN
    RAISE EXCEPTION 'a file mark is on an item with a stored PDF' USING ERRCODE = '22023';
  END IF;
  IF coalesce(cardinality(p_files), 0) = 0 OR array_position(p_files, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'a file mark comes with the files its quote is found in' USING ERRCODE = '22023';
  END IF;
  SELECT array_agg(DISTINCT f ORDER BY f) INTO v_files FROM unnest(p_files) AS f;
  INSERT INTO redaction_mark (content_item_id, field, quote, category, created_by_sub)
    VALUES (p_subject, 'file', p_quote, p_category, p_sub)
    RETURNING * INTO v_mark;
  -- The guard trigger refuses a file that is not a stored PDF of this item.
  INSERT INTO redaction_mark_anchor (tenant_id, mark_id, file_id)
    SELECT v_mark.tenant_id, v_mark.id, f FROM unnest(v_files) AS f;
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'redaction_mark_add', 'redaction_mark', v_mark.id::text, NULL, 'active',
    jsonb_build_object('subject_kind', 'content_item', 'subject_id', p_subject, 'field', 'file', 'category', p_category,
                       'files', cardinality(v_files)));
  RETURN v_mark;
END
$fn$;

-- 0015's body, with the rule above.
CREATE OR REPLACE FUNCTION pdf_original_put(p_file uuid, p_bytes bytea, p_sub text, p_groups text[], p_trace text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_file stored_file;
BEGIN
  IF coalesce(p_sub, '') = '' THEN
    RAISE EXCEPTION 'storing a PDF needs who stores it' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_file FROM stored_file WHERE id = p_file;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such file' USING ERRCODE = '22023';
  END IF;
  IF NOT coalesce('nwfl-officers' = ANY (p_groups), false)
     AND NOT (p_sub = 'system:issue-loader'
              AND EXISTS (SELECT 1 FROM content_version WHERE id = v_file.version_id AND created_by_sub = p_sub)) THEN
    RAISE EXCEPTION 'an officer, or the issue loader for a version it wrote, stores its PDF' USING ERRCODE = '42501';
  END IF;
  IF v_file.mime_type <> 'application/pdf' THEN
    RAISE EXCEPTION 'the file is not a PDF' USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_bytes) > 10485760 THEN
    RAISE EXCEPTION 'a PDF is at most 10 MiB' USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_bytes) <> v_file.size_bytes OR sha256(p_bytes) <> v_file.sha256 THEN
    RAISE EXCEPTION 'the bytes do not match the file''s size and sha256' USING ERRCODE = '22023';
  END IF;
  INSERT INTO pdf_original (file_id, bytes, stored_by_sub) VALUES (p_file, p_bytes, p_sub);
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'pdf_original_store', 'stored_file', p_file::text, NULL, 'stored',
    jsonb_build_object('size_bytes', v_file.size_bytes));
  PERFORM pdf_regen_request(ARRAY[p_file]);
END
$fn$;

-- 2. The refused sign-offs, by person and time.
CREATE INDEX audit_event_signoff_refused ON audit_event (actor_sub, at) WHERE action = 'signoff_refused';

-- 3. The policy's writers.
CREATE FUNCTION redaction_policy_require_officer(p_sub text, p_groups text[]) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF coalesce(p_sub, '') = '' OR p_sub ~* '^\s*system:' OR NOT coalesce('nwfl-officers' = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'an officer changes the redaction policy' USING ERRCODE = '42501';
  END IF;
END
$fn$;

-- 0023's change of a cell keeps its body under a name of its own, for its two callers below: with the caller's rights, not
-- its owner's, and no grant to anyone.
ALTER FUNCTION redaction_propose(text, text, text, text, text, text[], text) RENAME TO redaction_change_cell;
ALTER FUNCTION redaction_change_cell(text, text, text, text, text, text[], text) SECURITY INVOKER;
REVOKE EXECUTE ON FUNCTION redaction_change_cell(text, text, text, text, text, text[], text) FROM nwfl;

CREATE FUNCTION redaction_propose(p_tenant text, p_audience text, p_category text, p_to text,
                                  p_sub text, p_groups text[], p_trace text) RETURNS redaction_change
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  PERFORM redaction_policy_require_officer(p_sub, p_groups);
  RETURN redaction_change_cell(p_tenant, p_audience, p_category, p_to, p_sub, p_groups, p_trace);
END
$fn$;

CREATE FUNCTION redaction_system_change(p_tenant text, p_audience text, p_category text, p_to text,
                                        p_decision text, p_reason text) RETURNS redaction_change
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_change redaction_change;
BEGIN
  IF p_decision IS NULL OR p_decision !~ '^[a-z0-9][a-z0-9-]{2,79}$' THEN
    RAISE EXCEPTION 'name the decision: 3 to 80 small letters, digits and hyphens' USING ERRCODE = '22023';
  END IF;
  IF p_reason IS NULL OR length(p_reason) > 2000 OR NOT (p_reason COLLATE pg_c_utf8) ~ '[[:alnum:]]' THEN
    RAISE EXCEPTION 'a change by decision needs its reason, 1 to 2000 characters in words' USING ERRCODE = '22023';
  END IF;
  v_change := redaction_change_cell(p_tenant, p_audience, p_category, p_to, 'system:' || p_decision, '{}', NULL);
  INSERT INTO audit_event (actor_kind, actor_sub, action, subject_kind, subject_id, from_state, to_state, note, payload)
    VALUES ('system', v_change.proposed_by_sub, 'redaction_system_change', 'redaction_change', v_change.id::text, v_change.from_action, v_change.to_action, p_reason,
            jsonb_build_object('tenant', p_tenant, 'audience', p_audience, 'category', p_category, 'decision', p_decision, 'status', v_change.status));
  RETURN v_change;
END
$fn$;

-- 0023's body, with redaction_policy_require_officer.
CREATE OR REPLACE FUNCTION redaction_approve(p_change_id uuid, p_sub text, p_groups text[], p_trace text) RETURNS redaction_change
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_change redaction_change;
  v_now    text;
  v_rule   text;
BEGIN
  PERFORM redaction_policy_require_officer(p_sub, p_groups);
  SELECT * INTO v_change FROM redaction_change WHERE id = p_change_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such redaction change' USING ERRCODE = '55000';
  END IF;
  -- The cell first, as a proposal takes it, then the rule, then the change.
  v_now := redaction_lock_cell(v_change.tenant_id, v_change.audience, v_change.category);
  v_rule := approval_rule_read('redaction_policy');
  SELECT * INTO v_change FROM redaction_change WHERE id = p_change_id FOR UPDATE;
  IF v_change.status <> 'pending' THEN
    RAISE EXCEPTION 'this redaction change is not waiting' USING ERRCODE = '55000';
  END IF;
  IF v_change.proposed_by_sub = p_sub AND v_rule = 'two_person' THEN
    RAISE EXCEPTION 'a second officer approves a redaction change' USING ERRCODE = '42501';
  END IF;
  IF v_now <> v_change.from_action THEN
    RAISE EXCEPTION 'the cell changed since this was proposed' USING ERRCODE = '55000';
  END IF;
  UPDATE redaction_change SET status = 'applied', approved_by_sub = p_sub, approved_at = now(), decided_at = now(), approval_rule = v_rule
    WHERE id = p_change_id RETURNING * INTO v_change;
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'redaction_approve', 'redaction_change', p_change_id::text, 'pending', 'applied',
    CASE WHEN v_rule = 'one_approver' THEN jsonb_build_object('rule', v_rule) ELSE '{}'::jsonb END);
  PERFORM redaction_set_cell(v_change, p_sub, p_groups, p_trace);
  RETURN v_change;
END
$fn$;

REVOKE EXECUTE ON FUNCTION redaction_policy_require_officer(text, text[]), redaction_propose(text, text, text, text, text, text[], text),
  redaction_system_change(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION redaction_propose(text, text, text, text, text, text[], text) TO nwfl;
