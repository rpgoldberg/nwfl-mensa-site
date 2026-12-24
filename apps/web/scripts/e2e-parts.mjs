// e2e-parts.mjs: did the parts of the browser tests together run every test exactly once? The last e2e
// job of .github/workflows/web.yml runs, once every part has succeeded,
//
//   node scripts/e2e-parts.mjs <reports-dir>
//
// Each part leaves Playwright's JSON report there, named after its suite: main.<part>.json,
// redaction.json, editor-real.json, public-only.json. For each suite this asks Playwright for the whole
// list (--list, which starts no server and no browser) and exits 1 unless each listed test is in exactly
// one part's report, ran there, and nothing else did. A test skipped by its own rule has a result and
// counts as run, as it did in one job; one that never started has none. 2 is a usage error.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Each suite, by the name its reports carry, and the config that lists it. */
export const SUITES = [
  { suite: 'main', config: 'playwright.config.ts' },
  { suite: 'redaction', config: 'playwright.redaction.config.ts' },
  { suite: 'editor-real', config: 'playwright.editor-real.config.ts' },
  { suite: 'public-only', config: 'playwright.public-only.config.ts' },
];

/**
 * @typedef {{ projectName: string, status: string, results: unknown[] }} Test
 * @typedef {{ title: string, file: string, line: number, column: number, tests: Test[] }} Spec
 * @typedef {{ title: string, specs?: Spec[], suites?: Suite[] }} Suite
 * @typedef {{ suites?: Suite[], errors?: unknown[] }} Report
 */

/**
 * Every test of a report, under a key that no other test of the suite has.
 *
 * @param {Report} report
 */
export function testsOf(report) {
  /** @type {{ key: string, status: string, started: boolean }[]} */
  const tests = [];
  /**
   * @param {Suite[]} suites
   * @param {string[]} groups the titles above, without the file's
   */
  const walk = (suites, groups) => {
    for (const suite of suites) {
      for (const { title, file, line, column, tests: runs } of suite.specs ?? []) {
        for (const { projectName, status, results } of runs) tests.push({ key: `[${projectName}] ${[`${file}:${line}:${column}`, ...groups, title].join(' › ')}`, status, started: results.length > 0 });
      }
      for (const inner of suite.suites ?? []) walk([inner], [...groups, inner.title]);
    }
  };
  walk(report.suites ?? [], []);
  return tests;
}

/**
 * What keeps the parts from having run the listed tests, each once; empty when they did.
 *
 * @param {Report} list
 * @param {{ name: string, report: Report }[]} parts
 * @returns {string[]}
 */
export function partsProblems(list, parts) {
  if (parts.length === 0) return ['no part reported'];
  const listed = new Set(testsOf(list).map((test) => test.key));
  if (listed.size === 0) return ['the list is empty'];
  const problems = [];
  /** @type {Map<string, string[]>} */
  const ran = new Map();
  for (const { name, report } of parts) {
    const errors = report.errors?.length ?? 0;
    if (errors > 0) problems.push(`${name} reports ${errors} error${errors === 1 ? '' : 's'} outside its tests`);
    for (const { key, status, started } of testsOf(report)) {
      ran.set(key, [...(ran.get(key) ?? []), name]);
      if (!listed.has(key)) problems.push(`${name} ran a test that is not on the list: ${key}`);
      if (!started) problems.push(`${name}: ${key} never started`);
      else if (!['expected', 'flaky', 'skipped'].includes(status)) problems.push(`${name}: ${key} is ${status}`);
    }
  }
  for (const key of listed) {
    const where = ran.get(key) ?? [];
    if (where.length === 0) problems.push(`no part ran ${key}`);
    if (where.length > 1) problems.push(`${key} ran ${where.length} times: ${where.join(', ')}`);
  }
  return problems;
}

/**
 * @typedef {(command: string, args: string[], options: { encoding: 'utf8', maxBuffer: number, stdio: ['ignore', 'pipe', 'inherit'] }) => { status: number | null, stdout: string }} Spawn
 */

/**
 * The command: 0 when every suite is whole, 1 when one is not or cannot be read, 2 for a usage error.
 *
 * @param {string[]} args
 * @param {{ spawn?: Spawn, say?: (line: string) => void }} [deps]
 * @returns {number}
 */
export function checkParts(args, { spawn = spawnSync, say = console.log } = {}) {
  const [dir] = args;
  if (args.length !== 1 || dir === undefined) {
    say('usage: node scripts/e2e-parts.mjs <reports-dir>');
    return 2;
  }
  /** @type {string[]} */
  let files;
  try {
    files = readdirSync(dir).sort();
  } catch (error) {
    say(`::error::cannot read the reports: ${/** @type {Error} */ (error).message}`);
    return 1;
  }
  let code = 0;
  /** @param {string} line */
  const fail = (line) => {
    say(`::error::${line}`);
    code = 1;
  };
  for (const file of files) if (!SUITES.some(({ suite }) => file.split('.')[0] === suite)) fail(`${file} is the report of no suite`);
  const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
  for (const { suite, config } of SUITES) {
    try {
      const { status, stdout } = spawn(process.execPath, [cli, 'test', '-c', config, '--list', '--reporter=json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
      if (status !== 0) throw new Error(`playwright --list ended with ${status}`);
      const list = JSON.parse(stdout);
      const parts = files.filter((file) => file.split('.')[0] === suite).map((file) => ({ name: file.replace(/\.json$/, ''), report: JSON.parse(readFileSync(path.join(dir, file), 'utf8')) }));
      const problems = partsProblems(list, parts);
      for (const problem of problems) fail(`${suite}: ${problem}`);
      if (problems.length === 0) say(`${suite}: ${testsOf(list).length} tests, each run once, in ${parts.length} part${parts.length === 1 ? '' : 's'}`);
    } catch (error) {
      fail(`${suite}: cannot read its list or a report: ${/** @type {Error} */ (error).message}`);
    }
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = checkParts(process.argv.slice(2));
