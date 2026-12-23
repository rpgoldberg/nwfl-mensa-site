// ============================================================================
// UNTRUSTED-PDF-GATE, the catalog (NEEDS.md "UNTRUSTED-PDF-GATE"): the backstop under the text checks
// in untrusted-pdf.test.ts. Text can be evaded (a new SECURITY DEFINER writer, a table grant, a role
// that joins nwfl, a new owner, a grant built at run time); the catalog cannot. After every migration
// has run on a fresh database, this freezes who can write pdf_original or reach it through a function:
//
//   - the roles with INSERT, UPDATE, DELETE or TRUNCATE on pdf_original (any column counts);
//   - every function whose source names pdf_original, with its owner, whether it runs as its owner
//     (SECURITY DEFINER) and who may execute it;
//   - every SECURITY DEFINER function at all, since one can build its SQL at run time;
//   - the roles that are members of nwfl, directly or through other roles;
//   - the owner of each pdf_original_put.
//
// Superusers and the predefined pg_* roles are left out (a role granted one of those shows up itself).
// A change here is a review: check it against UNTRUSTED-PDF-GATE, then update the frozen value below in
// the same PR. The lift (UNTRUSTED_PDF_READY) does not lift this test.
// ============================================================================
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dropDatabase, freshDatabase, live, migrate, url } from '../helpers/pg.js';

const SEE = 'see NEEDS UNTRUSTED-PDF-GATE';
const ROLES = `SELECT r.oid, r.rolname FROM pg_roles r WHERE NOT r.rolsuper AND r.rolname !~ '^pg_'`;

const QUERIES = {
  writers: `
    SELECT r.rolname::text AS role, array_agg(p.priv ORDER BY p.priv) AS privileges
      FROM (${ROLES}) r CROSS JOIN unnest(ARRAY['DELETE', 'INSERT', 'TRUNCATE', 'UPDATE']) AS p(priv)
     WHERE has_table_privilege(r.oid, 'public.pdf_original', p.priv)
        OR (p.priv IN ('INSERT', 'UPDATE') AND has_any_column_privilege(r.oid, 'public.pdf_original', p.priv))
     GROUP BY r.rolname ORDER BY r.rolname`,
  functions: `
    SELECT p.oid::regprocedure::text AS function, pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
           ARRAY(SELECT r.rolname::text FROM (${ROLES}) r WHERE has_function_privilege(r.oid, p.oid, 'EXECUTE') ORDER BY r.rolname) AS executors
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ~ 'pdf_original'
     ORDER BY 1`,
  definers: `
    SELECT p.oid::regprocedure::text AS function, pg_get_userbyid(p.proowner) AS owner,
           ARRAY(SELECT r.rolname::text FROM (${ROLES}) r WHERE has_function_privilege(r.oid, p.oid, 'EXECUTE') ORDER BY r.rolname) AS executors
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosecdef
     ORDER BY 1`,
  members: `SELECT r.rolname::text AS role FROM (${ROLES}) r WHERE r.rolname <> 'nwfl' AND pg_has_role(r.oid, 'nwfl', 'MEMBER') ORDER BY 1`,
  putOwner: `SELECT p.oid::regprocedure::text AS function, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p WHERE p.proname = 'pdf_original_put' ORDER BY 1`,
} as const;

type Name = keyof typeof QUERIES;

/** FROZEN: today's catalog after 0000-0025, with nwfl_worker present (its grants applied). */
const FROZEN: Record<Name, unknown[]> = {
  writers: [
    { role: 'nwfl_migrator', privileges: ['DELETE', 'INSERT', 'TRUNCATE', 'UPDATE'] },
  ],
  functions: [
    { function: 'nwfl_worker_grants()', owner: 'nwfl_migrator', definer: false, executors: ['nwfl_migrator'] },
    // LINKS L2 (0024): it checks that a stored original exists and never reads its bytes.
    { function: 'pdf_links_attach(uuid,jsonb,text,bytea,text,text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_original_put(uuid,bytea,text,text[],text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_original_read(uuid,text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_regen_original(uuid,uuid)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'pdf_regen_request(uuid[])', owner: 'nwfl_migrator', definer: false, executors: ['nwfl_migrator'] },
    { function: 'pdf_stale_on_policy()', owner: 'nwfl_migrator', definer: true, executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_original(bigint,text,text[],text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_record_file(uuid,uuid,text,bytea,jsonb,integer)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'redaction_mark_add_file(uuid,text,text,uuid[],text,text[],text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_mark_anchor_guard()', owner: 'nwfl_migrator', definer: false, executors: ['nwfl_migrator'] },
    // PUBLISH-TRUTH (0043): a copy of an original already stored for the same piece; reviewed against UNTRUSTED-PDF-GATE.
    // It takes no bytes, file id or hash from its caller.
    { function: 'version_files_carry(uuid,uuid,text,text[],text)', owner: 'nwfl_migrator', definer: true, executors: ['nwfl', 'nwfl_migrator'] },
  ],
  definers: [
    // SOLO-APPROVE (0023): the approval rule's reader and writer; neither touches a PDF.
    { function: 'approval_rule_read(text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'approval_rule_set(text,text,text,text,text[],text,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // NEWS-RENDER R5b-2 (0042): Publish points the edition at its two stored finals (render_job files), with 0016 rows;
    // it reads no PDF, writes no pdf_original, and runs for the app role only (A26 S7).
    // R5b-2 fix round 1 (S-1): the freeze pins its signed request and the frozen pair on the edition; it reads and writes
    // no PDF and no pdf_original, for the app role only.
    { function: 'edition_freeze_signoff(uuid,bytea,bytea)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'edition_publish(uuid,uuid,uuid,text[])', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // PROFILE-ERASE (0036): the removal's trigger (it erases the profile and analyses signup_request); no PDF.
    { function: 'member_account_removed_erases_profile()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // LINKS L3 (0025): the put records the copy's kept link ids; it still takes bytes only from the worker's claim.
    { function: 'pdf_copy_put(uuid,uuid,bytea,text,bytea,text,text[])', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    // LINKS L2 (0024): the link writer and disabler, and the triggers that stamp and queue; none reads a PDF.
    { function: 'pdf_link_disable(text,text,text,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_link_stale()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'pdf_link_stamp()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'pdf_link_status_stale()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'pdf_links_attach(uuid,jsonb,text,bytea,text,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_original_put(uuid,bytea,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_original_read(uuid,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'pdf_regen_claim(integer)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'pdf_regen_finish(uuid,uuid,bytea[])', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'pdf_regen_original(uuid,uuid)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    // LINKS L3 (0025): the worker's boot sweep queues files; it reads no original.
    { function: 'pdf_regen_request_files(uuid[])', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'pdf_stale_on_edition_item()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'pdf_stale_on_mark()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'pdf_stale_on_policy()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // Event pictures (0049): none of the five names pdf_original, pdf_copy or any PDF table; pictures are not in the database.
    // Marks as removed the pictures of one set that no version under way shows, by way of picture_set_clear, as the system; an audit row each. The nightly clearing calls it.
    { function: 'picture_clear_unused(uuid,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // The Admin's two answers, one row of picture_rule; an audit row. The api calls it.
    { function: 'picture_rule_set(text,text,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // Copies the live version's picture entries and places to the draft made from it; an audit row. The api calls it.
    { function: 'picture_set_carry(uuid,uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // Marks as removed the pictures no version under way shows, for the set's office, the Admin or the system; an audit row each. Only picture_clear_unused calls it, so the owner alone may.
    { function: 'picture_set_clear(uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // Reads whether sets are open and holds that row until the transaction ends. The app role's own triggers call it.
    { function: 'picture_sets_hold()', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // Marks one picture removed and blanks its texts, for an officer, the Admin or the Webmaster; an audit row. The api calls it.
    { function: 'picture_take_down(uuid,text,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'publication_ledger_lock()', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator', 'nwfl_worker'] },
    { function: 'publication_ledger_lock_trigger()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_original(bigint,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_record(text,uuid,text,bytea,jsonb,integer)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'publication_ledger_record_file(uuid,uuid,text,bytea,jsonb,integer)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'publication_ledger_stamp()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_stamp_change()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'publication_ledger_stamp_mark()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'redaction_approve(uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_mark_add(text,uuid,text,text,text,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_mark_add_file(uuid,text,text,uuid[],text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_mark_approve_removal(uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_mark_propose_removal(uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'redaction_propose(text,text,text,text,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // NEWS-RENDER R5a (0040): the render job's three, the worker's alone. They read and write render_job, render_payload
    // and audit_event only; never pdf_original or pdf_copy (the proof is never a stored_file).
    { function: 'render_job_claim(integer)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'render_job_finish(uuid,uuid,bytea,integer,jsonb,text)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'render_job_input(uuid,uuid)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    // NEWS-RENDER R5b-1 (0041): the app role's let-go of a withheld final's or an out-of-date proof's bytes (A21.5, A23
    // N-4). It reads render_job and edition and only sets render_payload.pdf to NULL; never pdf_original or pdf_copy.
    { function: 'render_job_let_go(uuid,bytea)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // ARCHIVE-SEARCH S1 (0032): the search index's two writers. Neither reads or writes pdf_original or pdf_copy: the item
    // writer takes text from the app, the page writer takes the worker's text for the copy the ledger says is served.
    { function: 'search_item_put(uuid,text,bytea,text,text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // ARCHIVE-SEARCH S2 (0034): the index sweep's two. One lists file ids and audiences from the ledger; the other deletes
    // index rows. Neither reads or writes pdf_original or pdf_copy.
    { function: 'search_page_lacking(integer)', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    { function: 'search_page_put(uuid,text,bytea,integer,text[],text[])', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    // ARCHIVE-SEARCH S2 (0034, S1 recheck 5 N2): the boot backfill's re-queue of a re-recorded item's files that lack
    // their rows. It reads the ledger, the index and pdf_copy's status, and queues pdf_regen; never a PDF's bytes.
    { function: 'search_page_requeue(uuid[])', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'search_page_sweep()', owner: 'nwfl_migrator', executors: ['nwfl_migrator', 'nwfl_worker'] },
    // S1 fix 1: the trigger that deletes a file's page rows when its audience may no longer open it; it reads no PDF.
    { function: 'search_page_unservable()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // PROFILE-ERASE (0036): the Admin's number correction and erasure on request; neither reads or writes a PDF. Each
    // writes signup_request and audit_event; the erasure writes member_account too, and through its triggers
    // signup_request again (the profile's erasure) and signup_claim_release.
    { function: 'signup_request_correct_number(uuid,text,text,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    { function: 'signup_request_erase(uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
    // 0048: the trigger on signup_request that deletes its one row of signup_late_check with the record; it reads no PDF.
    { function: 'signup_request_late_check_erased()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // NAME-HISTORY (0047): the two triggers on signup_request. One keeps the names before a change in member_name_history, or
    // empties it with the record; the other says whether the check confirmed the names on file. Neither reads or writes a PDF.
    { function: 'signup_request_name_history()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    { function: 'signup_request_names_confirmed()', owner: 'nwfl_migrator', executors: ['nwfl_migrator'] },
    // PUBLISH-TRUTH (0043): a copy of an original already stored for the same piece; reviewed against UNTRUSTED-PDF-GATE.
    { function: 'version_files_carry(uuid,uuid,text,text[],text)', owner: 'nwfl_migrator', executors: ['nwfl', 'nwfl_migrator'] },
  ],
  members: [],
  putOwner: [
    { function: 'pdf_original_put(uuid,bytea,text,text[],text)', owner: 'nwfl_migrator' },
  ],
};

const WHAT: Record<Name, string> = {
  writers: 'the roles that can write pdf_original',
  functions: 'the functions that name pdf_original (owner, SECURITY DEFINER, executors)',
  definers: 'the SECURITY DEFINER functions (owner, executors)',
  members: 'the members of role nwfl',
  putOwner: 'the owner of pdf_original_put',
};

describe.skipIf(!live)('UNTRUSTED-PDF-GATE catalog', () => {
  let database: string;
  let client: pg.Client;

  beforeAll(async () => {
    database = await freshDatabase('nwfl_gate_catalog');
    const run = await migrate(database);
    if (run.code !== 0) throw new Error(`migrate failed: ${run.stderr}`);
    const target = new URL(url as string);
    target.pathname = `/${database}`;
    client = new pg.Client({ connectionString: target.toString() });
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (database !== undefined) await dropDatabase(database);
  });

  it('nobody new can write pdf_original or reach it through a function, after every migration', async () => {
    const problems: string[] = [];
    const actual: Partial<Record<Name, unknown[]>> = {};
    for (const name of Object.keys(QUERIES) as Name[]) {
      const rows = (await client.query(QUERIES[name])).rows as unknown[];
      actual[name] = rows;
      if (JSON.stringify(rows) !== JSON.stringify(FROZEN[name])) {
        const now = rows.map((row) => JSON.stringify(row));
        const then = FROZEN[name].map((row) => JSON.stringify(row));
        const added = now.filter((row) => !then.includes(row));
        const removed = then.filter((row) => !now.includes(row));
        problems.push(
          `UNTRUSTED-PDF-GATE: the catalog changed: ${WHAT[name]} gained [${added.join(', ')}] and lost [${removed.join(', ')}]; review it against UNTRUSTED-PDF-GATE, then update FROZEN.${name} at test/gates/untrusted-pdf-catalog.test.ts in the same PR; ${SEE}`,
        );
      }
    }
    if (process.env['DUMP_GATE_CATALOG'] === '1') process.stdout.write(`${JSON.stringify(actual, null, 2)}\n`);
    if (problems.length > 0) throw new Error(problems.join('\n'));
    expect(problems).toEqual([]);
  });
});
