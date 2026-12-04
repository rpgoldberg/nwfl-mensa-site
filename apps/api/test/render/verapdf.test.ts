// ============================================================================
// NEWS-RENDER item 8 (A1, A5): veraPDF's PDF/UA-1 profile passes the members
// and the public copy of the synthetic edition with 0 failed rules, and a
// negative control, an untagged PDF, fails it: so the check really checks.
// veraPDF runs from its image, pinned by digest, in a capped container with
// no network, the PDFs mounted read-only.
// ============================================================================
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { images, syntheticEdition } from './fixture.js';
import { HAVE_TYPST, realRender, scratchDir } from './inspect.js';

export const VERAPDF = 'verapdf/cli:v1.30.4@sha256:3252b49319482369382ab44bcc661d5f7ac6f14d0d5d84a62df2d89b936c28c0';

interface Verdict {
  compliant: boolean;
  failedRules: number;
}

/** veraPDF's PDF/UA-1 verdict on each file in `dir`, by file name. */
function veraPdf(dir: string, files: readonly string[]): Record<string, Verdict> {
  // veraPDF exits 1 when a file is not compliant (the negative control), so the status is read, not thrown.
  const run = spawnSync(
    'docker',
    ['run', '--rm', '--network', 'none', '--memory=2g', '--memory-swap=2g', '--pids-limit=512', '--cpus=2', '--cpuset-cpus=0-1', '--read-only', '--tmpfs', '/tmp', '-v', `${dir}:/pdfs:ro`, VERAPDF, '--flavour', 'ua1', '--format', 'xml', ...files.map((f) => `/pdfs/${f}`)],
    { encoding: 'utf8', timeout: 240_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.status !== 0 && run.status !== 1) throw new Error(`veraPDF exited ${run.status}: ${run.stderr.slice(0, 500)}`);
  const xml = run.stdout;
  const out: Record<string, Verdict> = {};
  for (const job of xml.split('<job>').slice(1)) {
    const name = /<item[^>]*>\s*<name>\/pdfs\/([^<]+)<\/name>/.exec(job)?.[1] ?? '?';
    const report = /<validationReport[^>]*isCompliant="(true|false)"[^>]*>\s*<details[^>]*failedRules="(\d+)"/.exec(job);
    out[name] = report ? { compliant: report[1] === 'true', failedRules: Number(report[2]) } : { compliant: false, failedRules: -1 };
  }
  return out;
}

describe.skipIf(!HAVE_TYPST)('item 8: veraPDF, PDF/UA-1', () => {
  const scratch = scratchDir();
  const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-vera-'));
  beforeAll(() => {
    try {
      execFileSync('docker', ['image', 'inspect', VERAPDF], { stdio: 'ignore' });
    } catch {
      execFileSync('docker', ['pull', '--quiet', VERAPDF], { stdio: 'ignore', timeout: 300_000 });
    }
  }, 300_000);
  afterAll(() => {
    scratch.remove();
    rmSync(dir, { recursive: true, force: true });
  });

  it('passes the members and the public copy with 0 failed rules, and fails an untagged PDF', async () => {
    const pub = syntheticEdition();
    pub['audience'] = 'public';
    // R3a (D5): a public input carries no figures.
    pub['treasurer'] = null;
    pub['membership'] = null;
    for (const [name, input] of [['members.pdf', syntheticEdition()], ['public.pdf', pub]] as const) {
      const outcome = await realRender(input, images(), scratch.dir);
      if (outcome.kind !== 'pdf') throw new Error(`${name}: ${outcome.code}`);
      writeFileSync(path.join(dir, name), outcome.pdf);
    }
    const untagged = await PDFDocument.create({ updateMetadata: false });
    untagged.addPage([612, 792]).drawText('An untagged page.', { x: 72, y: 700, size: 12, font: await untagged.embedFont(StandardFonts.Helvetica) });
    writeFileSync(path.join(dir, 'untagged.pdf'), await untagged.save());
    chmodSync(dir, 0o755);
    for (const name of ['members.pdf', 'public.pdf', 'untagged.pdf']) chmodSync(path.join(dir, name), 0o644);
    const verdicts = veraPdf(dir, ['members.pdf', 'public.pdf', 'untagged.pdf']);
    expect(verdicts['members.pdf']).toEqual({ compliant: true, failedRules: 0 });
    expect(verdicts['public.pdf']).toEqual({ compliant: true, failedRules: 0 });
    expect(verdicts['untagged.pdf']?.compliant).toBe(false);
    expect(verdicts['untagged.pdf']?.failedRules).toBeGreaterThan(0);
  }, 300_000);
});
