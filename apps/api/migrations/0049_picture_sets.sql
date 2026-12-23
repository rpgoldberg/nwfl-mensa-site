-- 0049_picture_sets.sql: event pictures. Picture sets, their pictures, facts and places, and removal.
--
-- A picture set is a content item of the new kind 'picture_set': it takes the same steps as an article (draft, ready,
-- cleared, approved) with the same guards. The bytes are in the picture store (media.pictures.v1); here are the ids,
-- what the store answered, and every word about a picture.
--
--   picture            One row per id ever sent to the store: written before the put (reserved), marked stored with its
--                      five copies, marked removed, marked erased once the store says nothing is left. Never deleted, by
--                      any role, so an id is never used again.
--   picture_rendition  The five copies as the store described them.
--   picture_entry      A picture in one version of its set: its order, its texts and the officer's answers about it.
--   picture_place      Where a version's picture goes on the site.
--   picture_rule       One row: the group's answers to the two questions below, and whether sets are open.
--
-- What the database holds, whatever the api does:
--   * CLOSED     sets start closed: while they are, no version of one becomes ready, approved or published, and
--                picture_servable gives nothing to anyone. Only the schema's owner opens them, with picture_sets_open,
--                as a step of the release after the api that shows them is live, and not before the app role may call
--                picture_take_down: no set is public that nobody can take a picture out of. The app role cannot, for any
--                caller.
--   * READY      a set becomes ready, is approved and is published (again) only while picture_set_problems says nothing:
--                1 to 20 pictures, all stored, every question answered, none "not sure", every text one that a reader
--                can see (picture_text_letters). (At publishing a picture taken down since the approval is let through,
--                as long as another is left: it is shown to nobody.)
--   * AT ONCE    two sessions at once change none of this. Every step of a set, a removal and a carry run at READ
--                COMMITTED only (picture_read_committed): at the stricter levels they would decide on the rows as they
--                were when the transaction began. A step holds the row that says sets are open until it ends.
--   * FREEZE     from ready on, nothing of an entry or a place changes, for the owner too. The approval's hash can
--                therefore cover them. The one way past it: the texts of a REMOVED picture can be blanked,
--                through picture_take_down, which records it.
--   * HELD OFF   a set's version is never for the newsletter, an edition or email: a new one starts with them off,
--                whatever was asked, and turning one on is refused. Nor is a set pinned in an edition, given a place in
--                its layout or printed in every issue. A piece that is not there yet, being made in the same statement, is
--                refused too: its kind is not known.
--   * REMOVED    for good: picture_take_down (any officer, the Admin or the Webmaster) and picture_set_clear (pictures
--                no version under way shows; the set's office, the Admin or the system) are the only ways, and nothing brings a picture back.
--   * CARRY      picture_set_carry gives a version made from the live one the same pictures, facts and places, but no
--                removed picture. A draft whose carry was forgotten has no pictures, so it cannot become ready.
--   * SERVED     picture_servable says whether an audience may be given a picture now. It fails closed. It is asked for each
--                read, in a transaction of its own: one that began before a removal does not see it.
--
-- Two questions are open: may a picture show people who have not said yes, and may a public text name anyone. The facts are recorded the same under every answer (nobody, all agreed,
-- not all agreed, not sure; no names, first names with a yes, not sure), and picture_rule says what they allow. The
-- Admin records an answer with picture_rule_set, audited: no second migration. It starts at the stricter answer to
-- each: only pictures where everyone said yes, no names under a public picture. A stricter answer also stops, at once,
-- what is already published against it.
--
-- F3 (required until LGN4-GUARD merges): what runs, or fails, where row security does not hide the row.
--   * Row security: all five tables are LISTED: ENABLE and FORCE with 0037's one policy (lgn4_grants_only), so a
--     failing CHECK, NOT NULL or unique key carries no DETAIL for the app role or the owner. The entry holds texts an
--     officer types; picture and picture_rule hold a sub. The GRANTs alone decide access, as in 0037.
--   * Foreign-key actions: none. All eight keys are NO ACTION both ways (their check runs with row security off, and
--     its DETAIL holds only uuids), so no code of ours ever runs inside a key action. None is on a typed column.
--   * Triggers: fourteen. BEFORE row guards on picture, picture_rendition, picture_entry and picture_place, one BEFORE
--     TRUNCATE on each, two on content_item (the kind never changes to or from a set; CLOSED and READY for a set that
--     is published, or published again), one on content_version (CLOSED,
--     READY and HELD OFF; named to fire after content_version_approval_guard and content_version_freeze), and one on
--     each of edition_item, edition_layout and standing_piece (HELD OFF; on insert and on a change of item_id). They raise fixed
--     words, a table's name or TG_OP, never a value of the row. No table here is the child of an action, nor
--     is any of the five others.
--   * No rule and no domain is added. The CHECKs are table CHECKs.
--   * Defaults: fixed words, false, now() and gen_random_uuid(): each runs in the inserting statement and cannot raise.
--   * Functions: every one has a fixed search_path and no EXECUTE for PUBLIC. Five are SECURITY DEFINER: take down,
--     clear, carry and set the rule, because the app role may not write those columns itself; each checks its caller,
--     and none reads or writes a PDF;
--     and picture_sets_hold, because it may not lock the rule's row: it gives only what the role can read anyway.
--     picture_sets_open is not: only the owner may run it, so it needs no more than the owner's own rights.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- Locks: a change to an entry or a place holds its version FOR SHARE, and one to an entry its picture too, so making a
-- version ready, a removal and a carry each wait for it, and it for them. Removal and carry take the item first, as
-- every step of the workflow does.
--
-- An api from before this file runs unchanged: no column, function, policy or grant it uses is changed, its own kinds
-- pass the six new triggers on older tables untouched, and it can make no set. A version, a pin or a place in an issue
-- for a piece made in the same statement is refused for every kind; no api has made one so.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The new kind (0003's list, plus picture_set) and the new audit subjects (0045's, plus picture and picture_rule).
--    Both lists are written whole, so a word an earlier file added would be lost: it stops here if either is not the one
--    it knows.
DO $do$
DECLARE
  v_list  record;
  v_found text[];
BEGIN
  FOR v_list IN VALUES
    ('content_item'::regclass, 'content_item_kind_check',
     ARRAY['article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page']),
    ('audit_event'::regclass, 'audit_event_subject_kind_check',
     ARRAY['content_item', 'content_version', 'stored_file', 'edition', 'event_series', 'event_occurrence', 'venue', 'office', 'office_term',
           'member_account', 'signup_request', 'redaction_policy', 'redaction_change', 'redaction_mark', 'redaction_mark_removal',
           'approval_rule', 'link_list', 'treasurer_report', 'membership_stats', 'layout_preference'])
  LOOP
    SELECT array_agg(m.word[1]) INTO v_found
      FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') AS m (word)
     WHERE c.conrelid = v_list.column1 AND c.conname = v_list.column2;
    IF v_found IS NULL OR NOT (v_found @> v_list.column3 AND v_found <@ v_list.column3) THEN
      RAISE EXCEPTION '% is not the list this file adds to: write both lists again', v_list.column2 USING ERRCODE = '55000';
    END IF;
  END LOOP;
END
$do$;
ALTER TABLE content_item DROP CONSTRAINT content_item_kind_check;
ALTER TABLE content_item ADD CONSTRAINT content_item_kind_check
  CHECK (kind IN ('article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page', 'picture_set'));

ALTER TABLE audit_event DROP CONSTRAINT audit_event_subject_kind_check;
ALTER TABLE audit_event ADD CONSTRAINT audit_event_subject_kind_check
  CHECK (subject_kind IN ('content_item', 'content_version', 'stored_file', 'edition',
                          'event_series', 'event_occurrence', 'venue', 'office', 'office_term',
                          'member_account', 'signup_request', 'redaction_policy', 'redaction_change',
                          'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list',
                          'treasurer_report', 'membership_stats', 'layout_preference', 'picture', 'picture_rule'));

-- 2. The tables.
CREATE TABLE picture (
  -- The store's id, chosen by the api before it sends anything. No default: it is never made up here.
  id               uuid        PRIMARY KEY,
  item_id          uuid        NOT NULL REFERENCES content_item (id),
  -- Of the bytes sent: a repeat of a put whose answer was lost sends the same.
  upload_sha256    bytea       NOT NULL CONSTRAINT picture_upload_sha256 CHECK (octet_length(upload_sha256) = 32),
  upload_bytes     bigint      NOT NULL CONSTRAINT picture_upload_bytes CHECK (upload_bytes BETWEEN 1 AND 20971520),
  created_by_sub   text        NOT NULL CONSTRAINT picture_created_by CHECK (char_length(created_by_sub) <= 255 AND created_by_sub ~ '[A-Za-z0-9]'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- The store has it, whole.
  stored_at        timestamptz,
  pipeline_version text        CONSTRAINT picture_pipeline_version CHECK (char_length(pipeline_version) BETWEEN 1 AND 100),
  -- Refused to everyone from here on, for good.
  removed_at       timestamptz,
  removed_by_sub   text        CONSTRAINT picture_removed_by CHECK (char_length(removed_by_sub) BETWEEN 1 AND 255),
  removal          text        CONSTRAINT picture_removal CHECK (removal IN ('taken_down', 'replaced', 'unused')),
  -- The store's delete answered: nothing is left.
  store_erased_at  timestamptz,
  CONSTRAINT picture_of_item UNIQUE (id, item_id),
  CONSTRAINT picture_stored_whole CHECK ((stored_at IS NULL) = (pipeline_version IS NULL)),
  CONSTRAINT picture_removed_whole CHECK (num_nonnulls(removed_at, removed_by_sub, removal) IN (0, 3)),
  CONSTRAINT picture_erased_once_removed CHECK (store_erased_at IS NULL OR removed_at IS NOT NULL)
);
CREATE INDEX picture_item ON picture (item_id);
-- What the store must still erase.
CREATE INDEX picture_to_erase ON picture (removed_at) WHERE removed_at IS NOT NULL AND store_erased_at IS NULL;

CREATE TABLE picture_rendition (
  picture_id uuid    NOT NULL REFERENCES picture (id),
  rendition  text    NOT NULL CONSTRAINT picture_rendition_name CHECK (rendition IN ('webp_512', 'webp_1024', 'webp_1600', 'jpeg_1024', 'jpeg_2048')),
  mime_type  text    NOT NULL,
  width      integer NOT NULL,
  height     integer NOT NULL,
  size_bytes bigint  NOT NULL CONSTRAINT picture_rendition_bytes CHECK (size_bytes > 0),
  sha256     bytea   NOT NULL CONSTRAINT picture_rendition_sha256 CHECK (octet_length(sha256) = 32),
  PRIMARY KEY (picture_id, rendition),
  CONSTRAINT picture_rendition_type CHECK (mime_type = 'image/' || split_part(rendition, '_', 1)),
  -- The long edge is never over the one in its name.
  CONSTRAINT picture_rendition_edge
    CHECK (width >= 1 AND height >= 1
           AND greatest(width, height) <= CASE rendition WHEN 'webp_512' THEN 512 WHEN 'webp_1600' THEN 1600 WHEN 'jpeg_2048' THEN 2048 ELSE 1024 END)
);

CREATE TABLE picture_entry (
  version_id        uuid     NOT NULL,
  picture_id        uuid     NOT NULL,
  item_id           uuid     NOT NULL,
  position          smallint NOT NULL CONSTRAINT picture_entry_position CHECK (position BETWEEN 1 AND 20),
  caption           text     CONSTRAINT picture_entry_caption CHECK (char_length(caption) BETWEEN 1 AND 200),
  alt_text          text     CONSTRAINT picture_entry_alt_text CHECK (char_length(alt_text) BETWEEN 1 AND 200),
  -- The month it was taken, as its first day, and the regular event it shows, if one.
  taken_month       date     CONSTRAINT picture_entry_month CHECK (extract(day FROM taken_month) = 1 AND taken_month >= DATE '1900-01-01' AND isfinite(taken_month)),
  series_id         uuid     REFERENCES event_series (id),
  -- Recognisable people: nobody; all of them said yes; not all did (or were asked).
  people            text     NOT NULL DEFAULT 'not_sure'
                             CONSTRAINT picture_entry_people CHECK (people IN ('not_sure', 'nobody', 'all_agreed', 'not_all_agreed')),
  -- How, when and to which office they said yes. Never who.
  consent_how       text     CONSTRAINT picture_entry_consent_how CHECK (consent_how IN ('in_person', 'by_email')),
  consent_on        date     CONSTRAINT picture_entry_consent_on CHECK (consent_on >= DATE '1900-01-01' AND isfinite(consent_on)),
  consent_office_id uuid     REFERENCES office (id),
  -- Names in the caption or the alternative text.
  names_in_text     text     NOT NULL DEFAULT 'not_sure'
                             CONSTRAINT picture_entry_names CHECK (names_in_text IN ('not_sure', 'none', 'first_names_agreed')),
  child             text     NOT NULL DEFAULT 'not_sure' CONSTRAINT picture_entry_child CHECK (child IN ('not_sure', 'no', 'yes')),
  taken_at_home     text     NOT NULL DEFAULT 'not_sure' CONSTRAINT picture_entry_home CHECK (taken_at_home IN ('not_sure', 'no', 'yes')),
  -- Anything readable or telling: a name badge, a screen, a paper, a house number, a street sign, a car plate.
  private_details   text     NOT NULL DEFAULT 'not_sure' CONSTRAINT picture_entry_details CHECK (private_details IN ('not_sure', 'none', 'some')),
  -- Taken by the officer who sends it, or by someone who agreed to its use: then credit says who.
  rights            text     NOT NULL DEFAULT 'not_sure' CONSTRAINT picture_entry_rights CHECK (rights IN ('not_sure', 'own', 'agreed')),
  credit            text     CONSTRAINT picture_entry_credit CHECK (char_length(credit) BETWEEN 1 AND 120),
  -- The point a page keeps in view when it crops.
  crop              text     NOT NULL DEFAULT 'center'
                             CONSTRAINT picture_entry_crop CHECK (crop IN ('top_left', 'top', 'top_right', 'left', 'center', 'right', 'bottom_left', 'bottom', 'bottom_right')),
  -- Always said, never assumed.
  audience          text     NOT NULL CONSTRAINT picture_entry_audience CHECK (audience IN ('public', 'members')),
  PRIMARY KEY (version_id, picture_id),
  -- Checked at a statement's end, so one statement can change the order.
  CONSTRAINT picture_entry_one_per_position UNIQUE (version_id, position) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT picture_entry_version_of_item FOREIGN KEY (version_id, item_id) REFERENCES content_version (id, item_id),
  CONSTRAINT picture_entry_picture_of_item FOREIGN KEY (picture_id, item_id) REFERENCES picture (id, item_id)
);
CREATE INDEX picture_entry_picture ON picture_entry (picture_id);

CREATE TABLE picture_place (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id uuid NOT NULL,
  picture_id uuid NOT NULL,
  place      text NOT NULL CONSTRAINT picture_place_name CHECK (place IN ('home', 'about_first', 'about_second', 'join', 'event')),
  -- The event whose page it is on.
  series_id  uuid REFERENCES event_series (id),
  CONSTRAINT picture_place_event_has_series CHECK ((place = 'event') = (series_id IS NOT NULL)),
  CONSTRAINT picture_place_one_picture UNIQUE NULLS NOT DISTINCT (version_id, place, series_id),
  CONSTRAINT picture_place_of_entry FOREIGN KEY (version_id, picture_id) REFERENCES picture_entry (version_id, picture_id)
);
CREATE INDEX picture_place_entry ON picture_place (version_id, picture_id);

CREATE TABLE picture_rule (
  id         smallint    PRIMARY KEY DEFAULT 1 CONSTRAINT picture_rule_one_row CHECK (id = 1),
  -- People who have not said yes: never; no yes is needed; for members until they do.
  people     text        NOT NULL CONSTRAINT picture_rule_people CHECK (people IN ('agreed_only', 'not_needed', 'members_until_agreed')),
  -- Names under a public picture: none; first names, with a yes.
  names      text        NOT NULL CONSTRAINT picture_rule_names CHECK (names IN ('none', 'first_names_agreed')),
  -- Not a question of the group's: whether the release that shows sets is live. See picture_sets_open.
  sets_open  boolean     NOT NULL DEFAULT false,
  -- NULL for the start.
  set_by_sub text        CONSTRAINT picture_rule_set_by CHECK (char_length(set_by_sub) BETWEEN 1 AND 255),
  set_at     timestamptz NOT NULL DEFAULT now()
);
INSERT INTO picture_rule (people, names) VALUES ('agreed_only', 'none');

-- 3. Row security, as 0037.
ALTER TABLE picture ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE picture_rendition ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_rendition FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_rendition AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE picture_entry ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_entry FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_entry AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE picture_place ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_place FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_place AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

ALTER TABLE picture_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE picture_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON picture_rule AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- 4. The app role's writes, column by column. It cannot write a removal, a rule or a time of making, nor delete a
--    picture. The worker has none of this.
REVOKE ALL ON picture, picture_rendition, picture_entry, picture_place, picture_rule FROM nwfl;
GRANT SELECT ON picture, picture_rendition, picture_entry, picture_place, picture_rule TO nwfl;
GRANT INSERT (id, item_id, upload_sha256, upload_bytes, created_by_sub) ON picture TO nwfl;
GRANT UPDATE (stored_at, pipeline_version, store_erased_at) ON picture TO nwfl;
GRANT INSERT (picture_id, rendition, mime_type, width, height, size_bytes, sha256) ON picture_rendition TO nwfl;
GRANT INSERT (version_id, picture_id, item_id, position, caption, alt_text, taken_month, series_id, people, consent_how, consent_on,
              consent_office_id, names_in_text, child, taken_at_home, private_details, rights, credit, crop, audience) ON picture_entry TO nwfl;
GRANT UPDATE (position, caption, alt_text, taken_month, series_id, people, consent_how, consent_on,
              consent_office_id, names_in_text, child, taken_at_home, private_details, rights, credit, crop, audience) ON picture_entry TO nwfl;
GRANT DELETE ON picture_entry TO nwfl;
GRANT INSERT (version_id, picture_id, place, series_id) ON picture_place TO nwfl;
GRANT DELETE ON picture_place TO nwfl;

-- 5. Whether sets are open. No row: closed.
CREATE FUNCTION picture_sets_are_open() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT coalesce((SELECT r.sets_open FROM picture_rule r), false)
$fn$;

--    The same, held as it is until the transaction ends: a closing waits for a step under way, a step for a closing.
CREATE FUNCTION picture_sets_hold() RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_open boolean;
BEGIN
  SELECT r.sets_open INTO v_open FROM picture_rule r FOR SHARE;
  RETURN coalesce(v_open, false);
END
$fn$;

--    What decides on rows another session can change must see them as they are now, not as they were when its
--    transaction began. (A change to one entry, place or copy locks the row it decides on: there the database refuses.)
CREATE FUNCTION picture_read_committed() RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'picture sets are changed at READ COMMITTED only' USING ERRCODE = '55000';
  END IF;
END
$fn$;

--    What a reader can read of a text: its letters, of any script, and the digits 0 to 9, in lower case; '' for none. The collation
--    is named, so the answer does not depend on the server's locale. PostgreSQL counts marks (accents, vowel signs) and
--    six blanks as letters; alone they are nothing to read, so they are taken out by name. A character the api calls
--    unseen (src/platform/seen.ts) therefore never counts here; a symbol is seen there and does not count here: an emoji
--    is no description. The tests ask both about every character, and about one list of texts (test/helpers/seen-texts.ts).
CREATE FUNCTION picture_text_letters(p_text text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT lower(regexp_replace(coalesce(p_text, '') COLLATE pg_c_utf8, '[^[:alnum:]]|['
    '\u0345-\u036F\u05B0-\u05C7\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06E4\u06E7-\u06ED\u0711\u0730-\u073F\u07A6-\u07B0'
    '\u0816-\u0817\u081B-\u0823\u0825-\u0827\u0829-\u082C\u0897\u08D4-\u0903\u093A-\u093B\u093E-\u094F\u0955-\u0957'
    '\u0962-\u0963\u0981-\u0983\u09BE-\u09CC\u09D7\u09E2-\u09E3\u0A01-\u0A03\u0A3E-\u0A51\u0A70-\u0A71\u0A75-\u0A83'
    '\u0ABE-\u0ACC\u0AE2-\u0AE3\u0AFA-\u0B03\u0B3E-\u0B57\u0B62-\u0B63\u0B82\u0BBE-\u0BCC\u0BD7-\u0C04\u0C3E-\u0C56'
    '\u0C62-\u0C63\u0C81-\u0C83\u0CBE-\u0CD6\u0CE2-\u0CE3\u0CF3-\u0D03\u0D3E-\u0D4C\u0D57\u0D62-\u0D63\u0D81-\u0D83'
    '\u0DCF-\u0DF3\u0E31\u0E34-\u0E3A\u0E4D\u0EB1\u0EB4-\u0EBC\u0ECD\u0F71-\u0F83\u0F8D-\u0FBC\u102B-\u103E\u1056-\u1059'
    '\u105E-\u1060\u1062-\u1064\u1067-\u106D\u1071-\u1074\u1082-\u108D\u108F-\u109D\u115F-\u1160\u1712-\u1713'
    '\u1732-\u1733\u1752-\u1753\u1772-\u1773\u17B6-\u17C8\u1885-\u1886\u18A9\u1920-\u1938\u1A17-\u1A1B\u1A55-\u1A74'
    '\u1ABF-\u1B04\u1B35-\u1B43\u1B80-\u1B82\u1BA1-\u1BAD\u1BE7-\u1BF1\u1C24-\u1C36\u1DD3-\u1DF4\u2DE0-\u2DFF\u3164'
    '\uA674-\uA67B\uA69E-\uA69F\uA802\uA80B\uA823-\uA827\uA880-\uA881\uA8B4-\uA8C5\uA8FF\uA926-\uA92A\uA947-\uA952'
    '\uA980-\uA983\uA9B4-\uA9BF\uA9E5\uAA29-\uAA36\uAA43\uAA4C-\uAA4D\uAA7B-\uAA7D\uAAB0\uAAB2-\uAAB4\uAAB7-\uAAB8\uAABE'
    '\uAAEB-\uAAEF\uAAF5\uABE3-\uABEA\uFB1E\uFFA0\U00010376-\U0001037A\U00010A01-\U00010A0F\U00010D24-\U00010D27'
    '\U00010D69\U00010EAB-\U00010EAC\U00010EFC\U00011000-\U00011002\U00011038-\U00011045\U00011073-\U00011074'
    '\U00011080-\U00011082\U000110B0-\U000110C2\U00011100-\U00011102\U00011127-\U00011132\U00011145-\U00011146'
    '\U00011180-\U00011182\U000111B3-\U000111BF\U000111CE-\U000111CF\U0001122C-\U0001123E\U00011241\U000112DF-\U00011303'
    '\U0001133E-\U0001134C\U00011357\U00011362-\U00011363\U000113B8-\U000113CD\U00011435-\U00011445\U000114B0-\U000114C1'
    '\U000115AF-\U000115BE\U000115DC-\U000115DD\U00011630-\U00011640\U000116AB-\U000116B5\U0001171D-\U0001172A'
    '\U0001182C-\U00011838\U00011930-\U0001193C\U00011940\U00011942\U000119D1-\U000119DF\U000119E4\U00011A01-\U00011A0A'
    '\U00011A35-\U00011A39\U00011A3B-\U00011A3E\U00011A51-\U00011A5B\U00011A8A-\U00011A97\U00011C2F-\U00011C3E'
    '\U00011C92-\U00011CB6\U00011D31-\U00011D43\U00011D47\U00011D8A-\U00011D96\U00011EF3-\U00011F01\U00011F03'
    '\U00011F34-\U00011F40\U00013441-\U00013442\U0001611E-\U0001612E\U00016F4F\U00016F51-\U00016F92\U00016FF0-\U00016FF1\U0001BC9E'
    '\U0001E000-\U0001E02A\U0001E08F\U0001E947'
    ']', '', 'g'))
$fn$;

--    The step of the release, run by the owner (nwfl_migrator) once the api that shows sets is live, or to stop them:
--      SELECT picture_sets_open(true, 'system:<the release>', NULL);
CREATE FUNCTION picture_sets_open(p_open boolean, p_by text, p_trace text) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_was boolean;
BEGIN
  IF p_open IS NULL OR coalesce(p_by, '') !~ '^system:.*[A-Za-z0-9]' THEN
    RAISE EXCEPTION 'say whether sets are open, and which system step says so' USING ERRCODE = '22023';
  END IF;
  IF p_open AND NOT has_function_privilege('nwfl', 'picture_take_down(uuid, boolean, uuid, text, text[], text)', 'EXECUTE') THEN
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

--    What a set still lacks, in fixed words: the api shows them as sentences, and the trigger below refuses on any.
--    What the rule refuses to an audience. No row: the strictest answer.
CREATE FUNCTION picture_rule_refuses(p_people text, p_names text, p_audience text) RETURNS TABLE (problem text)
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT 'people_not_agreed'
   WHERE p_people = 'not_all_agreed'
     AND NOT coalesce((SELECT r.people = 'not_needed' OR (r.people = 'members_until_agreed' AND p_audience = 'members') FROM picture_rule r), false)
  UNION ALL
  SELECT 'names_not_allowed'
   WHERE p_names = 'first_names_agreed' AND p_audience <> 'members'
     AND NOT coalesce((SELECT r.names = 'first_names_agreed' FROM picture_rule r), false)
$fn$;

--    p_visibility is the version's as it is about to be. picture_id is NULL for a problem of the whole set.
CREATE FUNCTION picture_set_problems(p_version uuid, p_visibility text) RETURNS TABLE (picture_id uuid, problem text)
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT NULL::uuid, 'no_pictures'
   WHERE NOT EXISTS (SELECT 1 FROM picture_entry e JOIN picture p ON p.id = e.picture_id WHERE e.version_id = p_version AND p.removed_at IS NULL)
  UNION ALL
  SELECT NULL::uuid, 'officers_only' WHERE p_visibility IS DISTINCT FROM 'public' AND p_visibility IS DISTINCT FROM 'members'
  UNION ALL
  SELECT e.picture_id, 'removed' FROM picture_entry e JOIN picture p ON p.id = e.picture_id
   WHERE e.version_id = p_version AND p.removed_at IS NOT NULL
  UNION ALL
  SELECT e.picture_id, w.problem
    FROM picture_entry e
    JOIN picture p ON p.id = e.picture_id AND p.removed_at IS NULL
   CROSS JOIN LATERAL (SELECT picture_text_letters(e.caption) AS caption, picture_text_letters(e.alt_text) AS alt_text) x
   CROSS JOIN LATERAL (
      SELECT t.problem FROM (VALUES
        ('not_stored', p.stored_at IS NULL),
        ('caption_missing', x.caption = ''),
        ('alt_text_missing', char_length(x.alt_text) < 10),
        ('alt_text_repeats_caption', x.alt_text = x.caption AND x.caption <> ''),
        ('people_not_sure', e.people = 'not_sure'),
        ('consent_not_recorded', e.people = 'all_agreed'
           AND (num_nonnulls(e.consent_how, e.consent_on, e.consent_office_id) < 3 OR e.consent_on > current_date)),
        ('names_not_sure', e.names_in_text = 'not_sure'),
        ('child_not_sure', e.child = 'not_sure'),
        ('child_shown', e.child = 'yes'),
        ('home_not_sure', e.taken_at_home = 'not_sure'),
        ('private_details_not_sure', e.private_details = 'not_sure'),
        ('private_details_shown', e.private_details = 'some'),
        ('rights_not_sure', e.rights = 'not_sure'),
        ('credit_missing', e.rights = 'agreed' AND picture_text_letters(e.credit) = ''),
        ('month_missing', e.taken_month IS NULL),
        ('month_in_future', e.taken_month > current_date),
        ('public_in_members_set', e.audience = 'public' AND p_visibility = 'members')
      ) AS t (problem, found) WHERE t.found
      UNION ALL
      SELECT r.problem FROM picture_rule_refuses(e.people, e.names_in_text, e.audience) r) w
   WHERE e.version_id = p_version
$fn$;

-- 6. The guards.
-- An item is a picture set from the start or never: its kind decides what its versions may do.
CREATE FUNCTION content_item_picture_set_kind() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind AND 'picture_set' IN (NEW.kind, OLD.kind) THEN
    RAISE EXCEPTION 'a picture set stays one, and nothing else becomes one' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER content_item_picture_set_kind BEFORE UPDATE OF kind ON content_item
  FOR EACH ROW EXECUTE FUNCTION content_item_picture_set_kind();

-- Whether a version of a set may take its next step; p_publishing lets a picture through that was taken down since.
CREATE FUNCTION picture_set_step(p_version uuid, p_visibility text, p_publishing boolean) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_problems text;
BEGIN
  PERFORM picture_read_committed();
  IF NOT picture_sets_hold() THEN
    RAISE EXCEPTION 'picture sets are not open yet' USING ERRCODE = '55000';
  END IF;
  SELECT string_agg(DISTINCT p.problem, ', ' ORDER BY p.problem) INTO v_problems
    FROM picture_set_problems(p_version, p_visibility) p
   WHERE NOT (p.problem = 'removed' AND p_publishing);
  IF v_problems IS NOT NULL THEN
    RAISE EXCEPTION 'the picture set is not complete: %', v_problems USING ERRCODE = '55000';
  END IF;
END
$fn$;

-- The item's own step to published: also that of a withdrawn set, whose version takes none.
CREATE FUNCTION content_item_picture_set_published() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF NEW.kind = 'picture_set' AND NEW.state = 'published'
     AND (NEW.state, NEW.live_version_id) IS DISTINCT FROM (OLD.state, OLD.live_version_id) THEN
    PERFORM picture_set_step(v.id, v.visibility, true) FROM content_version v WHERE v.id = NEW.live_version_id;
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER content_item_picture_set_published BEFORE UPDATE OF state, live_version_id ON content_item
  FOR EACH ROW EXECUTE FUNCTION content_item_picture_set_published();

-- A set's versions: held off the newsletter, editions and email; ready, approved and published only when sets are
-- open and this one is complete.
CREATE FUNCTION content_version_picture_set() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_kind text;
BEGIN
  SELECT i.kind INTO v_kind FROM content_item i WHERE i.id = NEW.item_id;
  IF v_kind IS NULL THEN
    -- The code of a missing key, as before this file: it is that, or a piece made in this same statement.
    RAISE EXCEPTION 'the piece is not there yet' USING ERRCODE = '23503';
  END IF;
  IF v_kind <> 'picture_set' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- The columns' own default is on, so a new version cannot say it was not asked.
    NEW.target_newsletter := false;
    NEW.target_email := false;
    NEW.edition_id := NULL;
    RETURN NEW;
  END IF;
  IF NEW.target_newsletter OR NEW.target_email OR NEW.edition_id IS NOT NULL THEN
    RAISE EXCEPTION 'a picture set does not go to the newsletter or to email' USING ERRCODE = '55000';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('ready', 'cleared', 'approved') THEN
    PERFORM picture_set_step(NEW.id, NEW.visibility, NEW.status = 'approved');
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER content_version_picture_set BEFORE INSERT OR UPDATE ON content_version
  FOR EACH ROW EXECUTE FUNCTION content_version_picture_set();

-- The other ways into an issue: a pin, a place in the layout, and the pieces printed in every issue.
CREATE FUNCTION picture_set_in_no_issue() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_kind text;
BEGIN
  SELECT i.kind INTO v_kind FROM content_item i WHERE i.id = NEW.item_id;
  IF v_kind IS NULL THEN
    -- The code of a missing key, as before this file: it is that, or a piece made in this same statement.
    RAISE EXCEPTION 'the piece is not there yet' USING ERRCODE = '23503';
  END IF;
  IF v_kind = 'picture_set' THEN
    RAISE EXCEPTION 'a picture set does not go into an issue' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER edition_item_no_picture_set BEFORE INSERT OR UPDATE OF item_id ON edition_item
  FOR EACH ROW EXECUTE FUNCTION picture_set_in_no_issue();
CREATE TRIGGER edition_layout_no_picture_set BEFORE INSERT OR UPDATE OF item_id ON edition_layout
  FOR EACH ROW EXECUTE FUNCTION picture_set_in_no_issue();
CREATE TRIGGER standing_piece_no_picture_set BEFORE INSERT OR UPDATE OF item_id ON standing_piece
  FOR EACH ROW EXECUTE FUNCTION picture_set_in_no_issue();

CREATE FUNCTION picture_never_emptied() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  RAISE EXCEPTION '% is never emptied', TG_TABLE_NAME USING ERRCODE = '55000';
END
$fn$;

-- A picture moves one way: reserved, stored, removed, erased. Each step once, dated as it happens.
CREATE FUNCTION picture_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'a picture''s record is never deleted: its id is used once' USING ERRCODE = '55000';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF (SELECT i.kind FROM content_item i WHERE i.id = NEW.item_id) IS DISTINCT FROM 'picture_set' THEN
      RAISE EXCEPTION 'a picture belongs to a picture set' USING ERRCODE = '55000';
    END IF;
    IF num_nonnulls(NEW.stored_at, NEW.pipeline_version, NEW.removed_at, NEW.store_erased_at) > 0 THEN
      RAISE EXCEPTION 'a picture starts before it is sent' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.item_id, NEW.upload_sha256, NEW.upload_bytes, NEW.created_by_sub, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.item_id, OLD.upload_sha256, OLD.upload_bytes, OLD.created_by_sub, OLD.created_at) THEN
    RAISE EXCEPTION 'what a picture was sent as never changes' USING ERRCODE = '55000';
  END IF;
  IF OLD.removed_at IS NOT NULL
     AND (NEW.removed_at, NEW.removed_by_sub, NEW.removal) IS DISTINCT FROM (OLD.removed_at, OLD.removed_by_sub, OLD.removal) THEN
    RAISE EXCEPTION 'a removed picture stays removed' USING ERRCODE = '55000';
  END IF;
  IF (NEW.stored_at, NEW.pipeline_version) IS DISTINCT FROM (OLD.stored_at, OLD.pipeline_version)
     AND (OLD.stored_at IS NOT NULL OR OLD.removed_at IS NOT NULL OR NEW.stored_at IS DISTINCT FROM now()
          OR (SELECT count(*) FROM picture_rendition r WHERE r.picture_id = NEW.id) <> 5) THEN
    RAISE EXCEPTION 'a picture is stored once, with all five copies, and never after its removal' USING ERRCODE = '55000';
  END IF;
  IF OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL AND NEW.removed_at <> now() THEN
    RAISE EXCEPTION 'a removal is dated when it happens' USING ERRCODE = '55000';
  END IF;
  IF NEW.store_erased_at IS DISTINCT FROM OLD.store_erased_at
     AND (OLD.store_erased_at IS NOT NULL OR OLD.removed_at IS NULL OR NEW.store_erased_at <> now()) THEN
    RAISE EXCEPTION 'a picture is erased once, after its removal' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$fn$;
CREATE TRIGGER picture_guard BEFORE INSERT OR UPDATE OR DELETE ON picture
  FOR EACH ROW EXECUTE FUNCTION picture_guard();
CREATE TRIGGER picture_no_truncate BEFORE TRUNCATE ON picture
  FOR EACH STATEMENT EXECUTE FUNCTION picture_never_emptied();

-- The copies are written once, while the picture is on its way.
CREATE FUNCTION picture_rendition_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Held until this ends: the picture is not marked stored or removed meanwhile.
    PERFORM 1 FROM picture p WHERE p.id = NEW.picture_id AND p.stored_at IS NULL AND p.removed_at IS NULL FOR SHARE;
    IF FOUND THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'a picture''s copies are written once, before it is marked stored' USING ERRCODE = '55000';
END
$fn$;
CREATE TRIGGER picture_rendition_guard BEFORE INSERT OR UPDATE OR DELETE ON picture_rendition
  FOR EACH ROW EXECUTE FUNCTION picture_rendition_guard();
CREATE TRIGGER picture_rendition_no_truncate BEFORE TRUNCATE ON picture_rendition
  FOR EACH STATEMENT EXECUTE FUNCTION picture_never_emptied();

-- Refuses unless the version is a draft, and keeps it one until this transaction ends.
CREATE FUNCTION picture_draft_only(p_version uuid) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_status text;
BEGIN
  SELECT v.status INTO v_status FROM content_version v WHERE v.id = p_version FOR SHARE;
  -- No such version: the foreign key says so.
  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'the version is no draft: its pictures are frozen' USING ERRCODE = '55000';
  END IF;
END
$fn$;

CREATE FUNCTION picture_entry_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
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
    -- The one change past the freeze: both texts of a removed picture go, and nothing else changes. Only as the owner of
    -- this table, as picture_take_down runs: the app role itself would leave no record of it.
    IF TG_OP = 'UPDATE' AND current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = TG_RELID) AND NEW.caption IS NULL AND NEW.alt_text IS NULL
       AND to_jsonb(NEW) - 'caption' - 'alt_text' = to_jsonb(OLD) - 'caption' - 'alt_text' THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' OR (NEW.picture_id, NEW.caption, NEW.alt_text) IS DISTINCT FROM (OLD.picture_id, OLD.caption, OLD.alt_text) THEN
      RAISE EXCEPTION 'the picture was removed' USING ERRCODE = '55000';
    END IF;
  END IF;
  PERFORM picture_draft_only(NEW.version_id);
  RETURN NEW;
END
$fn$;
CREATE TRIGGER picture_entry_guard BEFORE INSERT OR UPDATE OR DELETE ON picture_entry
  FOR EACH ROW EXECUTE FUNCTION picture_entry_guard();
CREATE TRIGGER picture_entry_no_truncate BEFORE TRUNCATE ON picture_entry
  FOR EACH STATEMENT EXECUTE FUNCTION picture_never_emptied();

CREATE FUNCTION picture_place_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM picture_draft_only(OLD.version_id);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM picture_draft_only(NEW.version_id);
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$fn$;
CREATE TRIGGER picture_place_guard BEFORE INSERT OR UPDATE OR DELETE ON picture_place
  FOR EACH ROW EXECUTE FUNCTION picture_place_guard();
CREATE TRIGGER picture_place_no_truncate BEFORE TRUNCATE ON picture_place
  FOR EACH STATEMENT EXECUTE FUNCTION picture_never_emptied();

-- 7. The group's answer to the two questions: the Admin's alone, audited.
CREATE FUNCTION picture_rule_set(p_people text, p_names text, p_sub text, p_groups text[], p_trace text) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_was picture_rule;
BEGIN
  IF coalesce(p_sub, '') !~ '[A-Za-z0-9]' OR NOT coalesce('nwfl-admin' = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'only the Admin sets the picture rule' USING ERRCODE = '42501';
  END IF;
  IF p_people IS NULL OR p_people NOT IN ('agreed_only', 'not_needed', 'members_until_agreed')
     OR p_names IS NULL OR p_names NOT IN ('none', 'first_names_agreed') THEN
    RAISE EXCEPTION 'no such picture rule' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_was FROM picture_rule FOR UPDATE;
  IF v_was.people = p_people AND v_was.names = p_names THEN
    RETURN;
  END IF;
  INSERT INTO picture_rule (people, names, set_by_sub) VALUES (p_people, p_names, p_sub)
    ON CONFLICT (id) DO UPDATE SET people = EXCLUDED.people, names = EXCLUDED.names, set_by_sub = EXCLUDED.set_by_sub, set_at = now();
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'picture_rule_set', 'picture_rule', '1',
    v_was.people || ',' || v_was.names, p_people || ',' || p_names, '{}'::jsonb);
END
$fn$;

-- 8. Removal.
-- Any officer, at once, no approval, never undone. p_blank also takes its texts out of every version: with it, a second
-- call blanks a picture taken down before. p_office: the office the officer acts for, one they hold, or NULL. True if
-- this call took it down.
CREATE FUNCTION picture_take_down(p_picture uuid, p_blank boolean, p_office uuid, p_sub text, p_groups text[], p_trace text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_item  uuid;
  v_was   picture;
  v_texts integer := 0;
BEGIN
  IF coalesce(p_sub, '') !~ '[A-Za-z0-9]' OR NOT coalesce(p_groups && ARRAY['nwfl-officers', 'nwfl-admin', 'nwfl-webmaster'], false) THEN
    RAISE EXCEPTION 'an officer takes a picture down' USING ERRCODE = '42501';
  END IF;
  IF p_office IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM office o WHERE o.id = p_office AND 'nwfl-office-' || o.slug = ANY (p_groups)) THEN
    RAISE EXCEPTION 'you do not hold that office' USING ERRCODE = '42501';
  END IF;
  PERFORM picture_read_committed();
  SELECT p.item_id INTO v_item FROM picture p WHERE p.id = p_picture;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such picture' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM content_item i WHERE i.id = v_item FOR UPDATE;
  SELECT * INTO v_was FROM picture p WHERE p.id = p_picture FOR UPDATE;
  IF v_was.removed_at IS NULL THEN
    UPDATE picture SET removed_at = now(), removed_by_sub = p_sub, removal = 'taken_down' WHERE id = p_picture;
  END IF;
  IF p_blank THEN
    UPDATE picture_entry SET caption = NULL, alt_text = NULL WHERE picture_id = p_picture AND num_nonnulls(caption, alt_text) > 0;
    GET DIAGNOSTICS v_texts = ROW_COUNT;
  END IF;
  IF v_was.removed_at IS NULL THEN
    INSERT INTO audit_event (trace_id, actor_kind, actor_sub, acting_office_id, actor_groups, action, subject_kind, subject_id, item_id, from_state, to_state, payload)
      VALUES (p_trace, 'user', p_sub, p_office, p_groups, 'picture_taken_down', 'picture', p_picture::text, v_item,
              CASE WHEN v_was.stored_at IS NULL THEN 'reserved' ELSE 'stored' END, 'removed', jsonb_build_object('blanked', coalesce(p_blank, false)));
  ELSIF v_texts > 0 THEN
    INSERT INTO audit_event (trace_id, actor_kind, actor_sub, acting_office_id, actor_groups, action, subject_kind, subject_id, item_id, payload)
      VALUES (p_trace, 'user', p_sub, p_office, p_groups, 'picture_texts_blanked', 'picture', p_picture::text, v_item, jsonb_build_object('versions', v_texts));
  END IF;
  RETURN v_was.removed_at IS NULL;
END
$fn$;

-- Removes the set's pictures that no version under way shows, whatever the item points to: those in a version that is
-- neither superseded nor discarded are kept. At once those a replaced version showed, and after a day those that never
-- went out (an officer may still be adding them). A set that was taken down keeps its live version, so its pictures stay
-- for a restore. For the set's office or the Admin, or 'system:<the job>', a name no token can carry.
CREATE FUNCTION picture_set_clear(p_item uuid, p_sub text, p_groups text[], p_trace text) RETURNS TABLE (picture_id uuid, removal text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
#variable_conflict use_column
DECLARE
  v_office uuid;
  v_system boolean := coalesce(p_sub, '') ~ '^system:.*[A-Za-z0-9]';
BEGIN
  IF coalesce(p_sub, '') !~ '[A-Za-z0-9]' THEN
    RAISE EXCEPTION 'clearing pictures needs who does it' USING ERRCODE = '42501';
  END IF;
  PERFORM picture_read_committed();
  SELECT i.office_id INTO v_office FROM content_item i WHERE i.id = p_item AND i.kind = 'picture_set' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such picture set' USING ERRCODE = '22023';
  END IF;
  IF NOT v_system AND NOT coalesce('nwfl-admin' = ANY (p_groups)
       OR EXISTS (SELECT 1 FROM office o WHERE o.id = v_office AND 'nwfl-office-' || o.slug = ANY (p_groups)), false) THEN
    RAISE EXCEPTION 'only the set''s office, the Admin or the system clears its pictures' USING ERRCODE = '42501';
  END IF;
  -- Locked first, looked at after: a picture being put into a draft meanwhile is seen there.
  PERFORM 1 FROM picture p WHERE p.item_id = p_item AND p.removed_at IS NULL ORDER BY p.id FOR UPDATE;
  RETURN QUERY
    WITH cleared AS (
      UPDATE picture p SET removed_at = now(), removed_by_sub = p_sub, removal = c.removal
        FROM (SELECT q.id, CASE WHEN EXISTS (SELECT 1 FROM picture_entry e JOIN content_version v ON v.id = e.version_id
                                              WHERE e.picture_id = q.id AND v.status = 'superseded') THEN 'replaced' ELSE 'unused' END AS removal
                FROM picture q
               WHERE q.item_id = p_item AND q.removed_at IS NULL
                 AND NOT EXISTS (SELECT 1 FROM picture_entry e JOIN content_version v ON v.id = e.version_id
                                  WHERE e.picture_id = q.id AND v.status NOT IN ('superseded', 'discarded'))) c
       WHERE p.id = c.id AND (c.removal = 'replaced' OR p.created_at < now() - interval '1 day')
      RETURNING p.id, p.removal, p.stored_at
    ), said AS (
      INSERT INTO audit_event (trace_id, actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id, item_id, from_state, to_state, payload)
        SELECT p_trace, CASE WHEN v_system THEN 'system' ELSE 'user' END, p_sub, coalesce(p_groups, '{}'), 'picture_cleared', 'picture', c.id::text, p_item,
               CASE WHEN c.stored_at IS NULL THEN 'reserved' ELSE 'stored' END, 'removed', jsonb_build_object('removal', c.removal) FROM cleared c
    )
    SELECT c.id, c.removal FROM cleared c;
END
$fn$;

-- 9. The carry: the live version's pictures, facts and places to the working draft made from it, as
--    version_files_carry (0043) does for files, with the same checks. The same store ids: no byte is copied. A removed
--    picture stays behind. Returns how many were carried.
CREATE FUNCTION picture_set_carry(p_from uuid, p_to uuid, p_sub text, p_groups text[], p_trace text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  v_item    content_item;
  v_office  text;
  v_carried integer;
  v_all     integer;
BEGIN
  IF coalesce(p_sub, '') !~ '[A-Za-z0-9]' THEN
    RAISE EXCEPTION 'carrying a set''s pictures needs who does it' USING ERRCODE = '42501';
  END IF;
  PERFORM picture_read_committed();
  SELECT i.* INTO v_item FROM content_item i JOIN content_version v ON v.item_id = i.id
   WHERE v.id = p_to AND i.kind = 'picture_set' FOR UPDATE OF i;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such version of a picture set' USING ERRCODE = '22023';
  END IF;
  SELECT o.slug INTO v_office FROM office o WHERE o.id = v_item.office_id;
  IF NOT coalesce('nwfl-admin' = ANY (p_groups) OR 'nwfl-office-' || v_office = ANY (p_groups), false) THEN
    RAISE EXCEPTION 'only the set''s office or the Admin carries its pictures' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR v_item.live_version_id IS DISTINCT FROM p_from THEN
    RAISE EXCEPTION 'pictures are carried from the set''s own live version' USING ERRCODE = '22023';
  END IF;
  IF v_item.working_version_id IS DISTINCT FROM p_to
     OR NOT EXISTS (SELECT 1 FROM content_version v WHERE v.id = p_to AND v.status = 'draft' AND v.created_by_sub = p_sub) THEN
    RAISE EXCEPTION 'pictures are carried to the set''s working draft, by who made it' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM picture_entry e WHERE e.version_id = p_to) THEN
    RAISE EXCEPTION 'a version''s pictures are carried once' USING ERRCODE = '55000';
  END IF;

  INSERT INTO picture_entry (version_id, picture_id, item_id, position, caption, alt_text, taken_month, series_id, people, consent_how, consent_on,
                             consent_office_id, names_in_text, child, taken_at_home, private_details, rights, credit, crop, audience)
    SELECT p_to, e.picture_id, e.item_id, row_number() OVER (ORDER BY e.position), e.caption, e.alt_text, e.taken_month, e.series_id, e.people, e.consent_how, e.consent_on,
           e.consent_office_id, e.names_in_text, e.child, e.taken_at_home, e.private_details, e.rights, e.credit, e.crop, e.audience
      FROM picture_entry e JOIN picture p ON p.id = e.picture_id
     WHERE e.version_id = p_from AND p.removed_at IS NULL;
  GET DIAGNOSTICS v_carried = ROW_COUNT;
  INSERT INTO picture_place (version_id, picture_id, place, series_id)
    SELECT p_to, l.picture_id, l.place, l.series_id FROM picture_place l
      JOIN picture_entry e ON e.version_id = p_to AND e.picture_id = l.picture_id
     WHERE l.version_id = p_from;
  SELECT count(*) INTO v_all FROM picture_entry e WHERE e.version_id = p_from;
  PERFORM redaction_audit(p_sub, p_groups, p_trace, 'picture_set_carry', 'content_version', p_to::text, NULL, 'draft',
    jsonb_build_object('from_version', p_from, 'pictures', v_carried, 'removed', v_all - v_carried));
  RETURN v_carried;
END
$fn$;

-- 10. Whether an audience (public, members) is given this picture now: sets are open, and it is stored, not removed, in the live version of a
--     published set that is for the website, meant for that audience, allowed by the rule as it stands, while the
--     site's privacy setting for pictures is "show" for it and no mark hides the piece. Anything missing: no.
CREATE FUNCTION picture_servable(p_picture uuid, p_audience text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $fn$
  SELECT p_audience IN ('public', 'members') AND picture_sets_are_open() AND EXISTS (
    SELECT 1
      FROM picture p
      JOIN content_item i ON i.id = p.item_id AND i.kind = 'picture_set' AND i.state = 'published'
      JOIN content_version v ON v.id = i.live_version_id AND v.target_website
      JOIN picture_entry e ON e.version_id = v.id AND e.picture_id = p.id
     WHERE p.id = p_picture AND p.stored_at IS NOT NULL AND p.removed_at IS NULL
       AND (v.visibility = 'public' OR (v.visibility = 'members' AND p_audience = 'members'))
       AND (e.audience = 'public' OR p_audience = 'members')
       AND NOT EXISTS (SELECT 1 FROM picture_rule_refuses(e.people, e.names_in_text, p_audience))
       AND EXISTS (SELECT 1 FROM redaction_policy r
                    WHERE r.tenant_id = 'nwflorida' AND r.audience = p_audience AND r.category = 'image' AND r.action = 'show')
       AND NOT EXISTS (
         SELECT 1 FROM redaction_mark m
          WHERE m.tenant_id = 'nwflorida' AND m.status = 'active' AND m.content_item_id = i.id
            AND coalesce((SELECT CASE WHEN r.action = 'show' OR (r.action = 'redact' AND m.quote IS NOT NULL) THEN 'show' END FROM redaction_policy r
                           WHERE r.tenant_id = 'nwflorida' AND r.audience = p_audience AND r.category = m.category), 'hide') = 'hide'))
$fn$;

-- 11. Who calls what: the app role the eleven it needs (some through its own triggers), PUBLIC none, and only the owner
--     picture_sets_open.
--     picture_take_down and picture_set_clear are nobody's but the owner's until the api calls them: the migration that
--     comes with those calls grants them.
REVOKE EXECUTE ON FUNCTION picture_sets_are_open(), picture_sets_hold(), picture_read_committed(), picture_text_letters(text), picture_set_step(uuid, text, boolean),
  content_item_picture_set_published(), picture_sets_open(boolean, text, text), picture_set_in_no_issue(), picture_rule_refuses(text, text, text), picture_set_problems(uuid, text), content_item_picture_set_kind(),
  content_version_picture_set(), picture_never_emptied(), picture_guard(), picture_rendition_guard(), picture_draft_only(uuid),
  picture_entry_guard(), picture_place_guard(), picture_rule_set(text, text, text, text[], text),
  picture_take_down(uuid, boolean, uuid, text, text[], text), picture_set_clear(uuid, text, text[], text),
  picture_set_carry(uuid, uuid, text, text[], text), picture_servable(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION picture_sets_are_open(), picture_sets_hold(), picture_read_committed(), picture_text_letters(text), picture_set_step(uuid, text, boolean),
  picture_rule_refuses(text, text, text), picture_set_problems(uuid, text), picture_draft_only(uuid),
  picture_rule_set(text, text, text, text[], text), picture_set_carry(uuid, uuid, text, text[], text), picture_servable(uuid, text) TO nwfl;
