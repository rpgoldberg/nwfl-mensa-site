// scripts/e2e-parts.mjs: the browser tests run in parts, each on its own runner, and this compares what
// the parts report with Playwright's own list of each suite. A part that ran the wrong tests, or none,
// would otherwise only make the run smaller, and still green.
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SUITES, checkParts, partsProblems, testsOf } from '../scripts/e2e-parts.mjs';

interface Made {
  file?: string;
  line?: number;
  title: string;
  project?: string;
  status?: string;
  results?: { status: string }[];
}

/** A Playwright JSON report: each test in a group of its file's suite. */
function report(tests: Made[], errors: unknown[] = []) {
  return {
    errors,
    suites: tests.map(({ file = 'a.spec.ts', line = 1, title, project = 'chromium-desktop', status = 'expected', results = [{ status: 'passed' }] }) => ({
      title: file,
      specs: [],
      suites: [{ title: 'a group', specs: [{ title, file, line, column: 3, tests: [{ projectName: project, status, results }] }] }],
    })),
  };
}
const [ONE, TWO, THREE] = [{ title: 'one' }, { title: 'two', line: 9 }, { title: 'one', project: 'webkit-iphone' }] as const;
const LIST = report([ONE, TWO, THREE].map((test) => ({ ...test, status: 'skipped', results: [] })));
const parts = (...given: ReturnType<typeof report>[]) => given.map((part, i) => ({ name: `part-${i + 1}`, report: part }));

const scratch = mkdtempSync(path.join(tmpdir(), 'e2e-parts-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('partsProblems', () => {
  it('finds nothing when the parts together ran every listed test once: passed, passed on a retry, or skipped by its own rule', () => {
    const flaky = { ...TWO, status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] };
    const skipped = { ...THREE, status: 'skipped', results: [{ status: 'skipped' }] };
    expect(partsProblems(LIST, parts(report([ONE]), report([flaky, skipped])))).toEqual([]);
  });

  it('tells tests apart by project, file, line, group and title', () => {
    expect(testsOf(LIST).map((test) => test.key)).toEqual(['[chromium-desktop] a.spec.ts:1:3 › a group › one', '[chromium-desktop] a.spec.ts:9:3 › a group › two', '[webkit-iphone] a.spec.ts:1:3 › a group › one']);
  });

  it('names a test that no part ran, and one that two parts ran', () => {
    expect(partsProblems(LIST, parts(report([ONE]), report([THREE])))).toEqual(['no part ran [chromium-desktop] a.spec.ts:9:3 › a group › two']);
    expect(partsProblems(LIST, parts(report([ONE, TWO]), report([TWO, THREE])))).toEqual(['[chromium-desktop] a.spec.ts:9:3 › a group › two ran 2 times: part-1, part-2']);
  });

  it('names a test that is not on the list', () => {
    expect(partsProblems(LIST, parts(report([ONE, TWO, THREE, { title: 'four' }])))).toEqual(['part-1 ran a test that is not on the list: [chromium-desktop] a.spec.ts:1:3 › a group › four']);
  });

  it('does not take a test that failed, or that never started, for one that ran', () => {
    expect(partsProblems(LIST, parts(report([ONE, TWO, { ...THREE, status: 'unexpected', results: [{ status: 'failed' }] }])))).toEqual(['part-1: [webkit-iphone] a.spec.ts:1:3 › a group › one is unexpected']);
    expect(partsProblems(LIST, parts(report([ONE, TWO, { ...THREE, status: 'skipped', results: [] }])))).toEqual(['part-1: [webkit-iphone] a.spec.ts:1:3 › a group › one never started']);
  });

  it('names errors outside the tests, no part at all, and an empty list', () => {
    expect(partsProblems(LIST, parts(report([ONE, TWO, THREE], [{}])))).toEqual(['part-1 reports 1 error outside its tests']);
    expect(partsProblems(LIST, [])).toEqual(['no part reported']);
    expect(partsProblems(report([]), parts(report([])))).toEqual(['the list is empty']);
  });
});

describe('the command', () => {
  /** A folder of reports, and a Playwright that lists LIST for every suite. */
  function made(files: Record<string, unknown>) {
    const dir = mkdtempSync(path.join(scratch, 'run-'));
    for (const [name, value] of Object.entries(files)) writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
    const lines: string[] = [];
    const asked: string[][] = [];
    const run = (listing: { status: number | null; stdout: string } = { status: 0, stdout: JSON.stringify(LIST) }) =>
      checkParts([dir], {
        spawn: (_command, args) => {
          asked.push(args.slice(1));
          return listing;
        },
        say: (line) => void lines.push(line),
      });
    return { dir, lines, asked, run };
  }
  const whole = report([ONE, TWO, THREE]);
  const good = { 'main.chromium-1.json': report([ONE, TWO]), 'main.webkit-1.json': report([THREE]), 'redaction.json': whole, 'editor-real.json': whole, 'public-only.json': whole };

  it('is 0 with the counts when every suite is whole, each listed by its own config', () => {
    const { run, lines, asked } = made(good);
    expect(run()).toBe(0);
    expect(asked).toEqual(SUITES.map(({ config }) => ['test', '-c', config, '--list', '--reporter=json']));
    expect(lines).toEqual(['main: 3 tests, each run once, in 2 parts', 'redaction: 3 tests, each run once, in 1 part', 'editor-real: 3 tests, each run once, in 1 part', 'public-only: 3 tests, each run once, in 1 part']);
  });

  it('is 1 for a missing part or suite, a report of no known suite, and a report that cannot be read', () => {
    const but = (left: string) => Object.fromEntries(Object.entries(good).filter(([name]) => name !== left));
    const missing = made(but('main.webkit-1.json'));
    expect(missing.run()).toBe(1);
    expect(missing.lines).toContain('::error::main: no part ran [webkit-iphone] a.spec.ts:1:3 › a group › one');
    const suite = made(but('redaction.json'));
    expect(suite.run()).toBe(1);
    expect(suite.lines).toContain('::error::redaction: no part reported');
    const other = made({ ...good, 'stray.json': whole });
    expect(other.run()).toBe(1);
    expect(other.lines).toContain('::error::stray.json is the report of no suite');
    const broken = made({ ...good, 'redaction.json': '{' });
    expect(broken.run()).toBe(1);
    expect(broken.lines.join('\n')).toMatch(/::error::redaction: cannot read its list or a report: /);
  });

  it('is 1 when Playwright cannot list a suite or there is no folder, and 2 on bad usage', () => {
    const { run, lines } = made(good);
    expect(run({ status: 1, stdout: '' })).toBe(1);
    expect(lines).toContain('::error::main: cannot read its list or a report: playwright --list ended with 1');
    const said: string[] = [];
    expect(checkParts([path.join(scratch, 'none')], { say: (line) => void said.push(line) })).toBe(1);
    expect(said[0]).toMatch(/^::error::cannot read the reports: /);
    expect(checkParts([], { say: (line) => void said.push(line) })).toBe(2);
    expect(said.at(-1)).toBe('usage: node scripts/e2e-parts.mjs <reports-dir>');
  });

  it('knows every Playwright config there is', () => {
    expect(SUITES.map(({ config }) => config).sort()).toEqual(readdirSync(path.resolve(import.meta.dirname, '..')).filter((file) => /^playwright.*\.config\.ts$/.test(file)).sort());
  });
});
