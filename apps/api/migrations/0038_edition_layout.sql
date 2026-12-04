-- 0038_edition_layout.sql: NEWS-RENDER R2 (2026-12-02). The Editor's layout of an issue, the pieces
-- printed in every issue, a business venue's phone, and the layout the freeze copies into each pin.
--
--   edition_layout  The Editor's section, position and size for each piece of an OPEN edition (D3). The
--                   site writes it only while the edition is open (planning, collecting, drafting), for the
--                   Editor or the Admin; the freeze copies it into edition_item, and after that the copy is
--                   what prints. Sections: cover, front, column, article, flyer, notes, end, filler.
--   standing_piece  A piece printed in EVERY issue (the page-1 boxes and the policy boxes), on the cover or
--                   the back, with its position and size. Normal pieces (kind page) with approval as today:
--                   the freeze pins each one's live version.
--   venue.phone     A business venue's phone, printed with its events (D3), as NANP 850-555-0123. A member's
--                   home or a virtual venue has none. A member's phone is never stored here.
--   edition_item    section, position and size: the layout as frozen. NULL on pins made before 0038.
--
-- No new piece kind (column is article + section column, N5; puzzle kinds come after Feb-Mar) and no
-- filler or mailer flags (A6 cut). Who may write what is the API's rule (content/layout.ts).
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Foreign keys: all NO ACTION (ON DELETE and ON UPDATE). Their checks run with row security off, but
--     their DETAIL holds only uuids, and no key does anything on delete, so no code runs inside a key action.
--   * No trigger, no rule, no domain and no function is added. The new CHECKs are table CHECKs (section,
--     position, size, the phone's format and its business-only rule).
--   * The only non-constant default is created_at DEFAULT now(): it runs in the inserting statement, never
--     inside a key action, and cannot raise. size DEFAULT 'normal' is a constant.
--   * edition_layout and standing_piece hold ids, a smallint and fixed words only, so they are NOT_LISTED
--     (no RLS), with that reason (test/migrations/edition-layout-0038.test.ts). venue, whose phone CHECK can
--     fail with a typed value, is already LISTED (0037): RLS enabled and forced, so the error carries no DETAIL.
--   * The new edition_item columns are under 0011's pin trigger, unchanged: on a frozen edition an UPDATE
--     of them fails with 55000, and the trigger's message names only the edition id. The trigger does let
--     through ONE UPDATE that sets the takedown mark, even if that same UPDATE also changes these columns
--     (it compares only the pin columns). The guard there is the API's takedown statement, which sets
--     taken_down_at alone (N1, a test); a taken-down pin never prints.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The Editor's layout of an open edition.
CREATE TABLE edition_layout (
  edition_id uuid        NOT NULL REFERENCES edition (id),
  item_id    uuid        NOT NULL REFERENCES content_item (id),
  section    text        NOT NULL
                         CONSTRAINT edition_layout_section CHECK (section IN ('cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler')),
  position   smallint    NOT NULL CONSTRAINT edition_layout_position CHECK (position BETWEEN 1 AND 999),
  size       text        NOT NULL DEFAULT 'normal' CONSTRAINT edition_layout_size CHECK (size IN ('small', 'normal', 'large')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (edition_id, item_id),
  CONSTRAINT edition_layout_one_per_place UNIQUE (edition_id, section, position)
);
CREATE INDEX edition_layout_item ON edition_layout (item_id);

-- 2. The pieces printed in every issue.
CREATE TABLE standing_piece (
  item_id    uuid        PRIMARY KEY REFERENCES content_item (id),
  section    text        NOT NULL CONSTRAINT standing_piece_section CHECK (section IN ('cover', 'back')),
  position   smallint    NOT NULL CONSTRAINT standing_piece_position CHECK (position BETWEEN 1 AND 999),
  size       text        NOT NULL DEFAULT 'normal' CONSTRAINT standing_piece_size CHECK (size IN ('small', 'normal', 'large')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT standing_piece_one_per_place UNIQUE (section, position)
);

-- 3. A business venue's phone.
ALTER TABLE venue
  ADD COLUMN phone text
    CONSTRAINT venue_phone_format CHECK (phone ~ '^[2-9][0-9]{2}-[2-9][0-9]{2}-[0-9]{4}$'),
  ADD CONSTRAINT venue_phone_only_for_a_business CHECK (kind = 'business' OR phone IS NULL);
COMMENT ON COLUMN venue.phone IS 'A business venue''s phone, NANP 850-555-0123, printed with its events. Never a member''s.';

-- 4. The layout as frozen: copied by the freeze from edition_layout or standing_piece.
ALTER TABLE edition_item
  ADD COLUMN section  text
    CONSTRAINT edition_item_section CHECK (section IN ('cover', 'front', 'column', 'article', 'flyer', 'notes', 'end', 'filler', 'back')),
  ADD COLUMN position smallint CONSTRAINT edition_item_position CHECK (position BETWEEN 1 AND 999),
  ADD COLUMN size     text CONSTRAINT edition_item_size CHECK (size IN ('small', 'normal', 'large'));
