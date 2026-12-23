// ============================================================================
// The last word on the sharded test run (.github/workflows/api.yml, job test): did every test file run?
//
//   node scripts/shard-results.ts <merged-json-report> <file-list-json>
//
// `vitest --merge-reports` merges whatever shard reports it finds and does not know how many there should
// be, so a missing one would only make the run smaller. This compares the merged JSON report with what
// `vitest list --filesOnly --json` finds, and exits 1 unless each listed file is in the report exactly
// once, with a test, and the merged run succeeded. A skipped test is counted and allowed, as it is in an
// unsharded run. 2 is a usage error. Coverage is held to vitest.config.ts by the merge itself.
// ============================================================================
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: node scripts/shard-results.ts <merged-json-report> <file-list-json>';

type Map = Record<string, unknown>;
const isMap = (value: unknown): value is Map => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Each file of the report with its tests' statuses; undefined if any part is not what vitest writes. */
function ran(report: unknown): { file: string; statuses: unknown[] }[] | undefined {
  if (!isMap(report) || !Array.isArray(report['testResults'])) return undefined;
  const files: { file: string; statuses: unknown[] }[] = [];
  for (const result of report['testResults'] as unknown[]) {
    if (!isMap(result) || typeof result['name'] !== 'string' || !Array.isArray(result['assertionResults'])) return undefined;
    files.push({ file: result['name'], statuses: (result['assertionResults'] as unknown[]).map((test) => (isMap(test) ? test['status'] : undefined)) });
  }
  return files;
}

/** The files `vitest list` wrote; undefined if it is no such list. */
function listed(list: unknown): string[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const files = (list as unknown[]).map((entry) => (isMap(entry) ? entry['file'] : undefined));
  return files.every((file) => typeof file === 'string') ? files : undefined;
}

/** What keeps the merged report from proving that every listed file ran once; empty when it does. */
export function shardProblems(report: unknown, list: unknown): string[] {
  const files = listed(list);
  if (files === undefined) return ['not a vitest file list'];
  if (files.length === 0) return ['the list names no test file'];
  const results = ran(report);
  if (results === undefined) return ['not a vitest JSON report'];
  const found: string[] = [];
  for (const file of files) {
    const times = results.filter((result) => result.file === file).length;
    if (times === 0) found.push(`${file} did not run in any shard`);
    if (times > 1) found.push(`${file} is in the merged report ${times} times`);
  }
  for (const { file, statuses } of results) {
    if (!files.includes(file)) found.push(`${file} is not in the list of test files`);
    if (statuses.length === 0) found.push(`${file} ran no test`);
  }
  if ((report as Map)['success'] !== true) found.push('the merged run did not succeed');
  return found;
}

/** The command: 0 every file ran once, 1 not (or an unreadable file), 2 a usage error. */
export function main(argv: readonly string[], log: (line: string) => void): number {
  const [reportPath, listPath] = argv;
  if (argv.length !== 2 || reportPath === undefined || listPath === undefined) {
    log(USAGE);
    return 2;
  }
  let report: unknown;
  let list: unknown;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
    list = JSON.parse(readFileSync(listPath, 'utf8'));
  } catch (error) {
    log(`::error::test shards: cannot read the report or the list: ${(error as Error).message}`);
    return 1;
  }
  const problems = shardProblems(report, list);
  for (const problem of problems) log(`::error::test shards: ${problem}`);
  if (problems.length > 0) return 1;
  const results = ran(report)!;
  const statuses = results.flatMap((result) => result.statuses);
  const count = (status: string): number => statuses.filter((s) => s === status).length;
  log(`test shards: all ${results.length} test files ran once, ${statuses.length} tests (${count('passed')} passed, ${statuses.length - count('passed')} skipped)`);
  return 0;
}

// The command line itself; the test also runs it as a child process.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), (line) => console.log(line));
}
