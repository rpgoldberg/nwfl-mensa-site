-- 0045_layout_preference.sql: COMPOSE C2 (2026-12-19). The layout choices the Editor keeps for later issues ("From
-- now on"), and the choice each pin followed when its issue was frozen.
--
--   layout_preference  One row per choice: for a kind of piece, or for a kind from one office (the office one wins).
--                      It holds a section, an order there (rank) and a size; never a title, a text, a person or an
--                      amount. It places only the pieces the Editor has not placed in an open issue
--                      (render/issue-input.ts choiceFor, placeFor). rank is the print order's scale: a usual kind is at
--                      its turn x 1000, a choice after it at that plus 1-999 (content/preferences.ts).
--   edition_item       choice_section, choice_rank, choice_size: the choice the pin followed, copied by the freeze, so
--                      a later choice, change or removal never reaches a frozen issue (C2-7). NULL on a pin that has
--                      its own place, that followed no choice, or that was made before 0045: those print by the fixed
--                      rule. position keeps its CHECK of 1-999: a resolved position (1000 on) differs between the
--                      members copy and the public one, so what decides it is kept, not the number.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: layout_preference holds ids, a rank and fixed words only, so a failing CHECK's DETAIL has nothing
--     of a member's in it: it is NOT_LISTED (no RLS), with that reason (test/migrations/layout-preference-0045.test.ts).
--     edition_item stays NOT_LISTED: its new columns are a rank and fixed words.
--   * Foreign-key actions: its one key (office_id) is NO ACTION both ways. Its check runs with row security off, but
--     its DETAIL holds only the office's uuid, and it does nothing on delete, so no code runs inside a key action.
--   * Triggers and rules: no trigger, no rule, no function is added. edition_item's pin trigger (0011) is unchanged: on a
--     frozen edition an UPDATE of the new columns fails with 55000, and its message names only the edition id. As with
--     0038's columns, the one UPDATE it lets through is the takedown's, which sets taken_down_at alone.
--   * Domain CHECKs: no domain is added. The CHECKs are table CHECKs over fixed words, the rank's range, and a pin's
--     choice being whole or absent and never beside its own place. audit_event's check of its subjects is 0039's with
--     one more fixed word, as 0039 added its two; audit_event is LISTED (0037), so a failure there carries no DETAIL.
--   * Defaults: the only one is created_at DEFAULT now(): it runs in the inserting statement, never inside a key action,
--     and cannot raise. The new edition_item columns have none, so no pin is rewritten.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The saved choices.
CREATE TABLE layout_preference (
  id         uuid        PRIMARY KEY,
  kind       text        NOT NULL
                         CONSTRAINT layout_preference_kind CHECK (kind IN ('article', 'president_report', 'announcement', 'minutes', 'treasurer_summary', 'document', 'page')),
  office_id  uuid        REFERENCES office (id),
  section    text        NOT NULL
                         CONSTRAINT layout_preference_section CHECK (section IN ('cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler')),
  rank       smallint    NOT NULL CONSTRAINT layout_preference_rank CHECK (rank BETWEEN 1 AND 7999),
  size       text        NOT NULL CONSTRAINT layout_preference_size CHECK (size IN ('small', 'normal', 'large')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT layout_preference_one_per_key UNIQUE NULLS NOT DISTINCT (kind, office_id)
);
CREATE INDEX layout_preference_office ON layout_preference (office_id);

-- The app role reads, adds, changes and removes a choice; it never changes whose it is.
REVOKE ALL ON layout_preference FROM nwfl;
GRANT SELECT, INSERT, DELETE ON layout_preference TO nwfl;
GRANT UPDATE (section, rank, size) ON layout_preference TO nwfl;

-- 2. The choice a pin followed, as frozen.
ALTER TABLE edition_item
  ADD COLUMN choice_section text
    CONSTRAINT edition_item_choice_section CHECK (choice_section IN ('cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler')),
  ADD COLUMN choice_rank    smallint CONSTRAINT edition_item_choice_rank CHECK (choice_rank BETWEEN 1 AND 7999),
  ADD COLUMN choice_size    text CONSTRAINT edition_item_choice_size CHECK (choice_size IN ('small', 'normal', 'large')),
  ADD CONSTRAINT edition_item_choice_whole CHECK (num_nonnulls(choice_section, choice_rank, choice_size) IN (0, 3)),
  ADD CONSTRAINT edition_item_choice_or_place CHECK (choice_section IS NULL OR section IS NULL);

-- 3. The audit log: 0039's subjects, plus a saved choice (C2-10).
ALTER TABLE audit_event DROP CONSTRAINT audit_event_subject_kind_check;
ALTER TABLE audit_event ADD CONSTRAINT audit_event_subject_kind_check
  CHECK (subject_kind IN ('content_item', 'content_version', 'stored_file', 'edition',
                          'event_series', 'event_occurrence', 'venue', 'office', 'office_term',
                          'member_account', 'signup_request', 'redaction_policy', 'redaction_change',
                          'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list',
                          'treasurer_report', 'membership_stats', 'layout_preference'));
