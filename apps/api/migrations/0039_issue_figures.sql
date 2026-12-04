-- 0039_issue_figures.sql: NEWS-RENDER R3a (2026-12-02). The Treasurer's report and the membership figures of
-- an issue, and the input hashes its freeze binds.
--
--   treasurer_report  One per edition: the period, and the beginning balance, deposits, checks and ending
--                     balance in cents. beginning + deposits - checks = ending (the sum CHECK); deposits and
--                     checks are 0 or more; every amount is under 10^12 cents in size (N4). Written by the
--                     Treasurer or the Admin while the edition is open; printed in the members' copy only (D5,
--                     S12: no visibility column).
--   membership_stats  One per edition: the period, members who joined, members who left, and the total. Counts
--                     only, 0 or more; nothing per member, and no note (S12).
--   edition           frozen_members_input_sha256 and frozen_public_input_sha256: the sha256 of the issue-render/1
--                     input per audience that the Editor looked at before the freeze (S11). The freeze refuses
--                     a stale one and stores both. NULL on editions frozen before 0039.
--   audit_event       subject_kind takes treasurer_report and membership_stats (N4). The rows hold no amount
--                     and no count.
-- Who may write what, and that the edition is still open (under its row lock, the freeze's lock: B2(3)), is
-- the API's rule (content/figures.ts).
--
-- F3 (PLAN H; required until LGN4-GUARD merges):
--   * Foreign keys: both NO ACTION (ON DELETE and ON UPDATE). Their checks run with row security off, but their
--     DETAIL holds only the edition's uuid, and no key does anything on delete, so no code runs inside a key action.
--   * No trigger, no rule, no domain and no function is added. The new CHECKs are table CHECKs (the sum, the
--     signs and bounds, the period's length, the hashes' length, the widened subject kinds).
--   * The only non-constant default is created_at DEFAULT now(): it runs in the inserting statement, never
--     inside a key action, and cannot raise. updated_at has no default (the API sets it).
--   * treasurer_report and membership_stats: a failing CHECK's DETAIL would carry the amounts or counts and the
--     officer's sub, so both are LISTED: RLS ENABLE and FORCE with 0037's one policy (lgn4_grants_only), and the
--     error reaches the app role and the owner with no DETAIL (test/migrations/figures-0039.test.ts).
--   * edition stays NOT_LISTED. Its two new CHECKs (each hash 32 bytes) would, failing, carry the whole edition row
--     in their DETAIL, its title included; none can fail from the API (a sha256 is always 32 bytes, and the API
--     writes no other), and the edition row is one the caller may read in full anyway.
--   Conclusion: nothing here can raise a value-bearing error on a listed table.
--
-- No transaction control here: migrate.sh wraps the file and its ledger row in one psql -1.

SET LOCAL lock_timeout = '5s';

-- 1. The Treasurer's report.
CREATE TABLE treasurer_report (
  edition_id      uuid        PRIMARY KEY REFERENCES edition (id),
  period_label    text        NOT NULL CONSTRAINT treasurer_report_period CHECK (char_length(period_label) BETWEEN 1 AND 120),
  beginning_cents bigint      NOT NULL CONSTRAINT treasurer_report_beginning_bound CHECK (abs(beginning_cents) < 1000000000000),
  deposits_cents  bigint      NOT NULL CONSTRAINT treasurer_report_deposits CHECK (deposits_cents >= 0 AND deposits_cents < 1000000000000),
  checks_cents    bigint      NOT NULL CONSTRAINT treasurer_report_checks CHECK (checks_cents >= 0 AND checks_cents < 1000000000000),
  ending_cents    bigint      NOT NULL CONSTRAINT treasurer_report_ending_bound CHECK (abs(ending_cents) < 1000000000000),
  entered_by_sub  text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL,
  CONSTRAINT treasurer_report_sum CHECK (beginning_cents + deposits_cents - checks_cents = ending_cents)
);
ALTER TABLE treasurer_report ENABLE ROW LEVEL SECURITY;
ALTER TABLE treasurer_report FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON treasurer_report AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- 2. The membership figures.
CREATE TABLE membership_stats (
  edition_id     uuid        PRIMARY KEY REFERENCES edition (id),
  period_label   text        NOT NULL CONSTRAINT membership_stats_period CHECK (char_length(period_label) BETWEEN 1 AND 120),
  entered        integer     NOT NULL CONSTRAINT membership_stats_entered CHECK (entered >= 0),
  exited         integer     NOT NULL CONSTRAINT membership_stats_exited CHECK (exited >= 0),
  total          integer     NOT NULL CONSTRAINT membership_stats_total CHECK (total >= 0),
  entered_by_sub text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL
);
ALTER TABLE membership_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE membership_stats FORCE ROW LEVEL SECURITY;
CREATE POLICY lgn4_grants_only ON membership_stats AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);

-- 3. The input hashes a freeze binds (S11).
ALTER TABLE edition
  ADD COLUMN frozen_members_input_sha256 bytea CONSTRAINT edition_frozen_members_input_sha256 CHECK (octet_length(frozen_members_input_sha256) = 32),
  ADD COLUMN frozen_public_input_sha256  bytea CONSTRAINT edition_frozen_public_input_sha256 CHECK (octet_length(frozen_public_input_sha256) = 32);

-- 4. The audit log: 0031's subjects, plus the two new ones (N4).
ALTER TABLE audit_event DROP CONSTRAINT audit_event_subject_kind_check;
ALTER TABLE audit_event ADD CONSTRAINT audit_event_subject_kind_check
  CHECK (subject_kind IN ('content_item', 'content_version', 'stored_file', 'edition',
                          'event_series', 'event_occurrence', 'venue', 'office', 'office_term',
                          'member_account', 'signup_request', 'redaction_policy', 'redaction_change',
                          'redaction_mark', 'redaction_mark_removal', 'approval_rule', 'link_list',
                          'treasurer_report', 'membership_stats'));
