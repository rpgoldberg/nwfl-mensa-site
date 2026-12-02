// NEWS-RENDER R0, items 3 and 5: one render, from input to PDF bytes or a named refusal, with stand-in
// "typst" scripts (exec and builtins only: under RLIMIT_NPROC=1 a script cannot fork). The real binary
// is run by test/render/*.test.ts.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MASTHEAD_ID, PHOTO_ID, images, syntheticEdition } from '../../test/render/fixture.js';
import { type RenderConfig, TEMPLATE, rootListing, renderIssue } from './render.js';
import { DEFAULT_LIMITS } from './typst.js';

const dir = mkdtempSync(path.join(tmpdir(), 'nwfl-render-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const scratch = path.join(dir, 'scratch');
mkdirSync(scratch);
/** A stand-in typst: finds its --root, then runs `body` (it may write no file: what it reports goes to stdout or stderr). */
const script = (name: string, body: string): string => {
  const file = path.join(dir, name);
  writeFileSync(file, ['#!/bin/sh', 'while [ "$1" != "--root" ]; do shift; done', 'root=$2', body, ''].join('\n'));
  chmodSync(file, 0o700);
  return file;
};
const config = (typst: string, extra: Partial<RenderConfig> = {}): RenderConfig => ({ typst, scratch, ...extra });
const render = (typst: string, input: unknown = syntheticEdition(), extra: Partial<RenderConfig> = {}, signal?: AbortSignal) =>
  renderIssue(input, { images: images(), creationSeconds: 4073587200, config: config(typst, extra), ...(signal ? { signal } : {}) });

describe('renderIssue', () => {
  it('refuses as root, before Typst, a root holding anything it did not write (N6)', async () => {
    const marker = path.join(dir, 'never-ran-root');
    const outcome = await render(script('root', `exec mkdir "${marker}"`), syntheticEdition(), { inspectRoot: (root) => writeFileSync(path.join(root, 'planted.typ'), 'x') });
    expect(outcome).toEqual({ kind: 'refused', code: 'root', warnings: [] });
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('counts preparing the input inside the wall time: past it, refused as limit and Typst never runs (S1)', async () => {
    const marker = path.join(dir, 'never-ran-late');
    let calls = 0;
    const outcome = await render(script('late', `exec mkdir "${marker}"`), syntheticEdition(), { clock: () => (calls++ === 0 ? 0 : 25_000) });
    expect(outcome).toEqual({ kind: 'refused', code: 'limit', warnings: [], detail: 'preparing the input took the wall time' });
    expect(existsSync(marker)).toBe(false);
  });

  it('gives Typst only what is left of the wall time', async () => {
    let calls = 0;
    const outcome = await render(script('limits', 'exec cat /proc/self/limits'), syntheticEdition(), { clock: () => (calls++ === 0 ? 0 : 12_000) });
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    // 20 s less the 12 s the clock says preparing took: 8 s, so 8 + 1 CPU seconds (typst.ts prlimitArgs).
    expect(outcome.pdf.toString('utf8')).toMatch(/Max cpu time\s+9\s+9/);
  });

  it('refuses as limit, before Typst, when preparing used the whole wall time to the millisecond', async () => {
    let calls = 0;
    // Preparing stops only past the deadline; at it exactly, nothing is left for Typst.
    const outcome = await render(script('never', `printf '%%PDF-1.7 never'`), syntheticEdition(), { clock: () => (calls++ === 0 ? 0 : 20_000) });
    expect(outcome).toEqual({ kind: 'refused', code: 'limit', warnings: [], detail: 'preparing the input took the wall time' });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('lets an error that is neither the input nor the time through, unchanged', async () => {
    const broken = new TypeError('a coverage that breaks');
    const coverage = { missing: () => { throw broken; } } as unknown as RenderConfig['coverage'];
    await expect(render(script('never', `printf '%%PDF-1.7 never'`), syntheticEdition(), { coverage })).rejects.toBe(broken);
  });

  it('writes a root holding only issue.json, the template and the given images, compiles it, and hands back the PDF from stdout', async () => {
    const outcome = await render(script('ok', `printf '%%PDF-1.7 stand-in'`));
    expect(outcome).toEqual({ kind: 'pdf', pdf: Buffer.from('%PDF-1.7 stand-in'), warnings: [] });
    // The job directory is gone afterwards.
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('shows the compile exactly that listing, and an empty, read-only package folder, in a job folder of its own', async () => {
    const outcome = await render(script('look', `printf '%%PDF-1.7 \n'; printf '%s\n' "$root"; exec find "$root" "$root/../packages" -printf '%P %m\n'`));
    if (outcome.kind !== 'pdf') throw new Error(outcome.code);
    const [first, rootLine, ...lines] = outcome.pdf.toString('utf8').split('\n');
    expect(first).toBe('%PDF-1.7 ');
    expect(rootLine).toMatch(new RegExp(`^${scratch}/job-[A-Za-z0-9_-]+/root$`));
    expect(lines.filter((line) => line !== '').sort()).toEqual([' 555', ' 700', 'img 700', `img/${MASTHEAD_ID}.png 600`, `img/${PHOTO_ID}.png 600`, 'issue.json 600', 'issue.typ 600'].sort());
  });

  it('hands the template the prepared data, and the template is the shipped one', async () => {
    const data = await render(script('data', 'exec cat "$root/issue.json"'));
    const template = await render(script('template', 'exec cat "$root/issue.typ"'));
    if (data.kind !== 'pdf' || template.kind !== 'pdf') throw new Error('refused');
    expect(JSON.parse(data.pdf.toString('utf8'))).toMatchObject({ schema: 'issue-render/1', audience: 'members', images: [MASTHEAD_ID, PHOTO_ID].sort() });
    expect(template.pdf.toString('utf8')).toBe(readFileSync(TEMPLATE, 'utf8'));
  });

  it('refuses input it cannot validate without starting Typst, naming where', async () => {
    const marker = path.join(dir, 'never-ran');
    const typst = script('never', `exec mkdir "${marker}"`);
    expect(await render(typst, { schema: 'nope' })).toEqual({ kind: 'refused', code: 'input', warnings: [], detail: 'issue-render input refused at $.schema' });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ['timeout', 'exec sleep 30', { limits: { ...DEFAULT_LIMITS, timeoutMs: 300 } }],
    ['output', 'exec head -c 1000000 /dev/zero', { limits: { ...DEFAULT_LIMITS, maxOutputBytes: 1024 } }],
    ['output', 'exec head -c 10 /dev/zero > file', {}],
    ['limit', 'kill -ABRT $$', {}],
    ['limit', 'kill -SEGV $$', {}],
    ['typst', 'exit 1', {}],
    ['unavailable', '', { prlimit: '/nonexistent/prlimit' }],
  ] as const)('refuses as %s', async (code, body, extra) => {
    const outcome = await render(script(`r-${code}-${body.length}`, body), syntheticEdition(), extra);
    expect(outcome).toMatchObject({ kind: 'refused', code });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('refuses as aborted when the caller hangs up', async () => {
    const controller = new AbortController();
    const pending = render(script('slow', 'exec sleep 30'), syntheticEdition(), {}, controller.signal);
    setTimeout(() => controller.abort(), 100);
    expect(await pending).toMatchObject({ kind: 'refused', code: 'aborted' });
  });

  it('refuses a PDF one byte over the output cap, and takes one exactly at it', async () => {
    const over = await render(script('just-over', 'printf "%%PDF-1.7 12345"'), syntheticEdition(), { limits: { ...DEFAULT_LIMITS, maxOutputBytes: 13 } });
    expect(over).toMatchObject({ kind: 'refused', code: 'output' });
    const at = await render(script('just-at', 'printf "%%PDF-1.7 1234"'), syntheticEdition(), { limits: { ...DEFAULT_LIMITS, maxOutputBytes: 13 } });
    expect(at).toMatchObject({ kind: 'pdf' });
  });

  it('refuses as typst an exit 0 with nothing on stdout', async () => {
    expect(await render(script('empty', 'exit 0'))).toMatchObject({ kind: 'refused', code: 'typst' });
  });

  it('keeps the warnings on a refusal, and the diagnostics without their messages', async () => {
    const input = syntheticEdition();
    (input['offices'] as Array<Record<string, unknown>>)[0] = { title: 'President', holders: ['Kanji \u6f22'] };
    const outcome = await render(script('diag', `echo "$root/issue.typ:3:1: error: the text \\"Kestrel Ambry\\" broke" >&2; echo 'warning: about "Kestrel Ambry"' >&2; exit 1`), input);
    expect(outcome).toEqual({ kind: 'refused', code: 'typst', warnings: [{ code: 'glyph-missing', count: 1, detail: 'U+6F22' }], detail: '1 error, 1 warning: issue.typ:3:1 error' });
    expect(JSON.stringify(outcome)).not.toContain('Kestrel');
  });
});

describe('rootListing', () => {
  it('lists every file and folder under a root, relative and sorted', () => {
    const root = path.join(dir, 'listing');
    mkdirSync(path.join(root, 'img'), { recursive: true });
    writeFileSync(path.join(root, 'img', 'a.png'), '');
    writeFileSync(path.join(root, 'issue.json'), '');
    expect(rootListing(root)).toEqual(['img', 'img/a.png', 'issue.json']);
  });
});
