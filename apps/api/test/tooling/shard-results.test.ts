// scripts/shard-results.ts compares the merged report of the test shards with the list of test files
// vitest itself finds. vitest merges whatever reports it is given, so a shard whose report is missing
// would only make the merged run smaller, and still green; the last test job checks it here.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { main, shardProblems } from '../../scripts/shard-results.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const A = '/repo/apps/api/src/a.test.ts';
const B = '/repo/apps/api/test/b.test.ts';
const LIST = [{ file: A }, { file: B }];

/** A vitest JSON report: each file with the statuses of its tests. */
function report(files: [string, string[]][], success = true): unknown {
  return { success, testResults: files.map(([name, statuses]) => ({ name, status: 'passed', assertionResults: statuses.map((status) => ({ status })) })) };
}

const scratch = mkdtempSync(path.join(tmpdir(), 'shard-results-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe('scripts/shard-results.ts', () => {
  it('passes when every listed file is in the merged report once, a skipped test included', () => {
    expect(shardProblems(report([[A, ['passed', 'skipped']], [B, ['passed']]]), LIST)).toEqual([]);
  });

  it('fails when a listed file is missing, as when a shard left no report', () => {
    expect(shardProblems(report([[A, ['passed']]]), LIST)).toEqual([`${B} did not run in any shard`]);
  });

  it('fails when a file ran twice, ran no test, or is not one of the listed files', () => {
    expect(shardProblems(report([[A, ['passed']], [A, ['passed']], [B, ['passed']]]), LIST)).toEqual([`${A} is in the merged report 2 times`]);
    expect(shardProblems(report([[A, []], [B, ['passed']]]), LIST)).toEqual([`${A} ran no test`]);
    expect(shardProblems(report([[A, ['passed']], [B, ['passed']]]), [{ file: A }])).toEqual([`${B} is not in the list of test files`]);
  });

  it('fails when the merged run did not succeed', () => {
    expect(shardProblems(report([[A, ['passed']], [B, ['failed']]], false), LIST)).toEqual(['the merged run did not succeed']);
  });

  it('fails on an empty or malformed list, and on what is no report', () => {
    expect(shardProblems(report([]), [])).toEqual(['the list names no test file']);
    expect(shardProblems(report([]), { file: A })).toEqual(['not a vitest file list']);
    expect(shardProblems(report([]), [{ file: A }, 'junk'])).toEqual(['not a vitest file list']);
    expect(shardProblems(null, LIST)).toEqual(['not a vitest JSON report']);
    expect(shardProblems({ success: true, testResults: ['junk'] }, LIST)).toEqual(['not a vitest JSON report']);
    expect(shardProblems({ success: true, testResults: [{ name: A }] }, LIST)).toEqual(['not a vitest JSON report']);
  });

  it('as a command: 0 with the counts, 1 on a problem or an unreadable file, 2 on bad usage', () => {
    const file = (name: string, value: unknown): string => {
      const full = path.join(scratch, name);
      writeFileSync(full, typeof value === 'string' ? value : JSON.stringify(value));
      return full;
    };
    const list = file('list.json', LIST);
    const run = (...argv: string[]): [number, string[]] => {
      const lines: string[] = [];
      return [main(argv, (line) => lines.push(line)), lines];
    };
    expect(run(file('good.json', report([[A, ['passed', 'skipped']], [B, ['passed']]])), list)).toEqual([0, ['test shards: all 2 test files ran once, 3 tests (2 passed, 1 skipped)']]);
    expect(run(file('short.json', report([[A, ['passed']]])), list)).toEqual([1, [`::error::test shards: ${B} did not run in any shard`]]);
    const [code, lines] = run(file('bad.json', '{ not json'), list);
    expect(code).toBe(1);
    expect(lines[0]).toMatch(/^::error::test shards: cannot read the report or the list: /);
    expect(run(list)).toEqual([2, ['usage: node scripts/shard-results.ts <merged-json-report> <file-list-json>']]);
  });

  it('runs as a plain node script, the way the workflow starts it', async () => {
    const failed = await promisify(execFile)(process.execPath, ['scripts/shard-results.ts'], { cwd: API }).then(() => undefined, (error: { code: number; stdout: string }) => error);
    expect(failed?.code).toBe(2);
    expect(failed?.stdout).toContain('usage: node scripts/shard-results.ts');
  });
});
