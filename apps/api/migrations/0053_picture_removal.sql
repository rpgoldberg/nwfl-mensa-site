-- 0053_picture_removal.sql: one picture is taken down so that somebody can rely on it, and the store is cleared at night.
--
-- 1. picture_take_down is written again, with another signature: it says why, by a word from a list. The set's
--    office, the Admin and the Webmaster may take down any picture of the set, for any of the reasons; whoever holds
--    another office, one that is published, for the three reasons that are about a person. It always takes every text of
--    the picture that a person wrote out of every version: caption, description and credit, which is a name (0049's left
--    the credit, and the others unless asked). Nobody could call 0049's but the owner, so nothing is lost with it.
-- 2. picture_entry_guard lets those three go together, and still nothing else.
-- 3. picture_sets_open asks for the right to call the new one: sets stay closed until the app role has it.
-- 4. picture_clear_unused: the clearing's one call. It marks the pictures of one set that nothing needs, as the system.
--    picture_set_clear, which takes its caller's word for who asks, stays the owner's.
-- 5. picture_clearing: one row a night, so that one process does each night's work, once.
--    picture_stray: ids the store has and this database does not know, with the nights they were seen.
--    picture.erase_failed_at: when the store last failed to delete a removed picture, so that it goes behind the others.
--
-- F3 (row security): the two new tables are LISTED: row security on and forced, with the policy that leaves the grants
-- to decide, as 0037 does. picture_stray holds ids without a picture; picture_clearing dates and counts. No foreign key,
-- so no key action. Triggers: none new; one function of a trigger is replaced. No rule and no domain. Defaults:
-- constants and now(). SECURITY DEFINER: the two functions the app role calls; each checks who asks or takes no name.
SET LOCAL lock_timeout = '5s';

-- 1. The take-down.
DROP FUNCTION picture_take_down(uuid, boolean, uuid, text, text[], text);

-- At once, no approval, never undone. True if this call took it down: a second one changes nothing, not even the reason.
CREATE FUNCTION picture_take_down(p_picture uuid, p_reason text, p_sub text, p_groups text[], p_trace text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_item   uuid;
  v_office uuid;
  v_as     uuid;
  v_all    boolean;
  v_was    picture;
  v_texts  integer;
BEGIN
  IF coalesce(p_sub, '') !~ '[A-Za-z0-9]' THEN
    RAISE EXCEPTION 'taking a picture down needs who does it' USING ERRCODE = '42501';
  END IF;
  -- Someone in it asked; shown without a yes; a private detail can be seen; not ours to show; the wrong picture; another reason.
  IF p_reason IS NULL OR p_reason NOT IN ('asked', 'no_yes', 'private_detail', 'rights', 'wrong_picture', 'other') THEN
    RAISE EXCEPTION 'no such reason' USING ERRCODE = '22023';
  END IF;
  PERFORM picture_read_committed();
  SELECT p.item_id INTO v_item FROM picture p WHERE p.id = p_picture;
  SELECT i.office_id INTO v_office FROM content_item i WHERE i.id = v_item FOR UPDATE;
  -- The office they act for: the set's, if they hold it; else one they hold; else none, as the Admin or the Webmaster.
  SELECT o.id INTO v_as FROM office o WHERE 'nwfl-office-' || o.slug = ANY (p_groups) ORDER BY o.id IS DISTINCT FROM v_office, o.slug LIMIT 1;
  v_all := coalesce(p_groups && ARRAY['nwfl-admin', 'nwfl-webmaster'], false) OR coalesce(v_as = v_office, false);
  -- Whoever may not is told the same whether or not there is such a picture.
  IF NOT v_all AND NOT coalesce('nwfl-officers' = ANY (p_groups) AND v_as IS NOT NULL AND p_reason IN ('asked', 'no_yes', 'private_detail')
       AND EXISTS (SELECT 1 FROM content_item i JOIN picture_entry e ON e.version_id = i.live_version_id AND e.picture_id = p_picture
                    WHERE i.id = v_item AND i.state = 'published'), false) THEN
    RAISE EXCEPTION 'not a picture they may take down, or not for that reason' USING ERRCODE = '42501';
  END IF;
  IF v_item IS NULL THEN
    RAISE EXCEPTION 'no such picture' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_was FROM picture p WHERE p.id = p_picture FOR UPDATE;
  -- One removed before, by whomever, keeps that record; texts it still has go all the same, on record.
  IF v_was.removed_at IS NULL THEN
    UPDATE picture SET removed_at = now(), removed_by_sub = p_sub, removal = 'taken_down' WHERE id = p_picture;
  END IF;
  UPDATE picture_entry SET caption = NULL, alt_text = NULL, credit = NULL WHERE picture_id = p_picture AND num_nonnulls(caption, alt_text, credit) > 0;
  GET DIAGNOSTICS v_texts = ROW_COUNT;
  IF v_was.removed_at IS NULL OR v_texts > 0 THEN
    INSERT INTO audit_event (trace_id, actor_kind, actor_sub, acting_office_id, actor_groups, action, subject_kind, subject_id, item_id, from_state, to_state, payload)
      VALUES (p_trace, 'user', p_sub, v_as, p_groups, CASE WHEN v_was.removed_at IS NULL THEN 'picture_taken_down' ELSE 'picture_texts_blanked' END,
              'picture', p_picture::text, v_item, CASE WHEN v_was.removed_at IS NOT NULL THEN 'removed' WHEN v_was.stored_at IS NULL THEN 'reserved' ELSE 'stored' END, 'removed',
              jsonb_build_object('reason', p_reason, 'versions', v_texts));
  END IF;
  RETURN v_was.removed_at IS NULL;
END
$fn$;

-- 2. The guard of an entry, as 0049 has it but for the credit.
CREATE OR REPLACE FUNCTION picture_entry_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_removed boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM picture_draft_only(OLD.version_id);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.version_id IS DISTINCT FROM OLD.version_id THEN
    PERFORM picture_draft_only(OLD.version_id);
  END IF;
  -- Held until this ends: a removal waits, and then sees this row.
  SELECT p.removed_at IS NOT NULL INTO v_removed FROM picture p WHERE p.id = NEW.picture_id FOR SHARE;
  IF v_removed THEN
    -- The one change past the freeze: the texts of a removed picture go, all three, and nothing else changes. Only as the
    -- owner of this table, as picture_take_down runs: the app role itself would leave no record of it.
    IF TG_OP = 'UPDATE' AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) AND num_nonnulls(NEW.caption, NEW.alt_text, NEW.credit) = 0
       AND to_jsonb(NEW) - ARRAY['caption', 'alt_text', 'credit'] = to_jsonb(OLD) - ARRAY['caption', 'alt_text', 'credit'] THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' OR (NEW.picture_id, NEW.caption, NEW.alt_text, NEW.credit) IS DISTINCT FROM (OLD.picture_id, OLD.caption, OLD.alt_text, OLD.credit) THEN
      RAISE EXCEPTION 'the picture was removed' USING ERRCODE = '55000';
    END IF;
  END IF;
  PERFORM picture_draft_only(NEW.version_id);
  RETURN NEW;
END
$fn$;

-- 3. The opening, as 0049 has it but for the call it asks about.
CREATE OR REPLACE FUNCTION picture_sets_open(p_open boolean, p_by text, p_trace text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_was boolean;
BEGIN
  IF p_open IS NULL OR coalesce(p_by, '') !~ '^system:.*[A-Za-z0-9]' THEN
    RAISE EXCEPTION 'say whether sets are open, and which system step says so' USING ERRCODE = '22023';
  END IF;
  IF p_open AND NOT has_function_privilege('nwfl', 'picture_take_down(uuid, text, text, text[], text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'sets stay closed until the api can take a picture down' USING ERRCODE = '55000';
  END IF;
  SELECT r.sets_open INTO v_was FROM picture_rule r FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'there is no picture rule' USING ERRCODE = '55000';
  END IF;
  IF v_was = p_open THEN
    RETURN;
  END IF;
  UPDATE picture_rule SET sets_open = p_open;
  INSERT INTO audit_event (trace_id, actor_kind, actor_sub, action, subject_kind, subject_id, from_state, to_state)
    VALUES (p_trace, 'system', p_by, CASE WHEN p_open THEN 'picture_sets_opened' ELSE 'picture_sets_closed' END, 'picture_rule', '1',
            CASE WHEN v_was THEN 'open' ELSE 'closed' END, CASE WHEN p_open THEN 'open' ELSE 'closed' END);
END
$fn$;

-- 4. The clearing's call: how many pictures of this set nothing needs any more, now marked removed.
CREATE FUNCTION picture_clear_unused(p_item uuid, p_trace text) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT count(*)::integer FROM picture_set_clear(p_item, 'system:picture-clearing', '{}', p_trace)
$fn$;

-- 5. The nights, and the strangers.
CREATE TABLE picture_clearing (
  night       date        PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  -- How many pictures the store had when the night's work was done; empty when its list could not be used.
  listed      integer     CONSTRAINT picture_clearing_listed CHECK (listed >= 0)
);
COMMENT ON TABLE picture_clearing IS 'One row for each night the picture store was cleared: whoever writes it does that night''s work.';

CREATE TABLE picture_stray (
  -- The store's id. No picture here has it: nothing to refer to.
  id          uuid     PRIMARY KEY,
  first_night date     NOT NULL,
  last_night  date     NOT NULL,
  nights      smallint NOT NULL DEFAULT 1 CONSTRAINT picture_stray_nights CHECK (nights >= 1),
  CONSTRAINT picture_stray_in_order CHECK (last_night >= first_night)
);
COMMENT ON TABLE picture_stray IS 'Ids the picture store lists and this database does not know, until they are deleted there or gone.';

-- It only says whose turn it is, and proves nothing: the guard of a picture leaves it alone.
ALTER TABLE picture ADD COLUMN erase_failed_at timestamptz;

ALTER TABLE picture_clearing ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_clearing FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_clearing AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
ALTER TABLE picture_stray ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_stray FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_stray AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

REVOKE ALL ON picture_clearing, picture_stray FROM nwfl;
GRANT UPDATE (erase_failed_at) ON picture TO nwfl;
GRANT SELECT, INSERT (night), UPDATE (finished_at, listed) ON picture_clearing TO nwfl;
GRANT SELECT, INSERT (id, first_night, last_night), UPDATE (last_night, nights), DELETE ON picture_stray TO nwfl;

-- 6. Who calls what. The take-down's grant is what lets sets be opened.
REVOKE EXECUTE ON FUNCTION picture_take_down(uuid, text, text, text[], text), picture_clear_unused(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION picture_clear_unused(uuid, text) TO nwfl;
GRANT EXECUTE ON FUNCTION picture_take_down(uuid, text, text, text[], text) TO nwfl;
