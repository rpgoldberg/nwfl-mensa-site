-- 0044_report_tick.sql: COMPOSE C1 (2026-12-17). The Editor's tick that an issue's Treasurer's report agrees with
-- its minutes.
--
--   issue_report_tick  One per edition: the sha256 of the minutes' text the site compared (each minutes piece's item
--                      and version and the text the members' proof prints) and of the report it compared (its period
--                      and four amounts), who ticked and when. The tick counts only while both hashes are those of
--                      the issue as it is now: a later change of the minutes or of the report makes it stop counting
--                      (content/issue-checks.ts). No amount and no text is stored. Written by the Editor or the Admin
--                      while the edition is open, under its row lock (the freeze's lock); never deleted.
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Row security: issue_report_tick holds the ticking officer's sub, and a failing CHECK's DETAIL would carry the
--     whole row, so it is LISTED: RLS ENABLE and FORCE with 0037's one policy (lgn4_grants_only), and such an error
--     reaches the app role and the owner with no DETAIL (test/migrations/report-tick-0044.test.ts).
--   * Foreign-key actions: its one key (edition_id) is NO ACTION both ways. Its check runs with row security off, but
--     its DETAIL holds only the edition's uuid, and it does nothing on delete, so no code runs inside a key action.
--   * Triggers and rules: no trigger, no rule, no function is added.
--   * Domain CHECKs: no domain is added. The CHECKs are table CHECKs: each hash 32 bytes, the sub 1 to 255 characters.
--   * Defaults: the only one is ticked_at DEFAULT now(): it runs in the inserting statement, never inside a key action,
--     and cannot raise.
--   * No other table is touched: edition, its snapshot, its pins and its finals are as they were, so an issue frozen
--     before 0044 reads, prints and publishes exactly as before (C1-8).
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

CREATE TABLE issue_report_tick (
  edition_id     uuid        PRIMARY KEY REFERENCES edition (id),
  minutes_sha256 bytea       NOT NULL CONSTRAINT issue_report_tick_minutes_sha256 CHECK (octet_length(minutes_sha256) = 32),
  report_sha256  bytea       NOT NULL CONSTRAINT issue_report_tick_report_sha256 CHECK (octet_length(report_sha256) = 32),
  ticked_by_sub  text        NOT NULL CONSTRAINT issue_report_tick_by CHECK (char_length(ticked_by_sub) BETWEEN 1 AND 255),
  ticked_at      timestamptz NOT NULL DEFAULT now()
);

-- The app role reads, adds and replaces a tick; it never deletes one or moves it to another edition.
REVOKE ALL ON issue_report_tick FROM nwfl;
GRANT SELECT, INSERT (edition_id, minutes_sha256, report_sha256, ticked_by_sub) ON issue_report_tick TO nwfl;
GRANT UPDATE (minutes_sha256, report_sha256, ticked_by_sub, ticked_at) ON issue_report_tick TO nwfl;

ALTER TABLE issue_report_tick ENABLE ROW LEVEL SECURITY;
ALTER TABLE issue_report_tick FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON issue_report_tick AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
