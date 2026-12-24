// LGN4-RLS (0037): row-level security on every table that holds what a member (or an officer, who is one) types,
// so no error's DETAIL carries a member's value. pg-nwfl logs to csvlog, which writes DETAIL even under
// log_error_verbosity = terse; with RLS on for the erroring role (a non-owner without BYPASSRLS, or the owner under
// FORCE), Postgres builds no "Failing row contains (...)" and no "Key (col)=(value)" at all. The SQLSTATE and the
// constraint's name stay. 0037 gives each listed table ENABLE + FORCE and ONE policy, PERMISSIVE FOR ALL TO PUBLIC
// USING (true) WITH CHECK (true), so the GRANTs alone still decide who reads and writes what.
//   LEAK     each vector (L1-L18 by the writer roles, P1-P10 through the definer paths, with a probe CHECK where the
//            path has no natural violation) puts its fake values into DETAIL at 0036, and at 0037 into no field of
//            the client's error and no column of the csvlog row; the SQLSTATE and the constraint stay (KEEP).
//   PARITY   every role, every table, five commands: the same outcome and row count at 0036, at 0037 and after the
//            rollback.
//   CATALOG  the listed tables, exactly, have both flags and the one policy; no other table has either.
//   ROLLBACK apps/api/rollback/lgn4_rls_off.sql, applied as the next number, restores 0036's catalog (but the one
//            function 0037 rewrote, member_account_delete_only_reopened, whose message keeps no sub) and its leaks.
//   LOCK     0037 waits 5 s at most for any lock, then fails whole and applies nothing.
//   PLAN     the search read's plan is the same before and after.
//   TYPED ADDRESS  through the API at the head: a taken or malformed web address is refused before the insert.
// Every subject and value here is made up. Each case's fake values carry its own tag (LGN4L1x, ...), and every value
// is bound as $n, so the statement text the log keeps never holds one.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContentKind, ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { searchSql } from '../../src/search/sql.js';
import { type Api, as as callerFor, insertId, startApi } from '../helpers/api.js';
import { paragraph, publishItem, text } from '../helpers/content.js';
import { APP, APP_PW, MIGRATOR, MIGRATOR_PW, WORKER, WORKER_PW, asSuper, dockerExec, dropDatabase, freshDatabase, live, migrate, url, urlFor } from '../helpers/pg.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATION = path.join(API, 'migrations', '0037_rls.sql');
const ROLLBACK = path.join(API, 'rollback', 'lgn4_rls_off.sql');

/** The verifier's role (fc creates it; it owns schema verifier and holds nothing in public). */
const VERIFIER = 'nwfl_verifier';
const VERIFIER_PW = 'verifier-pw';

/** Tier 1 (member identifiers and personal data) and Tier 2 (free text an officer types, officers' subs). */
export const LISTED = [
  'approval_rule',
  'approval_rule_change',
  'audit_event',
  'content_link_check',
  'content_version',
  'content_version_editor',
  'event_occurrence',
  'event_series',
  'member_account',
  'office_term',
  'pdf_link',
  'pdf_link_status',
  'pdf_original',
  'redaction_change',
  'redaction_mark',
  'redaction_mark_removal',
  'redaction_policy',
  'search_item_members',
  'search_item_public',
  'search_page_members',
  'search_page_public',
  'signup_request',
  'stored_file',
  'venue',
].sort();

/**
 * Tables left as they are: ids, hashes, enums, times and structural labels only (inventory Tier 3), and the
 * migration ledger. A new table whose columns look member-typed must be added to LISTED (and a 0037-shaped
 * migration) or here, with the reason.
 */
const NOT_LISTED = [
  // Slug, kind and state; the title lives on content_version. CreateItem checks the
  // slug first (TYPED ADDRESS, below).
  'content_item',
  'edition', // an issue's slug and title, printed in the newsletter
  'edition_calendar_range',
  'edition_item',
  'office', // an office's title and role alias, a role address
  'pdf_copy', // bytes of the redacted copy, hashes, the engine's or gate's reason code
  'pdf_copy_link',
  'pdf_regen',
  'policy_change_epoch',
  'publication_ledger', // inputs hold mark ids, policy cells, hashes and the engine
  'publication_ledger_head',
  'redaction_mark_anchor',
  'schema_migrations',
  'signup_claim_release', // request id, kind and time: never a number, a name or an email
  'tenant',
  'version_rerecorded',
];

const ADMIN = ['nwfl-members', 'nwfl-admin'];
const OFFICER = ['nwfl-members', 'nwfl-officers'];
const LOADER = 'system:issue-loader';
const sha = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();
const linkId = (n: number): string => `${'b'.repeat(24)}${'abcdefghijklmnopqrstuvwxyz234567'[Math.floor(n / 32)]}${'abcdefghijklmnopqrstuvwxyz234567'[n % 32]}`;

type Role = 'app' | 'worker' | 'owner' | 'verifier';
type Phase = 'p0036' | 'p0037' | 'pback';

interface Clients {
  app: pg.Client;
  worker: pg.Client;
  owner: pg.Client;
  verifier: pg.Client;
  root: pg.Client;
  pool: pg.Pool;
}

/** One vector: its role, its bound statement, and what it must fail with. */
interface Case {
  id: string;
  as: Role;
  sql: string;
  /** Prepared once, at 0036: the rows the vector needs, and its bound values. */
  values: (s: Seeded, c: Clients) => Promise<unknown[]>;
  code: string;
  /** The constraint the error names (err.constraint, and the message); for a NOT NULL, the column instead. */
  constraint?: string;
  column?: string;
  /** A definer path: the error's CONTEXT names this function. */
  definer?: string;
}

interface Outcome {
  code: string;
  constraint?: string | undefined;
  column?: string | undefined;
  message?: string | undefined;
  detail?: string | undefined;
  hint?: string | undefined;
  where?: string | undefined;
  internalQuery?: string | undefined;
}

interface Seeded {
  office: string;
  item: string;
  version: string;
  file: string;
  loaderVersion: string;
  bareFile: string;
  link: string;
  serial: number;
}

/** The tag every fake value of a case carries. */
const tag = (id: string): string => `LGN4${id}x`;
const pad = (start: string, length: number): string => start.padEnd(length, 'q');

/** Fields of an error a log line or a client would show. */
const FIELDS = ['message', 'detail', 'hint', 'where', 'internalQuery'] as const;
const leakedIn = (o: Outcome, id: string): string[] => FIELDS.filter((f) => o[f]?.includes(tag(id)));

/** A CSV row parser for csvlog: quoted fields, doubled quotes, newlines inside quotes. */
function csvRows(textIn: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < textIn.length; i += 1) {
    const ch = textIn[i] as string;
    if (quoted) {
      if (ch === '"' && textIn[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
/** csvlog's columns (PG 13+): sql_state_code 12, message 13, detail 14, hint 15, internal_query 16, context 18, query 19, application_name 22. */
const CSV = { state: 12, message: 13, detail: 14, hint: 15, internal: 16, context: 18, query: 19, app: 22 } as const;

// The vectors. L: natural violations by each writer role and definer. P: the probe CHECKs on definer paths (probe database only).
const L: Case[] = [
  {
    id: 'L1',
    as: 'app',
    sql: `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, $2, $3, $4, $5, $6)`,
    values: () => Promise.resolve([`${tag('L1')}-sub`, `${tag('L1')} Pat`, `${tag('L1')}-noat`, `${tag('L1')}first`, `${tag('L1')}last`, '9990101']),
    code: '23514',
    constraint: 'signup_request_email_check',
  },
  {
    id: 'L2',
    as: 'app',
    sql: `INSERT INTO signup_request (sub, display_name, email) VALUES ($1, $2, $3)`,
    values: async (_s, c) => {
      const values = [`${tag('L2')}-sub`, `${tag('L2')} Pat`, `${tag('L2')}@example.org`];
      await c.app.query(`INSERT INTO signup_request (sub, display_name, email) VALUES ($1, $2, $3)`, values);
      return values;
    },
    code: '23505',
    constraint: 'signup_request_one_open_per_sub',
  },
  {
    id: 'L3',
    as: 'app',
    sql: `INSERT INTO signup_request (sub, display_name, email, first_name, last_name) VALUES ($1, $2, $3, $4, $5)`,
    values: () => Promise.resolve([null, `${tag('L3')} Pat`, `${tag('L3')}@example.org`, `${tag('L3')}first`, `${tag('L3')}last`]),
    code: '23502',
    column: 'sub',
  },
  {
    id: 'L4',
    as: 'app',
    sql: `UPDATE signup_request SET verification = 'verified_local' WHERE id = $1`,
    values: async (_s, c) => [await signup(c, `${tag('L4')}-sub`, tag('L4'))],
    code: '23514',
    constraint: 'signup_request_verified_on',
  },
  {
    id: 'L5',
    as: 'app',
    sql: `SELECT * FROM signup_request_erase($1, $2, $3, NULL)`,
    values: async (_s, c) => [await approved(c, `${tag('L5')}-sub`, tag('L5'), '9990105'), 'L'.repeat(256), ADMIN],
    code: '23514',
    constraint: 'signup_request_erased_by_sub_check',
    definer: 'signup_request_erase',
  },
  {
    id: 'L6',
    as: 'app',
    sql: `SELECT * FROM signup_request_erase($1, $2, $3, $4)`,
    values: async (_s, c) => [await approved(c, 'lgn4-l6-member', 'Pat', '9990106'), `${tag('L6')}-admin`, [...ADMIN, `${tag('L6')}-group`], `${tag('L6')}-not-hex`],
    code: '23514',
    constraint: 'audit_event_trace_id_check',
    definer: 'signup_request_erase',
  },
  {
    id: 'L7',
    as: 'app',
    sql: `SELECT signup_request_correct_number($1, '9990777', 'typed_wrong', $2, $3, $4)`,
    values: async (_s, c) => [await approved(c, 'lgn4-l7-member', 'Pat', '9990107'), `${tag('L7')}-admin`, ADMIN, `${tag('L7')}-not-hex`],
    code: '23514',
    constraint: 'audit_event_trace_id_check',
    definer: 'signup_request_correct_number',
  },
  {
    id: 'L8',
    as: 'app',
    sql: `INSERT INTO audit_event (actor_kind, actor_sub, actor_groups, action, subject_kind, subject_id, payload) VALUES ('user', $1, $2, 'save', 'content_item', $3, $4)`,
    values: (s) => Promise.resolve([`${tag('L8')}-sub`, [`${tag('L8')}-group`], s.item, JSON.stringify({ membership_number: `${tag('L8')}-123` })]),
    code: '23514',
    constraint: 'audit_event_no_membership_inputs',
  },
  {
    id: 'L9',
    as: 'app',
    sql: `INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`,
    values: async (_s, c) => {
      await c.app.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup')`, [`${tag('L9')}-sub`]);
      return [`${tag('L9')}-sub`];
    },
    code: '23505',
    constraint: 'member_account_pkey',
  },
  {
    id: 'L10',
    as: 'app',
    sql: `INSERT INTO member_account (sub, status, route) VALUES ($1, 'member', 'signup')`,
    values: () => Promise.resolve([`${tag('L10')}-sub`]),
    code: '23514',
    constraint: 'member_account_member_was_approved',
  },
  {
    id: 'L11',
    as: 'app',
    sql: `INSERT INTO content_version_editor (version_id, subject) VALUES ($1, $2)`,
    values: async (s, c) => {
      await c.app.query(`INSERT INTO content_version_editor (version_id, subject) VALUES ($1, $2)`, [s.loaderVersion, `${tag('L11')}-sub`]);
      return [s.loaderVersion, `${tag('L11')}-sub`];
    },
    code: '23505',
    constraint: 'content_version_editor_pkey',
  },
  {
    id: 'L12',
    as: 'app',
    sql: `SELECT redaction_mark_add('content_item', $1, 'body', $2, 'member_phone', 'lgn4-l12-officer', $3, NULL)`,
    values: (s) => Promise.resolve([s.item, ` ${tag('L12')} Pat Example 555-0100 `, OFFICER]),
    code: '23514',
    constraint: 'redaction_mark_quote_trimmed',
    definer: 'redaction_mark_add',
  },
  {
    id: 'L13',
    as: 'app',
    sql: `SELECT pdf_links_attach($1, $2::jsonb, 'LINKS', $3, $4, NULL)`,
    values: (s) =>
      Promise.resolve([
        s.bareFile,
        JSON.stringify([{ id: linkId(13), page: 1, rect: [72, 600, 200, 612], url: `mailto:${tag('L13')}@example.org`, host: 'other.example.net', kind: 'mail', confirm: false }]),
        sha('lgn4 links'),
        LOADER,
      ]),
    code: '23514',
    constraint: 'pdf_link_mail',
    definer: 'pdf_links_attach',
  },
  {
    id: 'L14',
    as: 'app',
    // The fixture switched content to one_approver, so this asks for the switch back.
    sql: `SELECT * FROM approval_rule_set('content', 'two_person', $1, 'lgn4-l14-admin', $2, $3)`,
    values: () => Promise.resolve([`${tag('L14')} reason Pat Example`, ['nwfl-members', 'nwfl-admin'], `${tag('L14')}-not-hex`]),
    code: '23514',
    constraint: 'approval_rule_change_trace_id_check',
    definer: 'approval_rule_set',
  },
  {
    id: 'L15',
    as: 'app',
    sql: `SELECT * FROM redaction_propose('nwflorida', 'public', 'member_name', 'blur', $1, $2, NULL)`,
    values: () => Promise.resolve([`${tag('L15')}-sub`, OFFICER]),
    code: '23514',
    constraint: 'redaction_change_actions_allowed',
    definer: 'redaction_propose',
  },
  {
    id: 'L16',
    as: 'app',
    sql: `INSERT INTO content_version (item_id, n, title, body_src, on_behalf_of, created_by_sub, acting_office_id) VALUES ($1, 99, $2, $3, $4, $5, $6)`,
    values: (s) => Promise.resolve([s.item, pad(tag('L16'), 201), `${tag('L16')} body`, `${tag('L16')} Pat Example`, `${tag('L16')}-sub`, s.office]),
    code: '23514',
    constraint: 'content_version_title_check',
  },
  {
    id: 'L17',
    as: 'app',
    sql: `INSERT INTO content_link_check (item_id, url, source, answer, note, by_sub) VALUES ($1, $2, 'machine', 'ok', $3, $4)`,
    values: (s) => Promise.resolve([s.item, `https://example.org/${tag('L17')}`, pad(tag('L17'), 2001), `${tag('L17')}-sub`]),
    code: '23514',
    constraint: 'content_link_check_note_check',
  },
  {
    id: 'L18a',
    as: 'app',
    sql: `INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, $2, current_date, 'active')`,
    values: (s) => Promise.resolve([s.office, pad(tag('L18a'), 121)]),
    code: '23514',
    constraint: 'office_term_holder_display_name_check',
  },
  {
    id: 'L18b',
    as: 'app',
    sql: `INSERT INTO venue (kind, name, business_address, city, area, accessibility_note) VALUES ('business', $1, $2, $3, 'okaloosa', $4)`,
    values: () => Promise.resolve([pad(tag('L18b'), 121), `${tag('L18b')} 1 Example Way`, `${tag('L18b')}city`, `${tag('L18b')} ramp`]),
    code: '23514',
    constraint: 'venue_name_check',
  },
  {
    id: 'L18c',
    as: 'app',
    sql: `INSERT INTO event_series (slug, title, category, recurrence, area, description, cadence_label, starts_on) VALUES ('lgn4-l18c', $1, 'lunch', 'FREQ=MONTHLY', 'okaloosa', $2, $3, current_date)`,
    values: () => Promise.resolve([pad(tag('L18c'), 121), `${tag('L18c')} at Pat's`, `${tag('L18c')} monthly`]),
    code: '23514',
    constraint: 'event_series_title_check',
  },
  {
    id: 'L18d',
    as: 'app',
    sql: `INSERT INTO event_occurrence (title, starts_at, detail, status_note, visibility) VALUES ($1, now(), $2, $3, 'public')`,
    values: () => Promise.resolve([pad(tag('L18d'), 121), `${tag('L18d')} detail`, `${tag('L18d')} note`]),
    code: '23514',
    constraint: 'event_occurrence_title_check',
  },
  {
    id: 'L18e',
    as: 'app',
    sql: `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, $3, 'application/pdf', 10, $4, 'public')`,
    values: (s) => Promise.resolve([s.loaderVersion, `lgn4-l18e-${s.serial}`, pad(tag('L18e'), 201), sha('l18e')]),
    code: '23514',
    constraint: 'stored_file_filename_check',
  },
];

/** The probe CHECKs (owner, NOT VALID), one per table a definer path writes with no natural violation. */
const PROBES: { table: string; check: string }[] = [
  { table: 'signup_request', check: `sub NOT LIKE '${tag('P1')}%' OR first_name IS NOT NULL` },
  { table: 'member_account', check: `NOT (sub LIKE '${tag('P2')}%' AND status = 'removed')` },
  { table: 'redaction_mark', check: `NOT (quote LIKE '${tag('P3')}%' AND status = 'removed')` },
  { table: 'redaction_mark_removal', check: `position('${tag('P4')}' in proposed_by_sub) = 0` },
  { table: 'pdf_link_status', check: `position('${tag('P5')}' in by_sub) = 0` },
  { table: 'redaction_policy', check: `position('${tag('P6')}' in coalesce(updated_by_sub, '')) = 0` },
  { table: 'pdf_original', check: `position('${tag('P7')}' in stored_by_sub) = 0` },
  { table: 'search_item_public', check: `position('${tag('P8')}' in title) = 0` },
  { table: 'search_page_members', check: `position('${tag('P9')}' in text) = 0` },
  { table: 'approval_rule', check: `position('${tag('P10')}' in coalesce(set_by_sub, '')) = 0` },
];

const P: Case[] = [
  {
    id: 'P1',
    as: 'app',
    sql: `UPDATE member_account SET status = 'removed', removed_at = now() WHERE sub = $1`,
    values: async (_s, c) => {
      await approved(c, `${tag('P1')}-sub`, tag('P1'), '9990201');
      return [`${tag('P1')}-sub`];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'signup_request_erase_profile',
  },
  {
    id: 'P2',
    as: 'app',
    sql: `SELECT * FROM signup_request_erase($1, 'lgn4-p2-admin', $2, NULL)`,
    values: async (_s, c) => [await approved(c, `${tag('P2')}-sub`, 'Pat', '9990202'), ADMIN],
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'signup_request_erase',
  },
  {
    id: 'P3',
    as: 'app',
    sql: `SELECT redaction_mark_approve_removal($1, 'lgn4-p3-second', $2, NULL)`,
    values: async (s, c) => {
      const mark = (await c.app.query<{ id: string }>(`SELECT (redaction_mark_add('content_item', $1, 'body', $2, 'member_name', 'lgn4-p3-officer', $3, NULL)).id`, [s.item, `${tag('P3')} quote`, OFFICER])).rows[0]!.id;
      const removal = (await c.app.query<{ id: string }>(`SELECT (redaction_mark_propose_removal($1, 'lgn4-p3-first', $2, NULL)).id`, [mark, OFFICER])).rows[0]!.id;
      return [removal, OFFICER];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'redaction_mark_approve_removal',
  },
  {
    id: 'P4',
    as: 'app',
    sql: `SELECT redaction_mark_propose_removal($1, $2, $3, NULL)`,
    values: async (s, c) => {
      const mark = (await c.app.query<{ id: string }>(`SELECT (redaction_mark_add('content_item', $1, 'body', 'lgn4 p4 quote', 'member_name', 'lgn4-p4-officer', $2, NULL)).id`, [s.item, OFFICER])).rows[0]!.id;
      return [mark, `${tag('P4')}-officer`, OFFICER];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'redaction_mark_propose_removal',
  },
  {
    id: 'P5',
    as: 'app',
    sql: `SELECT pdf_link_disable($1, 'checker_dead', $2, NULL)`,
    values: (s) => Promise.resolve([s.link, `${tag('P5')}-sub`]),
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'pdf_link_disable',
  },
  {
    id: 'P6',
    as: 'app',
    sql: `SELECT * FROM redaction_approve($1, $2, $3, NULL)`,
    values: async (_s, c) => {
      const change = (await c.app.query<{ id: string }>(`SELECT (redaction_propose('nwflorida', 'public', 'member_address', 'show', 'lgn4-p6-first', $1, NULL)).id`, [OFFICER])).rows[0]!.id;
      return [change, `${tag('P6')}-second`, OFFICER];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'redaction_set_cell',
  },
  {
    id: 'P7',
    as: 'app',
    sql: `SELECT pdf_original_put($1, $2, $3, $4, NULL)`,
    values: async (s, c) => {
      const bytes = Buffer.from('%PDF-1.7\n% lgn4 p7\n%%EOF\n', 'latin1');
      const file = await storedFile(c, s, s.loaderVersion, bytes, false);
      return [file, bytes, `${tag('P7')}-sub`, OFFICER];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'pdf_original_put',
  },
  {
    id: 'P8',
    as: 'app',
    sql: `SELECT search_item_put($1, 'public', $2, $3, 'lgn4 p8 text')`,
    values: async (s, c) => {
      const made = await article(c, s, 'p8');
      await serve(c, 'content_version', made.versionId, 'public', sha('lgn4-p8'));
      return [made.versionId, sha('lgn4-p8'), `${tag('P8')} title`];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'search_item_put',
  },
  {
    id: 'P9',
    as: 'worker',
    sql: `SELECT search_page_put($1, 'members', $2, 1, $3::text[], ARRAY[''])`,
    values: async (s, c) => {
      const file = await fileItem(c, s, 'p9');
      await serve(c, 'stored_file', file, 'members', sha('lgn4-p9'));
      return [file, sha('lgn4-p9'), [`${tag('P9')} page`]];
    },
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'search_page_put',
  },
  {
    id: 'P10',
    as: 'app',
    sql: `SELECT * FROM approval_rule_set('redaction_policy', 'one_approver', 'lgn4 p10 reason', $1, $2, NULL)`,
    values: () => Promise.resolve([`${tag('P10')}-admin`, ADMIN]),
    code: '23514',
    constraint: 'lgn4_probe',
    definer: 'approval_rule_set',
  },
];

// Fixture writers, all as the app role (the worker's own search put aside), the way the API writes.
async function signup(c: Clients, sub: string, name: string, number: string | null = null): Promise<string> {
  const { rows } = await c.app.query<{ id: string }>(
    `INSERT INTO signup_request (sub, display_name, email, first_name, last_name, membership_number) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [sub, `${name} Pat`, `${name.toLowerCase()}@example.org`, `${name}first`, `${name}last`, number],
  );
  await c.app.query(`INSERT INTO member_account (sub, status, route) VALUES ($1, 'pending', 'signup') ON CONFLICT (sub) DO NOTHING`, [sub]);
  return rows[0]!.id;
}
async function approved(c: Clients, sub: string, name: string, number: string): Promise<string> {
  const id = await signup(c, sub, name, number);
  await c.app.query(`UPDATE signup_request SET decision = 'approved', decided_at = now(), decided_by_sub = 'lgn4-officer' WHERE id = $1`, [id]);
  await c.app.query(`UPDATE member_account SET status = 'member', approved_by_sub = 'lgn4-officer', approved_at = now(), verified_on = current_date WHERE sub = $1`, [sub]);
  return id;
}
async function storedFile(c: Clients, s: Seeded, version: string, bytes: Buffer, stored: boolean, writer = 'sub-author'): Promise<string> {
  s.serial += 1;
  const file = (
    await c.app.query<{ id: string }>(
      `INSERT INTO stored_file (version_id, object_key, filename, mime_type, size_bytes, sha256, audience) VALUES ($1, $2, 'i.pdf', 'application/pdf', $3, $4, 'public') RETURNING id`,
      [version, `lgn4-${s.serial}`, bytes.length, sha(bytes)],
    )
  ).rows[0]!.id;
  if (stored) await c.app.query(`SELECT pdf_original_put($1, $2, $3, $4, NULL)`, [file, bytes, writer, OFFICER]);
  return file;
}
const serve = (c: Clients, kind: string, subject: string, audience: string, output: Buffer) =>
  c.app.query(`SELECT publication_ledger_record($1, $2, $3, $4, $5, 0)`, [kind, subject, audience, output, { v: 1, served: 'copy' }]);
const article = (c: Clients, s: Seeded, slug: string, files?: { objectKey: string; audience: 'public'; bytes: Buffer }[]) =>
  publishItem(c.pool, { slug: `lgn4-${slug}`, officeId: s.office, title: 'Synthetic picnic news', body: { blocks: [paragraph(text('The synthetic picnic is on.'))] }, ...(files ? { files } : {}) });
async function fileItem(c: Clients, s: Seeded, slug: string): Promise<string> {
  const bytes = Buffer.from(`synthetic lgn4 file ${slug}`);
  const made = await article(c, s, slug, [{ objectKey: `lgn4-${slug}.pdf`, audience: 'public', bytes }]);
  const file = (await c.app.query<{ id: string }>(`SELECT id FROM stored_file WHERE version_id = $1`, [made.versionId])).rows[0]!.id;
  await c.app.query(`SELECT pdf_original_put($1, $2, 'sub-author', $3, NULL)`, [file, bytes, OFFICER]);
  return file;
}

/** The fixture every vector and the parity matrix read: at least one row in every listed table. */
async function seed(c: Clients): Promise<Seeded> {
  const office = (await c.app.query<{ id: string }>(`INSERT INTO office (slug, title, kind) VALUES ('lgn4-editor', 'Newsletter Editor', 'appointed') RETURNING id`)).rows[0]!.id;
  const s: Seeded = { office, item: '', version: '', file: '', loaderVersion: '', bareFile: '', link: '', serial: 0 };
  const made = await article(c, s, 'item');
  s.item = made.itemId;
  s.version = made.versionId;
  s.file = await fileItem(c, s, 'file');
  // The issue loader's own draft, with two stored PDFs: one gets its links, one stays bare for L13.
  const loaderItem = (await c.app.query<{ id: string }>(`INSERT INTO content_item (slug, kind, office_id) VALUES ('lgn4-issue', 'document', $1) RETURNING id`, [office])).rows[0]!.id;
  s.loaderVersion = (
    await c.app.query<{ id: string }>(`INSERT INTO content_version (item_id, n, title, created_by_sub, acting_office_id) VALUES ($1, 1, 'Issue', $2, $3) RETURNING id`, [loaderItem, LOADER, office])
  ).rows[0]!.id;
  const linked = await storedFile(c, s, s.loaderVersion, Buffer.from('%PDF-1.7\n% lgn4 linked\n%%EOF\n', 'latin1'), true, LOADER);
  s.bareFile = await storedFile(c, s, s.loaderVersion, Buffer.from('%PDF-1.7\n% lgn4 bare\n%%EOF\n', 'latin1'), true, LOADER);
  s.link = linkId(1);
  await c.app.query(`SELECT pdf_links_attach($1, $2::jsonb, 'LINKS', $3, $4, NULL)`, [
    linked,
    JSON.stringify([{ id: s.link, page: 1, rect: [72, 700, 300, 714.5], url: 'https://example.org/lgn4', host: 'example.org', kind: 'web', confirm: false }]),
    sha('lgn4 links'),
    LOADER,
  ]);
  // Rows in the rest of the listed tables.
  await c.app.query(`INSERT INTO content_version_editor (version_id, subject) VALUES ($1, 'lgn4-editor-sub')`, [s.loaderVersion]);
  await c.app.query(`INSERT INTO content_link_check (item_id, url, source, answer, by_sub) VALUES ($1, 'https://example.org/lgn4', 'machine', 'ok', 'svc-nwfl-linkcheck')`, [s.item]);
  await c.app.query(`INSERT INTO office_term (office_id, holder_display_name, starts_on, status) VALUES ($1, 'Pat Example', current_date, 'active')`, [office]);
  const venue = (await c.app.query<{ id: string }>(`INSERT INTO venue (kind, name, city, area) VALUES ('business', 'Example Diner', 'Example City', 'okaloosa') RETURNING id`)).rows[0]!.id;
  const series = (
    await c.app.query<{ id: string }>(
      `INSERT INTO event_series (slug, title, category, recurrence, area, default_venue_id, starts_on) VALUES ('lgn4-lunch', 'Lunch', 'lunch', 'FREQ=MONTHLY', 'okaloosa', $1, current_date) RETURNING id`,
      [venue],
    )
  ).rows[0]!.id;
  await c.app.query(`INSERT INTO event_occurrence (series_id, starts_at, venue_id, visibility) VALUES ($1, now() + interval '7 days', $2, 'public')`, [series, venue]);
  await c.app.query(`SELECT redaction_mark_add('content_item', $1, 'body', 'Pat Example', 'member_name', 'lgn4-officer', $2, NULL)`, [s.item, OFFICER]);
  const mark = (await c.app.query<{ id: string }>(`SELECT (redaction_mark_add('content_item', $1, 'body', 'Sam Sample', 'member_name', 'lgn4-officer', $2, NULL)).id`, [s.item, OFFICER])).rows[0]!.id;
  await c.app.query(`SELECT redaction_mark_propose_removal($1, 'lgn4-officer-a', $2, NULL)`, [mark, OFFICER]);
  await c.app.query(`SELECT redaction_propose('nwflorida', 'members', 'member_phone', 'redact', 'lgn4-officer-a', $1, NULL)`, [OFFICER]);
  await c.app.query(`SELECT * FROM approval_rule_set('content', 'one_approver', 'a made-up reason', 'lgn4-admin', $1, NULL)`, [ADMIN]);
  // Both audiences' search rows.
  const searched = await article(c, s, 'searched');
  for (const audience of ['public', 'members']) {
    await serve(c, 'content_version', searched.versionId, audience, sha(`lgn4-item-${audience}`));
    await c.app.query(`SELECT search_item_put($1, $2, $3, 'Picnic', 'the synthetic picnic is on')`, [searched.versionId, audience, sha(`lgn4-item-${audience}`)]);
    const file = await fileItem(c, s, `paged-${audience}`);
    await serve(c, 'stored_file', file, audience, sha(`lgn4-page-${audience}`));
    await c.worker.query(`SELECT search_page_put($1, $2, $3, 1, ARRAY['a synthetic picnic page'], ARRAY[''])`, [file, audience, sha(`lgn4-page-${audience}`)]);
  }
  await approved(c, 'lgn4-member', 'Pat', '9990001');
  return s;
}

const IGNORABLE = new Set(['42710', '23505']);
async function ensureVerifier(): Promise<void> {
  await asSuper(async (client) => {
    try {
      await client.query(`CREATE ROLE ${VERIFIER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${VERIFIER_PW}'`);
    } catch (error) {
      if (!IGNORABLE.has((error as { code?: string }).code ?? '')) throw error;
    }
  });
}

async function connect(db: string): Promise<Clients> {
  const target = new URL(url as string);
  target.pathname = `/${db}`;
  const c: Clients = {
    app: new pg.Client({ connectionString: urlFor(APP, APP_PW, db) }),
    worker: new pg.Client({ connectionString: urlFor(WORKER, WORKER_PW, db) }),
    owner: new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) }),
    verifier: new pg.Client({ connectionString: urlFor(VERIFIER, VERIFIER_PW, db) }),
    root: new pg.Client({ connectionString: target.toString() }),
    pool: new pg.Pool({ connectionString: urlFor(APP, APP_PW, db), max: 2 }),
  };
  c.pool.on('error', () => undefined);
  await Promise.all([c.app.connect(), c.worker.connect(), c.owner.connect(), c.verifier.connect(), c.root.connect()]);
  return c;
}
async function disconnect(c: Clients | undefined): Promise<void> {
  if (c === undefined) return;
  await Promise.all([c.app.end(), c.worker.end(), c.owner.end(), c.verifier.end(), c.root.end()]);
  await c.pool.end();
}

const RUN = randomBytes(3).toString('hex');
const appName = (phase: Phase, id: string): string => `lgn4-${RUN}-${phase}-${id}`;

async function runCase(c: Clients, k: Case, values: unknown[], phase: Phase): Promise<Outcome> {
  const client = c[k.as];
  await client.query(`SELECT set_config('application_name', $1, false)`, [appName(phase, k.id)]);
  try {
    await client.query(k.sql, values);
    return { code: 'ok' };
  } catch (error) {
    const e = error as pg.DatabaseError;
    return { code: e.code ?? 'no-code', constraint: e.constraint, column: e.column, message: e.message, detail: e.detail, hint: e.hint, where: e.where, internalQuery: e.internalQuery };
  } finally {
    await client.query(`SELECT set_config('application_name', 'lgn4-idle', false)`);
  }
}

/**
 * A temp copy, in the database's container, of the migrations of `source` numbered below `below`. Every phase migrates a
 * tree pinned this way, never the live one, so a later migration in the repo changes nothing here (F1).
 */
async function migrationsDir(name: string, below: number, source = '/repo/migrations'): Promise<string> {
  const dir = `/tmp/${name}`;
  const run = await dockerExec([
    'sh',
    '-c',
    `rm -rf ${dir} && mkdir -p ${dir} && cp ${source}/*.sql ${dir}/ && for f in ${dir}/*.sql; do n=$(basename "$f"); n=\${n%%_*}; if [ "$n" -ge ${below} ]; then rm "$f"; fi; done`,
  ]);
  if (run.code !== 0) throw new Error(`could not copy the migrations: ${run.stderr}`);
  return dir;
}

/** Copies `from` into `dir` as the next number after the highest there (max+1, never a fixed one); returns its file name. */
async function addNext(dir: string, from: string, label: string): Promise<string> {
  const run = await dockerExec([
    'sh',
    '-c',
    `n=$(ls ${dir} | sed -n 's/^\\([0-9][0-9][0-9][0-9]\\)_.*\\.sql$/\\1/p' | sort -n | tail -1) && f=$(printf '%04d_${label}.sql' "$(expr "$n" + 1)") && cp ${from} ${dir}/$f && echo "$f"`,
  ]);
  if (run.code !== 0) throw new Error(`could not add ${from}: ${run.stderr}`);
  return run.stdout.trim();
}

/**
 * The file name the next free number gets in a tree pinned at `pinned` (its migrations numbered up to and including it), read
 * from the repo's own migrations on this side, never from the container's copy: so a later migration in the repo (0038 and
 * on) never moves it, and a tree that kept one would go red (R2, item 19: no hard-coded "0038").
 */
function nextAfter(pinned: number, label: string): string {
  const numbers = readdirSync(path.join(API, 'migrations'))
    .map((f) => /^(\d{4})_.*\.sql$/.exec(f)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .filter((n) => n <= pinned);
  return `${String(Math.max(...numbers) + 1).padStart(4, '0')}_${label}.sql`;
}

/**
 * The repo's migrations plus one benign later file (SELECT 1) at max+1: every phase reads its tree from here, so each run
 * is the case of a later migration existing (F1, the recheck's benign 0038), and pinning or numbering that slips goes red.
 */
async function laterTree(name: string): Promise<{ dir: string; later: string }> {
  const dir = await migrationsDir(name, 10_000);
  const seedFile = await dockerExec(['sh', '-c', `printf 'SELECT 1;\\n' > /tmp/${name}-later.sql`]);
  if (seedFile.code !== 0) throw new Error(`could not write the later file: ${seedFile.stderr}`);
  return { dir, later: await addNext(dir, `/tmp/${name}-later.sql`, 'lgn4_later_benign') };
}

// What the catalog says about RLS, functions, constraints and triggers, by name (OIDs differ between databases).
interface Catalog {
  classes: Record<string, unknown>[];
  policies: Record<string, unknown>[];
  procs: Record<string, unknown>[];
  constraints: Record<string, unknown>[];
  triggers: Record<string, unknown>[];
}
async function catalog(root: pg.Client): Promise<Catalog> {
  const q = async (sql: string) => (await root.query<Record<string, unknown>>(sql)).rows;
  return {
    classes: await q(
      `SELECT relname, relrowsecurity, relforcerowsecurity, relacl::text AS acl FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY relname`,
    ),
    policies: await q(
      `SELECT polrelid::regclass::text AS rel, polname, polcmd, polpermissive, polroles::regrole[]::text AS roles, pg_get_expr(polqual, polrelid) AS qual,
              pg_get_expr(polwithcheck, polrelid) AS withcheck FROM pg_policy ORDER BY 1, 2`,
    ),
    procs: await q(
      `SELECT oid::regprocedure::text AS fn, md5(prosrc) AS src, prosecdef, proacl::text AS acl, proconfig::text AS config FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`,
    ),
    constraints: await q(`SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`),
    triggers: await q(`SELECT tgrelid::regclass::text AS rel, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`),
  };
}

/** Every role, every public table but the ledger, five commands, each rolled back: the outcome and the row count. */
async function parity(c: Clients, tables: string[], columns: Record<string, Record<Role, string | null>>): Promise<string[]> {
  const out: string[] = [];
  const roles: Role[] = ['app', 'worker', 'owner', 'verifier'];
  for (const table of tables) {
    for (const role of roles) {
      const client = c[role];
      const column = columns[table]?.[role] ?? null;
      const first = columns[table]?.owner as string;
      const commands: [string, string][] = [
        ['COUNT', `SELECT count(*) AS n FROM ${table}`],
        ['COUNTCOL', `SELECT count(${column ?? first}) AS n FROM ${table}`],
        ['LOCK', `SELECT 1 FROM ${table} FOR UPDATE`],
        ['UPDATE', `UPDATE ${table} SET ${first} = ${first}`],
        ['DELETE', `DELETE FROM ${table}`],
        ['INSERT', `INSERT INTO ${table} SELECT * FROM ${table} WHERE false`],
      ];
      for (const [label, sql] of commands) {
        await client.query('BEGIN');
        try {
          const result = await client.query<{ n?: string }>(sql);
          out.push(`${table} ${role} ${label}: ok ${result.rows[0]?.n ?? result.rowCount}`);
        } catch (error) {
          out.push(`${table} ${role} ${label}: ${(error as { code?: string }).code ?? 'no-code'}`);
        } finally {
          await client.query('ROLLBACK');
        }
      }
    }
  }
  return out;
}

/** The search read, as the app role, with sequential scans off so the indexes' use shows. */
async function searchPlans(app: pg.Client): Promise<string[]> {
  const plans: string[] = [];
  for (const audience of ['public', 'members'] as const) {
    await app.query('BEGIN');
    try {
      await app.query('SET LOCAL enable_seqscan = off');
      const { rows } = await app.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${searchSql(audience)}`, ['picnic', 10]);
      plans.push(rows.map((r) => r['QUERY PLAN']).join('\n'));
    } finally {
      await app.query('ROLLBACK');
    }
  }
  return plans;
}

/** Every csvlog row of this run, by application name (all log files, so a rotation cannot hide one). */
async function logRows(): Promise<Map<string, string[][]>> {
  return asSuper(async (client) => {
    const destination = (await client.query<{ d: string }>(`SELECT current_setting('log_destination') AS d, current_setting('logging_collector') AS c`)).rows[0]!.d;
    if (!destination.split(',').map((d) => d.trim()).includes('csvlog')) throw new Error('the test database logs no csvlog: start it with scripts/test-db.sh');
    const dir = (await client.query<{ d: string }>(`SELECT current_setting('log_directory') AS d`)).rows[0]!.d;
    const by = new Map<string, string[][]>();
    for (let tries = 0; tries < 40; tries += 1) {
      by.clear();
      const files = (await client.query<{ name: string }>(`SELECT name FROM pg_ls_logdir() WHERE name LIKE '%.csv' ORDER BY modification`)).rows;
      for (const { name } of files) {
        const body = (await client.query<{ t: string }>(`SELECT pg_read_file($1) AS t`, [`${dir}/${name}`])).rows[0]!.t;
        for (const row of csvRows(body)) {
          const app = row[CSV.app] ?? '';
          if (!app.startsWith(`lgn4-${RUN}-`)) continue;
          by.set(app, [...(by.get(app) ?? []), row]);
        }
      }
      if (by.has(appName('pback', 'L5'))) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return by;
  });
}

describe.skipIf(!live)('LGN4-RLS (0037): RLS keeps members\' values out of every error\'s DETAIL', () => {
  let leakDb: string;
  let probeDb: string;
  let c: Clients;
  let pc: Clients;
  let tables: string[];
  let columns: Record<string, Record<Role, string | null>>;
  const outcomes: Record<Phase, Record<string, Outcome>> = { p0036: {}, p0037: {}, pback: {} };
  const probeOutcomes: Partial<Record<Phase, Record<string, Outcome>>> = {};
  const matrix: Partial<Record<Phase, string[]>> = {};
  const catalogs: Partial<Record<Phase, Catalog>> = {};
  const plans: Partial<Record<Phase, string[]>> = {};
  const values: Record<string, unknown[]> = {};
  const rowsAt0036: Record<string, number> = {};
  let migrated: { code: number; stderr: string };
  let rolledBack: { code: number; stderr: string };
  let tree: { dir: string; later: string };
  let ledgerAt0037: string;
  let rollbackFile: string;
  let log: Map<string, string[][]>;

  const record = async (phase: Phase) => {
    for (const k of L) outcomes[phase][k.id] = await runCase(c, k, values[k.id] as unknown[], phase);
    matrix[phase] = await parity(c, tables, columns);
    catalogs[phase] = await catalog(c.root);
    plans[phase] = await searchPlans(c.app);
  };

  beforeAll(async () => {
    await ensureVerifier();
    // The leak and parity database: 0036, the fixture, then 0037, then the rollback.
    leakDb = await freshDatabase('nwfl_rls0037');
    tree = await laterTree(`${leakDb}-src`);
    const pre = await migrationsDir(`${leakDb}-pre`, 37, tree.dir);
    const first = await migrate(leakDb, pre);
    if (first.code !== 0) throw new Error(`migrate to 0036 failed: ${first.stderr}`);
    c = await connect(leakDb);
    const s = await seed(c);
    for (const k of L) values[k.id] = await k.values(s, c);
    tables = (await c.root.query<{ relname: string }>(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relname <> 'schema_migrations' ORDER BY 1`)).rows.map((r) => r.relname);
    columns = {};
    for (const table of tables) {
      const pick = async (role: string) =>
        (
          await c.root.query<{ attname: string }>(
            `SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND has_column_privilege($2, attrelid, attnum, 'SELECT') ORDER BY attnum LIMIT 1`,
            [table, role],
          )
        ).rows[0]?.attname ?? null;
      columns[table] = { app: await pick(APP), worker: await pick(WORKER), owner: await pick(MIGRATOR), verifier: await pick(VERIFIER) };
    }
    for (const table of LISTED) rowsAt0036[table] = Number((await c.root.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n);
    await record('p0036');
    migrated = await migrate(leakDb, await migrationsDir(`${leakDb}-at37`, 38, tree.dir));
    ledgerAt0037 = (await c.root.query<{ f: string }>(`SELECT max(filename) AS f FROM schema_migrations`)).rows[0]!.f;
    await record('p0037');
    const back = await migrationsDir(`${leakDb}-back`, 38, tree.dir);
    rollbackFile = await addNext(back, '/repo/rollback/lgn4_rls_off.sql', 'lgn4_rls_off');
    rolledBack = await migrate(leakDb, back);
    await record('pback');

    // The probe database: never the parity one, since its probe CHECKs change what a write may do.
    probeDb = await freshDatabase('nwfl_rls0037_probe');
    const probePre = await migrationsDir(`${probeDb}-pre`, 37, tree.dir);
    const p0 = await migrate(probeDb, probePre);
    if (p0.code !== 0) throw new Error(`migrate to 0036 failed: ${p0.stderr}`);
    pc = await connect(probeDb);
    const ps = await seed(pc);
    for (const k of P) values[k.id] = await k.values(ps, pc);
    for (const { table, check } of PROBES) await pc.owner.query(`ALTER TABLE ${table} ADD CONSTRAINT lgn4_probe CHECK (${check}) NOT VALID`);
    probeOutcomes.p0036 = {};
    for (const k of P) probeOutcomes.p0036[k.id] = await runCase(pc, k, values[k.id] as unknown[], 'p0036');
    const p1 = await migrate(probeDb, await migrationsDir(`${probeDb}-at37`, 38, tree.dir));
    if (p1.code !== 0) throw new Error(`migrate to 0037 failed: ${p1.stderr}`);
    probeOutcomes.p0037 = {};
    for (const k of P) probeOutcomes.p0037[k.id] = await runCase(pc, k, values[k.id] as unknown[], 'p0037');

    log = await logRows();
  }, 240_000);

  afterAll(async () => {
    await disconnect(c);
    await disconnect(pc);
    for (const db of [leakDb, probeDb]) {
      if (db === undefined) continue;
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  it('applies 0037 and, as the next number, its rollback', () => {
    expect(migrated.code, migrated.stderr).toBe(0);
    expect(rolledBack.code, rolledBack.stderr).toBe(0);
    expect(rollbackFile).toBe(nextAfter(37, 'lgn4_rls_off'));
  });

  it('runs every phase from a tree that holds a later migration, pinned at 0037 (F1)', () => {
    expect(Number(tree.later.slice(0, 4))).toBeGreaterThan(37);
    expect(tree.later).toMatch(/^\d{4}_lgn4_later_benign\.sql$/);
    expect(ledgerAt0037).toBe('0037_rls.sql');
  });

  it('seeds a row in every listed table, so the parity counts are not vacuous', () => {
    for (const table of LISTED) expect(rowsAt0036[table], table).toBeGreaterThan(0);
  });

  describe('LEAK: each vector names its constraint and no value', () => {
    it.each(L.map((k) => [k.id, k]))('%s at 0036 puts its values into DETAIL (the leak 0037 ends)', (_id, k) => {
      const o = outcomes.p0036[k.id] as Outcome;
      expect(o.code, JSON.stringify(o)).toBe(k.code);
      expect(leakedIn(o, k.id), JSON.stringify(o)).toContain('detail');
    });

    it.each(L.map((k) => [k.id, k]))('%s at 0037: the same SQLSTATE and constraint, and its values in no field', (_id, k) => {
      const o = outcomes.p0037[k.id] as Outcome;
      expect(o.code, JSON.stringify(o)).toBe(k.code);
      if (k.constraint !== undefined) {
        expect(o.constraint).toBe(k.constraint);
        expect(o.message).toContain(`"${k.constraint}"`);
      }
      if (k.column !== undefined) expect(o.column).toBe(k.column);
      expect(leakedIn(o, k.id), JSON.stringify(o)).toEqual([]);
      expect(o.detail ?? '').toBe('');
    });

    it.each(P.map((k) => [k.id, k]))('%s, a definer path, leaks at 0036 and names only lgn4_probe at 0037', (_id, k) => {
      const before = probeOutcomes.p0036?.[k.id] as Outcome;
      const after = probeOutcomes.p0037?.[k.id] as Outcome;
      expect(before.code, JSON.stringify(before)).toBe(k.code);
      expect(leakedIn(before, k.id), JSON.stringify(before)).toContain('detail');
      expect(after.code, JSON.stringify(after)).toBe(k.code);
      expect(after.constraint).toBe(k.constraint);
      expect(after.where ?? '').toContain(`function ${k.definer as string}(`);
      expect(leakedIn(after, k.id), JSON.stringify(after)).toEqual([]);
      expect(after.detail ?? '').toBe('');
    });

    it('logs the same in csvlog: at 0036 the values are in the row, at 0037 in no column of it', () => {
      for (const k of [...L, ...P]) {
        for (const phase of ['p0036', 'p0037'] as const) {
          const rows = (log.get(appName(phase, k.id)) ?? []).filter((r) => r[11] === 'ERROR');
          expect(rows, `${phase} ${k.id}: one ERROR row`).toHaveLength(1);
          const row = rows[0] as string[];
          expect(row[CSV.state], `${phase} ${k.id}`).toBe(k.code);
          if (k.constraint !== undefined) expect(row[CSV.message], `${phase} ${k.id}`).toContain(`"${k.constraint}"`);
          const holds = row.some((field) => field.includes(tag(k.id)));
          expect(holds, `${phase} ${k.id}: ${JSON.stringify(row)}`).toBe(phase === 'p0036');
          if (phase === 'p0037') expect(row[CSV.detail], `${k.id}`).toBe('');
        }
      }
    });
  });

  describe('KEEP: what an operator still reads at 0037', () => {
    it.each(['L1', 'L2', 'L5', 'L12'])('%s: the SQLSTATE, the constraint, the $n statement and, for a definer, the function and line', (id) => {
      const k = L.find((x) => x.id === id) as Case;
      const row = (log.get(appName('p0037', id)) ?? []).find((r) => r[11] === 'ERROR') as string[];
      expect(row[CSV.state]).toBe(k.code);
      expect(row[CSV.message]).toContain(`"${k.constraint as string}"`);
      expect(row[CSV.query]).toBe(k.sql);
      expect(row[CSV.query]).toContain('$1');
      if (k.definer !== undefined) expect(row[CSV.context]).toMatch(new RegExp(`PL/pgSQL function ${k.definer}\\([^)]*\\) line \\d+ at SQL statement`));
      const o = outcomes.p0037[id] as Outcome;
      expect([o.code, o.constraint]).toEqual([k.code, k.constraint]);
    });
  });

  describe('PARITY: every role reads and writes the same rows', () => {
    it('gives every role, table and command the same outcome and count at 0037 as at 0036', () => {
      expect(matrix.p0036?.length).toBe(tables.length * 4 * 6);
      expect(matrix.p0037).toEqual(matrix.p0036);
    });

    it('is not vacuous: rows are read, locked, updated and deleted, and refusals are recorded', () => {
      const m = matrix.p0036 as string[];
      const n = (table: string): string => String(rowsAt0036[table]);
      expect(m).toContain(`signup_request owner COUNT: ok ${n('signup_request')}`);
      expect(m).toContain(`signup_request owner LOCK: ok ${n('signup_request')}`);
      expect(m).toContain(`signup_request app UPDATE: ok ${n('signup_request')}`);
      expect(m).toContain('signup_request app DELETE: 42501');
      expect(m).toContain(`member_account app LOCK: ok ${n('member_account')}`);
      expect(m).toContain(`office_term app DELETE: ok ${n('office_term')}`);
      expect(m).toContain('signup_request worker COUNT: 42501');
      expect(m).toContain(`pdf_link worker COUNTCOL: ok ${n('pdf_link')}`);
      expect(m).toContain('pdf_link app UPDATE: 42501');
      expect(m).toContain('pdf_link owner UPDATE: 55000');
      // The verifier holds nothing in public (428C9: a generated identity is refused before the privilege is read).
      expect(m.filter((line) => line.includes(' verifier ') && !/: (42501|428C9)$/.test(line))).toEqual([]);
    });

    it('gives the same again after the rollback', () => {
      expect(matrix.pback).toEqual(matrix.p0036);
    });
  });

  describe('CATALOG', () => {
    it('forces RLS on the listed tables, exactly, each with the one permissive policy for every role and command', () => {
      const classes = catalogs.p0037?.classes as { relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }[];
      expect(classes.filter((r) => r.relrowsecurity).map((r) => r.relname)).toEqual(LISTED);
      expect(classes.filter((r) => r.relforcerowsecurity).map((r) => r.relname)).toEqual(LISTED);
      expect(catalogs.p0037?.policies).toEqual(
        LISTED.map((rel) => ({ rel, polname: 'lgn4_grants_only', polcmd: '*', polpermissive: true, roles: '{-}', qual: 'true', withcheck: 'true' })),
      );
    });

    it('lists every table: each is LISTED or left out by name, with its reason', () => {
      expect([...LISTED, ...NOT_LISTED].sort()).toEqual([...tables, 'schema_migrations'].sort());
    });

    it('changes no grant, constraint, trigger or function but the one message 0037 rewrote', () => {
      const a = catalogs.p0036 as Catalog;
      const b = catalogs.p0037 as Catalog;
      expect(b.classes.map((r) => [r['relname'], r['acl']])).toEqual(a.classes.map((r) => [r['relname'], r['acl']]));
      expect(b.constraints).toEqual(a.constraints);
      expect(b.triggers).toEqual(a.triggers);
      const changed = b.procs.filter((p, i) => JSON.stringify(p) !== JSON.stringify(a.procs[i])).map((p) => p['fn']);
      expect(b.procs.map((p) => p['fn'])).toEqual(a.procs.map((p) => p['fn']));
      expect(changed).toEqual(['member_account_delete_only_reopened()']);
    });
  });

  describe('ROLLBACK (apps/api/rollback/lgn4_rls_off.sql, copied in as the next number)', () => {
    it('restores 0036\'s catalog: no flag, no policy, and the same grants, functions, constraints and triggers', () => {
      const a = catalogs.p0036 as Catalog;
      const r = catalogs.pback as Catalog;
      expect(r.classes).toEqual(a.classes);
      expect(r.policies).toEqual([]);
      expect(r.constraints).toEqual(a.constraints);
      expect(r.triggers).toEqual(a.triggers);
      // The rollback keeps 0037's message without the sub, on purpose: the one function that differs.
      const changed = r.procs.filter((p, i) => JSON.stringify(p) !== JSON.stringify(a.procs[i])).map((p) => p['fn']);
      expect(changed).toEqual(['member_account_delete_only_reopened()']);
    });

    it('really reverts: L1 and L5 leak again', () => {
      for (const id of ['L1', 'L5']) expect(leakedIn(outcomes.pback[id] as Outcome, id), id).toContain('detail');
    });
  });

  describe('PLAN: the search read', () => {
    it('plans the same at 0037 and after the rollback as at 0036, for both audiences, the indexes used', () => {
      expect(plans.p0037).toEqual(plans.p0036);
      expect(plans.pback).toEqual(plans.p0036);
      for (const [i, audience] of ['public', 'members'].entries()) {
        expect(plans.p0036?.[i]).toMatch(new RegExp(`Index Scan using search_item_${audience}_\\w+ on search_item_${audience} s`));
        expect(plans.p0036?.[i]).toMatch(new RegExp(`Bitmap Index Scan on search_page_${audience}_\\w+`));
      }
    });
  });

  describe('the message RLS does not reach (H5)', () => {
    it('names no sub when an account that is kept is deleted: the same SQLSTATE, the account not named', async () => {
      const sub = `${tag('H5')}-sub`;
      await approved(c, sub, 'Pat', '9990301');
      const o = await runCase(c, { id: 'H5', as: 'app', sql: `DELETE FROM member_account WHERE sub = $1`, values: () => Promise.resolve([]), code: '55000' }, [sub], 'pback');
      expect(o.code).toBe('55000');
      expect(o.message).toBe('member_account: only a rejection\'s closed account is deleted, once its sign-up is reopened');
      expect(leakedIn(o, 'H5')).toEqual([]);
    });
  });

  describe('a later migration that writes these tables as the owner (3a)', () => {
    it('still applies under FORCE, and the owner still sees and changes every row', async () => {
      const owner = `${probeDb}-owner`;
      const dir = await migrationsDir(owner, 38, tree.dir);
      await dockerExec(['sh', '-c', `cat > /tmp/${owner}-writes.sql <<'EOF'
DO $$ BEGIN
  IF (SELECT count(*) FROM signup_request) = 0 OR (SELECT count(*) FROM redaction_policy) = 0 THEN RAISE EXCEPTION 'the owner sees no rows'; END IF;
END $$;
INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('system', 'owner_write_check', 'office', 'lgn4');
UPDATE signup_request SET display_name = display_name WHERE decision = 'pending';
UPDATE redaction_change SET status = 'superseded', decided_at = now() WHERE status = 'pending';
UPDATE redaction_policy SET updated_by_sub = 'lgn4-owner' WHERE audience = 'members' AND category = 'member_phone';
EOF`]);
      expect(await addNext(dir, `/tmp/${owner}-writes.sql`, 'owner_writes')).toBe(nextAfter(37, 'owner_writes'));
      const run = await migrate(probeDb, dir);
      expect(run.code, run.stderr).toBe(0);
      expect((await pc.root.query(`SELECT 1 FROM audit_event WHERE action = 'owner_write_check'`)).rowCount).toBe(1);
      expect((await pc.root.query(`SELECT 1 FROM redaction_change WHERE status = 'pending'`)).rowCount).toBe(0);
      expect((await pc.root.query(`SELECT 1 FROM redaction_change WHERE status = 'superseded'`)).rowCount).toBeGreaterThan(0);
      expect((await pc.root.query(`SELECT 1 FROM redaction_policy WHERE updated_by_sub = 'lgn4-owner'`)).rowCount).toBe(1);
    });
  });
});

/**
 * FK actions run with RLS's FORCE off (SECURITY_NOFORCE_RLS), so an error raised inside one logs the whole row: a CHECK
 * re-checked by ON DELETE SET NULL or SET DEFAULT, or by ON UPDATE CASCADE, or a BEFORE trigger on the child a cascade
 * deletes from. This guard checks part of what may fire there; README ("Row-level security") lists what it does not yet cover.
 */
// A column named like a member-typed one (inventory 2 and 4c) is never a key column, on either side. By name only, not type.
const MEMBER_COLUMN = /(^sub$|^subject$|_sub$|email|_name$|^name$|number|note|reason|quote|url|text|title|summary|body|detail|description|filename|address|city|local_group|groups|payload)/;
/**
 * The BEFORE triggers a foreign key's action can fire (on any table an action deletes or updates rows of), each reviewed: it
 * writes no listed table, calls no helper that could, and raises only TG_OP or a constant. Pinned by md5(prosrc), so a changed
 * body (a helper call, say) is not reviewed (A5 G2).
 */
const CASCADE_CHILD_TRIGGERS: Record<string, { md5: string; why: string }> = {
  'pdf_copy_link.pdf_copy_link_guard': { md5: '634e0b2962f1f7b022f66e51937a97a9', why: 'refuses a link row changing without its copy; its one formatted RAISE names TG_OP only' },
};

/** What can fire inside a foreign key's action on or into a listed table, against the rules above. */
async function cascadeFindings(root: pg.Client): Promise<string[]> {
  const found: string[] = [];
  const fks = (
    await root.query<{ name: string; child: string; parent: string; del: string; upd: string; cols: string[] }>(
      `SELECT c.conname AS name, c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent, c.confdeltype::text AS del, c.confupdtype::text AS upd,
              ARRAY(SELECT a.attname::text FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
                    UNION ALL SELECT a.attname::text FROM unnest(c.confkey) k JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k) AS cols
         FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace AND (c.conrelid::regclass::text = ANY ($1) OR c.confrelid::regclass::text = ANY ($1))
        ORDER BY 2, 1`,
      [LISTED],
    )
  ).rows;
  const ACTION: Record<string, string> = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };
  for (const fk of fks) {
    if (!['a', 'c'].includes(fk.del) || fk.upd !== 'a') found.push(`${fk.child}.${fk.name}: ON DELETE ${ACTION[fk.del] ?? fk.del} ON UPDATE ${ACTION[fk.upd] ?? fk.upd}`);
    for (const col of fk.cols) if (MEMBER_COLUMN.test(col)) found.push(`${fk.child}.${fk.name}: member-typed key column ${col}`);
  }
  // Every foreign key's action, on any table (A5 G1): each table an action deletes rows of (ON DELETE CASCADE) or updates rows
  // of (SET NULL, SET DEFAULT, ON UPDATE CASCADE), with the event it fires there. A parent row can always be deleted or
  // updated, so every action counts, and a chain (stored_file to pdf_copy to pdf_copy_link) is the same rule applied again.
  const actions = (
    await root.query<{ child: string; del: string; upd: string }>(
      `SELECT conrelid::regclass::text AS child, confdeltype::text AS del, confupdtype::text AS upd FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`,
    )
  ).rows;
  const fired = new Map<string, Set<number>>();
  const fire = (table: string, bit: number) => fired.set(table, new Set([...(fired.get(table) ?? []), bit]));
  for (const fk of actions) {
    if (fk.del === 'c') fire(fk.child, 8);
    if (['n', 'd'].includes(fk.del) || ['c', 'n', 'd'].includes(fk.upd)) fire(fk.child, 16);
  }
  const children = [...fired.keys()].sort();
  const triggers = (
    await root.query<{ rel: string; name: string; type: number; src: string; md5: string }>(
      `SELECT t.tgrelid::regclass::text AS rel, t.tgname AS name, t.tgtype::int AS type, p.prosrc AS src, md5(p.prosrc) AS md5 FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE NOT t.tgisinternal AND (t.tgtype & 2) <> 0 AND t.tgrelid::regclass::text = ANY ($1) ORDER BY 1, 2`,
      [children],
    )
  ).rows.filter((t) => [...(fired.get(t.rel) ?? [])].some((bit) => (t.type & bit) !== 0));
  const writes = new RegExp(`\\b(INSERT\\s+INTO|UPDATE|DELETE\\s+FROM)\\s+(ONLY\\s+)?(public\\.)?(${LISTED.join('|')})\\b`, 'i');
  for (const t of triggers) {
    const key = `${t.rel}.${t.name}`;
    const reviewed = CASCADE_CHILD_TRIGGERS[key];
    if (reviewed === undefined) found.push(`${key}: a BEFORE ${(t.type & 8) !== 0 ? 'DELETE' : 'UPDATE'} trigger on a cascaded child, not reviewed`);
    else if (reviewed.md5 !== t.md5) found.push(`${key}: body is not the reviewed one`);
    if (writes.test(t.src)) found.push(`${key}: writes a listed table`);
    for (const m of t.src.matchAll(/RAISE\s+\w*\s*'(?:[^']|'')*'\s*((?:,[^;]*?)?)\s*(?:USING\b|;)/gi)) {
      const args = (m[1] ?? '').replace(/^,/, '').split(',').map((a) => a.trim()).filter((a) => a !== '');
      if (args.some((a) => a !== 'TG_OP')) found.push(`${key}: RAISE formats ${args.join(', ')}`);
    }
  }
  // No rule on a table an action reaches, or on a listed table: a DO ALSO there runs inside the action (A5 G4).
  const rules = (
    await root.query<{ rel: string; name: string }>(
      `SELECT ev_class::regclass::text AS rel, rulename AS name FROM pg_rewrite WHERE rulename <> '_RETURN' AND (ev_class::regclass::text = ANY ($1) OR ev_class::regclass::text = ANY ($2)) ORDER BY 1, 2`,
      [children, LISTED],
    )
  ).rows;
  for (const r of rules) found.push(`${r.rel}.${r.name}: a rule`);
  return found;
}

describe.skipIf(!live)('CASCADE (F3): the foreign-key action checks made today (README lists what they do not yet cover)', () => {
  let db: string;
  let root: pg.Client;
  /** The findings once a mutant migration's SQL is applied as the owner, rolled back after. */
  const withMutant = async (sql: string): Promise<string[]> => {
    const owner = new pg.Client({ connectionString: urlFor(MIGRATOR, MIGRATOR_PW, db) });
    await owner.connect();
    try {
      await owner.query('BEGIN');
      await owner.query(sql);
      return await cascadeFindings(owner);
    } finally {
      await owner.query('ROLLBACK');
      await owner.end();
    }
  };

  beforeAll(async () => {
    db = await freshDatabase('nwfl_rls0037_cascade');
    const { dir } = await laterTree(`${db}-src`);
    const run = await migrate(db, await migrationsDir(`${db}-at37`, 38, dir));
    if (run.code !== 0) throw new Error(`migrate to 0037 failed: ${run.stderr}`);
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    root = new pg.Client({ connectionString: target.toString() });
    await root.connect();
  });

  afterAll(async () => {
    await root?.end();
    if (db !== undefined) {
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  it('finds nothing at 0037: each key on or into a listed table is ON DELETE CASCADE or NO ACTION and ON UPDATE NO ACTION with no member-named column, and the one trigger an action fires is the reviewed body', async () => {
    expect(await cascadeFindings(root)).toEqual([]);
    // Not vacuous: the cascades and the reviewed trigger are there.
    const cascades = (await root.query(`SELECT 1 FROM pg_constraint WHERE contype = 'f' AND confdeltype = 'c' AND (conrelid::regclass::text = ANY ($1) OR confrelid::regclass::text = ANY ($1))`, [LISTED])).rowCount;
    expect(cascades).toBeGreaterThan(5);
    // pdf_copy_link is reached through pdf_copy: a cascade chain, not a cascade on a listed table itself.
    expect(await withMutant(`CREATE TRIGGER lgn4_mut_trg BEFORE DELETE ON pdf_copy_link FOR EACH ROW EXECUTE FUNCTION pdf_copy_link_guard()`)).toEqual([
      'pdf_copy_link.lgn4_mut_trg: a BEFORE DELETE trigger on a cascaded child, not reviewed',
    ]);
    expect((await root.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'pdf_copy_link_guard' AND tgrelid = 'pdf_copy_link'::regclass`)).rowCount).toBe(1);
  });

  it('goes red on ON DELETE SET NULL on a listed table', async () => {
    expect(await withMutant(`ALTER TABLE search_page_public ADD CONSTRAINT lgn4_mut_fk FOREIGN KEY (item_id) REFERENCES content_item (id) ON DELETE SET NULL`)).toEqual([
      'search_page_public.lgn4_mut_fk: ON DELETE SET NULL ON UPDATE NO ACTION',
    ]);
  });

  it('goes red on ON UPDATE CASCADE, RESTRICT and SET DEFAULT', async () => {
    expect(await withMutant(`ALTER TABLE office_term ADD CONSTRAINT lgn4_mut_fk FOREIGN KEY (office_id) REFERENCES office (id) ON UPDATE CASCADE`)).toEqual([
      'office_term.lgn4_mut_fk: ON DELETE NO ACTION ON UPDATE CASCADE',
    ]);
    expect(await withMutant(`ALTER TABLE office_term ADD CONSTRAINT lgn4_mut_fk FOREIGN KEY (office_id) REFERENCES office (id) ON DELETE RESTRICT`)).toEqual([
      'office_term.lgn4_mut_fk: ON DELETE RESTRICT ON UPDATE NO ACTION',
    ]);
    expect(await withMutant(`ALTER TABLE office_term ADD CONSTRAINT lgn4_mut_fk FOREIGN KEY (office_id) REFERENCES office (id) ON DELETE SET DEFAULT`)).toEqual([
      'office_term.lgn4_mut_fk: ON DELETE SET DEFAULT ON UPDATE NO ACTION',
    ]);
  });

  it('goes red on a key column named like a member-typed one, on either side', async () => {
    expect(await withMutant(`ALTER TABLE content_link_check ADD CONSTRAINT lgn4_mut_fk FOREIGN KEY (by_sub) REFERENCES member_account (sub)`)).toEqual([
      'content_link_check.lgn4_mut_fk: member-typed key column by_sub',
      'content_link_check.lgn4_mut_fk: member-typed key column sub',
    ]);
  });

  it('goes red on a BEFORE DELETE trigger on a cascaded child that writes a listed table, or raises a value', async () => {
    expect(
      await withMutant(
        `CREATE FUNCTION lgn4_mut_trg() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('system', 'mutant', 'office', OLD.file_id::text); RETURN OLD; END $f$;
         CREATE TRIGGER lgn4_mut_trg BEFORE DELETE ON pdf_copy FOR EACH ROW EXECUTE FUNCTION lgn4_mut_trg()`,
      ),
    ).toEqual(['pdf_copy.lgn4_mut_trg: a BEFORE DELETE trigger on a cascaded child, not reviewed', 'pdf_copy.lgn4_mut_trg: writes a listed table']);
    expect(
      await withMutant(
        `CREATE OR REPLACE FUNCTION pdf_copy_link_guard() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'link % refused', OLD.link_id USING ERRCODE = '55000'; END $f$`,
      ),
    ).toEqual(['pdf_copy_link.pdf_copy_link_guard: body is not the reviewed one', 'pdf_copy_link.pdf_copy_link_guard: RAISE formats OLD.link_id']);
  });

  it('goes red on the recheck\'s counterexample: a BEFORE DELETE trigger on an unlisted cascaded child (edition_calendar_range) that writes venue (A5 G1)', async () => {
    expect(
      await withMutant(
        `CREATE FUNCTION lgn4_mut_trg() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO venue (kind, name, area) VALUES ('business', repeat('x', 121), 'okaloosa'); RETURN OLD; END $f$;
         CREATE TRIGGER lgn4_mut_trg BEFORE DELETE ON edition_calendar_range FOR EACH ROW EXECUTE FUNCTION lgn4_mut_trg()`,
      ),
    ).toEqual(['edition_calendar_range.lgn4_mut_trg: a BEFORE DELETE trigger on a cascaded child, not reviewed', 'edition_calendar_range.lgn4_mut_trg: writes a listed table']);
  });

  it('goes red on a reviewed trigger\'s name whose body calls a helper that writes a listed table (A5 G2)', async () => {
    expect(
      await withMutant(
        `CREATE FUNCTION lgn4_helper() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('system', 'mutant', 'office', 'x'); END $f$;
         CREATE OR REPLACE FUNCTION pdf_copy_link_guard() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM lgn4_helper(); RAISE EXCEPTION 'pdf_copy_link changes only with its copy: % refused', TG_OP USING ERRCODE = '55000'; END $f$`,
      ),
    ).toEqual(['pdf_copy_link.pdf_copy_link_guard: body is not the reviewed one']);
  });

  it('goes red on a rule on a cascaded child or on a listed table (A5 G4)', async () => {
    expect(
      await withMutant(`CREATE RULE lgn4_mut_rule AS ON DELETE TO pdf_copy DO ALSO INSERT INTO audit_event (actor_kind, action, subject_kind, subject_id) VALUES ('system', 'mutant', 'office', OLD.file_id::text)`),
    ).toEqual(['pdf_copy.lgn4_mut_rule: a rule']);
    expect(await withMutant(`CREATE RULE lgn4_mut_rule AS ON UPDATE TO venue DO ALSO NOTHING`)).toEqual(['venue.lgn4_mut_rule: a rule']);
  });
});

describe('0037 as written', () => {
  const executable = (): string =>
    readFileSync(MIGRATION, 'utf8')
      .replace(/--[^\n]*/g, '')
      .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, '$$$$');

  it('waits 5 s at most for a lock, as its first statement', () => {
    expect(executable().trim().split(';')[0]?.trim()).toBe(`SET LOCAL lock_timeout = '5s'`);
  });

  it('gives each listed table ENABLE, FORCE and the one policy, and nothing else', () => {
    const sql = executable();
    for (const table of LISTED) {
      expect(sql, table).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`CREATE POLICY lgn4_grants_only ON ${table} AS PERMISSIVE FOR ALL TO PUBLIC USING (true) WITH CHECK (true);`);
    }
    expect(sql.match(/ROW LEVEL SECURITY;/g)).toHaveLength(LISTED.length * 2);
    expect(sql.match(/CREATE POLICY/g)).toHaveLength(LISTED.length);
  });

  it('keeps its rollback outside the migrations the Job applies, undoing exactly the listed tables', () => {
    const back = readFileSync(ROLLBACK, 'utf8').replace(/--[^\n]*/g, '');
    for (const table of LISTED) {
      expect(back, table).toContain(`DROP POLICY lgn4_grants_only ON ${table};`);
      expect(back, table).toContain(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
      expect(back, table).toContain(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY;`);
    }
    expect(back.match(/DROP POLICY/g)).toHaveLength(LISTED.length);
  });
});

describe.skipIf(!live)('LOCK: 0037 waits 5 s at most, then fails whole (H6)', () => {
  let db: string;
  let holder: pg.Client;
  let at37: string;

  beforeAll(async () => {
    db = await freshDatabase('nwfl_rls0037_lock');
    const { dir } = await laterTree(`${db}-src`);
    const pre = await migrationsDir(`${db}-pre`, 37, dir);
    at37 = await migrationsDir(`${db}-at37`, 38, dir);
    const run = await migrate(db, pre);
    if (run.code !== 0) throw new Error(`migrate to 0036 failed: ${run.stderr}`);
    holder = new pg.Client({ connectionString: urlFor(APP, APP_PW, db) });
    await holder.connect();
  });

  afterAll(async () => {
    await holder?.end();
    if (db !== undefined) {
      await dockerExec(['sh', '-c', `rm -rf /tmp/${db}-*`]);
      await dropDatabase(db);
    }
  });

  it('times out behind an app transaction that holds a table, applies nothing, and applies whole once it ends', async () => {
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE signup_request IN ACCESS SHARE MODE');
    const started = Date.now();
    const blocked = await migrate(db, at37);
    const waited = Date.now() - started;
    await holder.query('ROLLBACK');
    expect(blocked.code).not.toBe(0);
    expect(blocked.stderr).toMatch(/canceling statement due to lock timeout/);
    expect(waited).toBeGreaterThanOrEqual(4_500);
    expect(waited).toBeLessThan(20_000);
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    const root = new pg.Client({ connectionString: target.toString() });
    await root.connect();
    try {
      const none = await root.query(`SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity`);
      expect(none.rowCount).toBe(0);
      expect((await root.query(`SELECT 1 FROM schema_migrations WHERE filename LIKE '0037_%'`)).rowCount).toBe(0);
      const again = await migrate(db, at37);
      expect(again.code, again.stderr).toBe(0);
      expect((await root.query(`SELECT 1 FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity`)).rowCount).toBe(LISTED.length);
    } finally {
      await root.end();
    }
  }, 60_000);
});

describe.skipIf(!live)('TYPED ADDRESS: CreateItem checks a web address', () => {
  const PUB = callerFor('pub-token');
  let api: Api;
  let office: string;
  const address = (label: string): string => `farewell-to-made-up-person-${label}-${RUN}`;
  const make = (slug: string) =>
    api
      .client(ContentService)
      .createItem({ kind: ContentKind.ARTICLE, officeId: office, slug, title: 'A made-up piece' }, PUB)
      .then(
        () => 'ok',
        (error: { code: Code; rawMessage: string }) => `${Code[error.code]}: ${error.rawMessage}`,
      );
  /** Every log file the server wrote, the csv ones and the others. */
  const logged = (): Promise<string> =>
    asSuper(async (client) => {
      const { rows } = await client.query<{ t: string }>(
        `SELECT pg_read_file(current_setting('log_directory') || '/' || name) AS t FROM pg_ls_logdir() WHERE name LIKE '%.csv' OR name LIKE '%.log'`,
      );
      return rows.map((row) => row.t).join('\n');
    });
  /** Waits for a line the test caused last, so everything before it has been written. */
  const loggedAfter = async (marker: string): Promise<string> => {
    for (let tries = 0; tries < 40; tries += 1) {
      const text = await logged();
      if (text.includes(marker)) return text;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('the marker never reached the log');
  };

  beforeAll(async () => {
    api = await startApi('nwfl_typed_address');
    office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
  });

  afterAll(async () => {
    await api?.close();
  });

  it('answers that a taken address is taken and a malformed one is not allowed, one at a time or together', async () => {
    const taken = address('taken');
    expect(await make(taken)).toBe('ok');
    expect(await make(taken)).toBe('AlreadyExists: already exists');
    const raced = address('raced');
    const answers = await Promise.all(Array.from({ length: 8 }, () => make(raced)));
    expect(answers.filter((answer) => answer === 'ok')).toHaveLength(1);
    expect(answers.filter((answer) => answer === 'AlreadyExists: already exists')).toHaveLength(7);
    const bad = address('bad');
    for (const slug of [`${bad} Smith`, `-${bad}`, bad.toUpperCase(), `${bad}\n`, `${bad}-${'x'.repeat(100)}`]) expect(await make(slug)).toMatch(/^InvalidArgument: /);
    expect((await api.pool.query(`SELECT 1 FROM content_item WHERE slug ILIKE '%' || $1 || '%'`, [RUN])).rows).toHaveLength(2);
    // A refused address leaves nothing else behind either.
    expect((await api.pool.query(`SELECT 1 FROM content_version`)).rows).toHaveLength(2);

    // The table's own rule still has the last word.
    const direct = address('direct');
    const insert = `INSERT INTO content_item (slug, kind, office_id) VALUES ($1, 'article', $2)`;
    await api.pool.query(insert, [direct, office]);
    await expect(api.pool.query(insert, [direct, office])).rejects.toMatchObject({ code: '23505', constraint: 'content_item_slug_key' });
    const log = (await loggedAfter(direct)).toLowerCase();
    for (const slug of [taken, raced, bad]) expect(log.includes(slug), slug).toBe(false);
  });
});
