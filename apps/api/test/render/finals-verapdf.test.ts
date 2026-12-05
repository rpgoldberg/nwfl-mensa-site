// ============================================================================
// NEWS-RENDER R5b-1, items 7, 8 and 13 on the real path of a final: a frozen
// edition on a live Postgres, its finals queued by the freeze, rendered by the
// worker's job with the real Typst (R0's local path) and passed by the PDF
// gate's own text check (gate-text.ts) before they are stored. Then, on the
// bytes stored:
//   item 8   veraPDF's PDF/UA-1 profile passes the members and the public final
//            with 0 failed rules, and fails an untagged PDF (the check checks);
//   item 7   the public final holds no members passage (the gate passed it for
//            its quotes, and pdf.js finds none of them);
//   item 13  each final's creation time is the edition's frozen_at, and the
//            same input renders the same bytes.
// veraPDF runs from its image, pinned by digest, in a capped container with no
// network and no core file, the PDFs mounted read-only.
// Every name and value here is made up.
// ============================================================================
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EDITION_SELECT, type EditionRow } from '../../src/content/editions.js';
import { ContentService } from '../../src/gen/nwfl/mensa/v1/content_pb.js';
import { textReply } from '../../src/pdf/gate-text.js';
import { drainRenderJobs, localRender } from '../../src/render/render-job.js';
import type { Texter } from '../../src/search/pages.js';
import { type Api, as, insertId, startApi } from '../helpers/api.js';
import { freezeChecked, membersSpan, paragraph, publishItem, text } from '../helpers/content.js';
import { live, url } from '../helpers/pg.js';
import { HAVE_TYPST, TYPST, inspect, scratchDir } from './inspect.js';

const EDITOR = as('editor-token');
/** The same pinned image as verapdf.test.ts (item 8). */
const VERAPDF = 'verapdf/cli:v1.30.4@sha256:3252b49319482369382ab44bcc661d5f7ac6f14d0d5d84a62df2d89b936c28c0';
const MEMBERS_PASSAGE = 'Members hear first about the Quillmere boathouse';

function veraPdf(dir: string, files: readonly string[]): Record<string, { compliant: boolean; failedRules: number }> {
  const run = spawnSync(
    'docker',
    [
      'run', '--rm', '--network', 'none', '--memory=2g', '--memory-swap=2g', '--pids-limit=512', '--cpus=2', '--cpuset-cpus=0-1', '--ulimit', 'core=1',
      '--read-only', '--tmpfs', '/tmp', '-v', `${dir}:/pdfs:ro`, VERAPDF, '--flavour', 'ua1', '--format', 'xml', ...files.map((f) => `/pdfs/${f}`),
    ],
    { encoding: 'utf8', timeout: 240_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.status !== 0 && run.status !== 1) throw new Error(`veraPDF exited ${run.status}: ${run.stderr.slice(0, 500)}`);
  const out: Record<string, { compliant: boolean; failedRules: number }> = {};
  for (const job of run.stdout.split('<job>').slice(1)) {
    const name = /<item[^>]*>\s*<name>\/pdfs\/([^<]+)<\/name>/.exec(job)?.[1] ?? '?';
    const report = /<validationReport[^>]*isCompliant="(true|false)"[^>]*>\s*<details[^>]*failedRules="(\d+)"/.exec(job);
    out[name] = report ? { compliant: report[1] === 'true', failedRules: Number(report[2]) } : { compliant: false, failedRules: -1 };
  }
  return out;
}

describe.skipIf(!live || !HAVE_TYPST)('a frozen edition’s finals, rendered for real (NEWS-RENDER R5b-1)', () => {
  let api: Api;
  let owner: pg.Client;
  let editionId: string;
  const scratch = scratchDir();
  const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-finals-vera-'));
  const gated: Array<{ quotes: readonly string[] }> = [];
  const gate: Texter = (job) => {
    gated.push({ quotes: job.quotes });
    return textReply({ kind: 'text', copy: job.copy, quotes: job.quotes });
  };
  const stored = async (): Promise<Array<{ audience: string; pdf: Buffer }>> =>
    (
      await owner.query<{ audience: string; pdf: Buffer }>(
        `SELECT j.audience, p.pdf FROM render_job j JOIN render_payload p ON p.job_id = j.id WHERE j.edition_id = $1 AND j.kind = 'final' AND j.status = 'done' ORDER BY j.audience`,
        [editionId],
      )
    ).rows;

  beforeAll(async () => {
    api = await startApi('nwfl_finals_vera');
    const db = (await api.pool.query<{ db: string }>('SELECT current_database() AS db')).rows[0]?.db as string;
    const target = new URL(url as string);
    target.pathname = `/${db}`;
    owner = new pg.Client({ connectionString: target.toString() });
    await owner.connect();
    const office = await insertId(api.pool, `INSERT INTO office (slug, title, kind) VALUES ('publications', 'Publications Officer', 'appointed') RETURNING id`);
    editionId = await insertId(
      api.pool,
      `INSERT INTO edition (slug, volume, issue_number, title, kind, period_start, period_end, status) VALUES ('2062-02', 72, 1, 'February-March 2062', 'regular', '2062-02-01', '2062-03-31', 'collecting') RETURNING id`,
    );
    await publishItem(api.pool, {
      slug: 'vera-front',
      officeId: office,
      title: 'President’s Letter',
      body: { blocks: [paragraph(text('Welcome to a made-up issue for the checker.'), membersSpan(` ${MEMBERS_PASSAGE}.`))] },
      editionId,
    });
    await publishItem(api.pool, { slug: 'vera-article', kind: 'article', officeId: office, title: 'A Made-up Article', body: { blocks: [paragraph(text('Everyone may read this article.'))] }, editionId });
    await freezeChecked(api.client(ContentService), editionId, EDITOR);
    await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }), gate });
  }, 300_000);

  afterAll(async () => {
    await owner?.end();
    await api?.close();
    scratch.remove();
    rmSync(dir, { recursive: true, force: true });
  });

  it('item 7: both finals were gated before they were stored; the public one for the members passage, which it does not print', async () => {
    const finals = await stored();
    expect(finals.map((f) => f.audience)).toEqual(['members', 'public']);
    expect(gated).toHaveLength(2);
    expect(gated.some((g) => g.quotes.some((q) => q.includes('Quillmere boathouse')))).toBe(true);
    const squeeze = (s: string) => s.replace(/\s+/g, '');
    const [members, pub] = finals as unknown as [{ pdf: Buffer }, { pdf: Buffer }];
    expect(squeeze((await inspect(members.pdf)).text)).toContain(squeeze(MEMBERS_PASSAGE));
    expect(squeeze((await inspect(pub.pdf)).text)).not.toContain(squeeze('Quillmere'));
  }, 120_000);

  it('item 8: veraPDF PDF/UA-1 passes both stored finals with 0 failed rules, and fails an untagged PDF', async () => {
    for (const f of await stored()) writeFileSync(path.join(dir, `${f.audience}.pdf`), f.pdf);
    const untagged = await PDFDocument.create({ updateMetadata: false });
    untagged.addPage([612, 792]).drawText('An untagged page.', { x: 72, y: 700, size: 12, font: await untagged.embedFont(StandardFonts.Helvetica) });
    writeFileSync(path.join(dir, 'untagged.pdf'), await untagged.save());
    chmodSync(dir, 0o755);
    for (const name of ['members.pdf', 'public.pdf', 'untagged.pdf']) chmodSync(path.join(dir, name), 0o644);
    const verdicts = veraPdf(dir, ['members.pdf', 'public.pdf', 'untagged.pdf']);
    expect(verdicts['members.pdf']).toEqual({ compliant: true, failedRules: 0 });
    expect(verdicts['public.pdf']).toEqual({ compliant: true, failedRules: 0 });
    expect(verdicts['untagged.pdf']?.compliant).toBe(false);
  }, 300_000);

  it('item 13: each final is created at the edition’s frozen_at, and the same input renders the same bytes', async () => {
    const edition = (await api.pool.query<EditionRow>(`${EDITION_SELECT} WHERE e.id = $1`, [editionId])).rows[0] as EditionRow;
    const frozen = edition.frozen_at as Date;
    for (const f of await stored()) {
      const doc = await PDFDocument.load(f.pdf, { updateMetadata: false });
      expect(Math.floor((doc.getCreationDate()?.getTime() ?? 0) / 1000), f.audience).toBe(Math.floor(frozen.getTime() / 1000));
    }
    // The keeper's same input, queued again (as after a refusal that says nothing of the input), renders the same bytes.
    const before = await stored();
    await owner.query(`UPDATE render_job SET file_id = NULL, status = 'refused', refusal = 'superseded', pages = NULL, size_bytes = NULL, sha256 = NULL WHERE edition_id = $1 AND kind = 'final'`, [editionId]);
    const { keepAllFinals } = await import('../../src/content/finals.js');
    const { calendarSource } = await import('../../src/events/service.js');
    const { createStructuredLogger } = await import('../../src/platform/logger.js');
    await keepAllFinals({ db: api.pool, calendar: calendarSource(api.pool, createStructuredLogger({ sink: () => {} })), readImage: () => Promise.resolve(undefined) });
    await drainRenderJobs(api.worker, { render: localRender({ typst: TYPST as string, scratch: scratch.dir }), gate });
    const after = await stored();
    expect(after.map((f) => f.audience)).toEqual(['members', 'public']);
    for (const [i, f] of after.entries()) expect(f.pdf.equals((before[i] as { pdf: Buffer }).pdf), f.audience).toBe(true);
  }, 300_000);
});
