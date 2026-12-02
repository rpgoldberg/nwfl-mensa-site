// ============================================================================
// NEWS-RENDER R3a, the 12-15 next proof, end to end on a live database and
// the real Typst binary: the Treasurer's form (SaveTreasurerReport) refuses a
// bad sum and takes a good one, the Membership Officer's takes the counts,
// the Editor freezes the issue on the hashes they checked, and then:
//   - the members PDF shows the Treasurer's report and the membership figures
//     as tables, in dollars and cents;
//   - the public PDF shows neither table and none of the figures;
//   - the PDFs are built from the very input the freeze stored the hash of.
// Counts print grouped as money is (FIX-R3a-1 N-5): 4,413.
// With PROBE_OUT set, both PDFs are written there for the report.
// Every name and figure here is made up.
// ============================================================================
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { Code } from '@connectrpc/connect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../../src/auth/caller.js';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { calendarSource } from '../../src/events/service.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { type BuiltIssue, buildIssueRender } from '../../src/render/issue-input.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, publishItem } from '../helpers/content.js';
import { live } from '../helpers/pg.js';
import { HAVE_TYPST, inspect, nodes, realRender, scratchDir, squeeze } from './inspect.js';

const EDITOR_CALLER: Caller = { kind: 'user', subject: 'sub-x', groups: ['nwfl-members', 'nwfl-officers', 'nwfl-office-editor'], scopes: [], audience: 'officers' };
const TREASURER = as('treasurer-token');
const MEMBERSHIP = as('approver-token');
const EDITOR = as('editor-token');
/** 7,319.11 + 44.17 - 9.19 = 7,354.09. */
const REPORT = { periodLabel: 'January and February 2099', beginningCents: 731911n, depositsCents: 4417n, checksCents: 919n, endingCents: 735409n };
const STATS = { periodLabel: 'January and February 2099', entered: 4413, exited: 2917, total: 6271 };

describe.skipIf(!live || !HAVE_TYPST)('the 12-15 next proof: the Treasurer form refuses a bad sum, and the members PDF shows the table', () => {
  let api: Api;
  let edition: EditionRow;
  const scratch = scratchDir();
  const built: Record<string, BuiltIssue> = {};
  const pdfs: Record<string, Buffer> = {};
  let refusal = '';

  beforeAll(async () => {
    api = await startApi('nwfl_render_figures');
    const { pool } = api;
    const content = api.client(ContentService);
    const office = await insertId(pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    const editionId = await insertId(
      pool,
      `INSERT INTO edition (slug, title, kind, period_start, period_end, status, volume, issue_number)
       VALUES ('2099-02', 'February-March 2099', 'regular', '2099-02-01', '2099-03-31', 'drafting', 99, 1) RETURNING id`,
    );
    await publishItem(pool, {
      slug: 'fig-article',
      officeId: office,
      title: 'A Made-up Article',
      editionId,
      body: { blocks: [{ type: 'paragraph', children: [{ type: 'text', text: 'An article beside the figures.', bold: false, italic: false }] }] },
    });
    // The bad sum first: refused, nothing stored.
    refusal = await content.saveTreasurerReport({ editionId, report: { ...REPORT, endingCents: 735408n } }, TREASURER).then(
      () => 'saved',
      (error: { code: Code; rawMessage: string }) => `${Code[error.code]}: ${error.rawMessage}`,
    );
    await content.saveTreasurerReport({ editionId, report: REPORT }, TREASURER);
    await content.saveMembershipStats({ editionId, stats: STATS }, MEMBERSHIP);
    await freezeChecked(content, editionId, EDITOR);
    edition = (await pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [editionId])).rows[0] as EditionRow;
    const deps = { db: pool, calendar: calendarSource(pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) };
    for (const audience of ['members', 'public'] as const) {
      built[audience] = await buildIssueRender(deps, EDITOR_CALLER, edition, audience);
      const outcome = await realRender(built[audience].input, built[audience].images, scratch.dir, {}, built[audience].creationSeconds);
      if (outcome.kind !== 'pdf') throw new Error(`refused: ${outcome.code} ${outcome.detail ?? ''}`);
      pdfs[audience] = outcome.pdf;
      const out = process.env['PROBE_OUT'];
      if (out !== undefined) writeFileSync(path.join(out, `figures-${audience}.pdf`), outcome.pdf);
    }
  }, 180_000);

  afterAll(async () => {
    scratch.remove();
    await api?.close();
  });

  it('the Treasurer form refused the bad sum with its own message, and stored the good report', async () => {
    expect(refusal).toBe(
      'InvalidArgument: The ending balance does not add up: the beginning balance plus deposits minus checks is $7,354.09, not $7,354.08. Check each amount.',
    );
    expect((await api.pool.query(`SELECT ending_cents FROM treasurer_report WHERE edition_id = $1`, [edition.id])).rows).toEqual([{ ending_cents: '735409' }]);
  });

  it('the members PDF shows the Treasurer\'s report and the membership figures as tables', async () => {
    const seen = await inspect(pdfs['members'] as Buffer);
    const all = squeeze(seen.text).replace(/’/g, "'");
    for (const words of ["Treasurer'sReport", 'JanuaryandFebruary2099', 'Beginningbalance7,319.11', 'Deposits44.17', 'Checksanddeductions9.19', 'Endingbalance7,354.09']) expect(all).toContain(words);
    for (const words of ['MembershipReport', 'Newmembers4,413', 'Memberswholeft2,917', 'Totalmembers6,271']) expect(all).toContain(words);
    expect(nodes(seen.structure, 'Table').length).toBeGreaterThanOrEqual(3);
  });

  it('the public PDF shows neither table and none of the figures', async () => {
    const all = squeeze((await inspect(pdfs['public'] as Buffer)).text).replace(/’/g, "'");
    expect(all).toContain('AMade-upArticle');
    for (const words of ["Treasurer'sReport", 'MembershipReport', '7,319.11', '7,354.09', '4,413', '4413', '2,917', '2917', '6,271', '6271', 'JanuaryandFebruary2099']) expect(all).not.toContain(words);
    expect([built['public']?.input.treasurer, built['public']?.input.membership]).toEqual([null, null]);
  });

  it('renders each copy from the very input whose hash the freeze stored (S11)', async () => {
    const { rows } = await api.pool.query<{ m: Buffer; p: Buffer }>(`SELECT frozen_members_input_sha256 AS m, frozen_public_input_sha256 AS p FROM edition WHERE id = $1`, [edition.id]);
    const sha = (audience: string): Buffer => createHash('sha256').update(JSON.stringify(built[audience]?.input)).digest();
    expect(rows[0]?.m.equals(sha('members'))).toBe(true);
    expect(rows[0]?.p.equals(sha('public'))).toBe(true);
  });
});
