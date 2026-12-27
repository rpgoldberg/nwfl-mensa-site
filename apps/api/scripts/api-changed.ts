// ============================================================================
// Does a run of .github/workflows/api.yml have anything of the API to test? Its first job runs
//
//   node scripts/api-changed.ts <event> <base-sha> >> "$GITHUB_OUTPUT"
//
// and the other jobs are left out only when this succeeds and prints api=false. The workflow itself has no
// paths filter: a required check that never reports blocks its pull request for good.
//
// On a pull request the checkout is the merge of the branch into its base. git compares the two trees, so
// what counts is all that merging would change: force pushes, merged-in commits and the number of files make
// no difference. A move counts at both ends (--no-renames). A base that has moved on since shows its own
// changes too, which runs too much, never too little. Every other event runs everything, and so does a
// comparison that finds no file. Exit 1: it cannot tell (the jobs then run); 2: a usage error.
// It needs no package, no token and no network.
// ============================================================================
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const USAGE = 'usage: node scripts/api-changed.ts <event> <base-sha>';

/** The API's own directory. */
const API_DIR = 'apps/api/';
/**
 * What else its jobs test: their workflow, the linkcheck files the API copies or drives (test/links), and the
 * Privacy page, whose words the membership tests hold. test/tooling/api-changed.test.ts finds one left out.
 */
export const API_FILES: readonly string[] = [
  '.github/workflows/api.yml',
  'apps/linkcheck/src/urls.ts',
  'apps/linkcheck/src/check.ts',
  'apps/linkcheck/src/extract.ts',
  'apps/linkcheck/src/items.ts',
  'apps/linkcheck/test/urls.test.ts',
  'apps/linkcheck/test/url-rules.test.ts',
  'apps/linkcheck/test/fixtures/url-rules.json',
  'apps/linkcheck/package.json',
  'apps/linkcheck/package-lock.json',
  'apps/web/src/pages/privacy.astro',
];

/** Whether the API's jobs have to run for a change of this file, a path from the repository's root. */
export function concernsApi(file: string): boolean {
  return file.startsWith(API_DIR) || API_FILES.includes(file);
}

/** Whether the API's jobs have to run; throws when it cannot tell. */
export function apiChanged(event: string, base: string, cwd: string): boolean {
  if (event !== 'pull_request') return true;
  if (!/^[0-9a-f]{40}$/.test(base)) throw new Error(`the base "${base}" is no commit id`);
  const list = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--'], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const files = list.split('\0').filter((file) => file !== '');
  return files.length === 0 || files.some(concernsApi);
}

/** The command: prints api=true or api=false for GITHUB_OUTPUT; the exit code. */
export function main(argv: readonly string[], { cwd, out, err }: { cwd: string; out: (line: string) => void; err: (line: string) => void }): number {
  const [event, base] = argv;
  if (argv.length !== 2 || event === undefined || base === undefined) {
    err(USAGE);
    return 2;
  }
  let changed: boolean;
  try {
    changed = apiChanged(event, base, cwd);
  } catch (error) {
    err(`::error::cannot tell what changed, so the API's jobs run: ${(error as Error).message}`);
    return 1;
  }
  err(changed ? 'the API\u2019s jobs run' : 'nothing of the API changed');
  out(`api=${changed}`);
  return 0;
}

// The command line itself; the test also runs it as a child process.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2), { cwd: path.resolve(import.meta.dirname, '../../..'), out: console.log, err: console.error });
}
