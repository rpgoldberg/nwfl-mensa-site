// The web app's CI: .github/workflows/web.yml at the repository root, the only
// place GitHub reads workflows from. It runs when apps/web or the workflow
// itself changes, inside apps/web.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import type { PlaywrightTestConfig } from '@playwright/test';

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'web.yml'), 'utf8');

/** The body of one job: from its key to the next job key. */
function job(name: string): string {
  const start = ci.search(new RegExp(`^  ${name}:$`, 'm'));
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.search(/^ {2}[\w-]+:$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

interface Job {
  name?: string;
  if?: unknown;
  needs?: unknown;
  'timeout-minutes'?: number;
  strategy?: { 'fail-fast'?: unknown; matrix: { browser: string[]; shard: number[]; include: { browser: string; projects: string }[] } };
  steps: { id?: string; if?: unknown; 'timeout-minutes'?: number; run?: string; uses?: string; env?: Record<string, unknown>; with?: Record<string, unknown>; 'continue-on-error'?: unknown }[];
}

/** One job as GitHub reads it. */
const parsed = (name: string): Job => (parse(ci) as { jobs: Record<string, Job> }).jobs[name]!;

/** Each of these is in the job, and in this order. */
function inOrder(body: string, steps: string[]): void {
  const at = steps.map((step) => body.search(new RegExp(step, 'm')));
  for (const [i, where] of at.entries()) expect(where, steps[i]).toBeGreaterThan(-1);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
}

/** The main suite's config, as CI reads it. */
let config: PlaywrightTestConfig;
beforeAll(async () => {
  vi.stubEnv('CI', 'true');
  config = (await import('../playwright.config')).default;
});
afterAll(() => vi.unstubAllEnvs());

const JOBS = ['lint', 'typecheck', 'unit', 'e2e-part', 'e2e-real', 'e2e', 'docker', 'publish'];

describe('web workflow', () => {
  it('runs only for changes to the web app, the API protos its client is generated from, the API the leak test runs, the checker the machine route test drives, or itself, on pushes and pull requests', () => {
    const triggers = ci.slice(0, ci.search(/^permissions:/m));
    const paths = String.raw`    paths: \['apps/web/\*\*', 'apps/api/proto/\*\*', 'apps/api/src/\*\*', 'apps/api/migrations/\*\*', 'apps/api/scripts/\*\*', 'apps/api/vendor/\*\*', 'apps/api/test/helpers/\*\*', 'apps/linkcheck/src/\*\*', 'apps/linkcheck/test/helpers/\*\*', 'apps/linkcheck/package-lock\.json', '\.github/workflows/web\.yml'\]$`;
    for (const event of ['push', 'pull_request']) expect(triggers).toMatch(new RegExp(`^  ${event}:\\n(?:    .*\\n)*?${paths}`, 'm'));
  });

  it('runs every step inside apps/web', () => {
    expect(ci).toMatch(/^defaults:\n {2}run:\n {4}working-directory: apps\/web$/m);
  });

  it('has these jobs and no other', () => {
    expect([...ci.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]).filter((name) => !['push', 'pull_request', 'run'].includes(name!))).toEqual(JOBS);
  });

  it('pins every action to a full commit SHA', () => {
    const uses = [...ci.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('takes Node from apps/web/.nvmrc and caches by the app lockfile', () => {
    const setups = ci.match(/uses: actions\/setup-node@\S+.*\n(?: {8}.*\n)+/g) ?? [];
    expect(setups.length).toBe(6);
    for (const setup of setups) {
      expect(setup).toMatch(/node-version-file: apps\/web\/\.nvmrc$/m);
      expect(setup).toMatch(/cache-dependency-path: apps\/web\/package-lock\.json$/m);
    }
    expect(readFileSync(path.join(ROOT, 'apps', 'web', '.nvmrc'), 'utf8').trim()).toMatch(/^24\.\d+\.\d+$/);
  });

  it('reads the repository, and only the publishing job may write packages', () => {
    expect(ci).toMatch(/^permissions:\n {2}contents: read$/m);
    const writes = ci.split('\n').filter((line) => /\bwrite\b/.test(line) && !/^\s*#/.test(line));
    expect(writes).toEqual(['      packages: write']);
    expect(job('publish')).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}packages: write$/m);
  });

  it('lints and typechecks', () => {
    expect(job('lint')).toMatch(/run: npm run lint$/m);
    expect(job('typecheck')).toMatch(/run: npm run typecheck$/m);
  });

  it('runs the unit tests with the coverage gate, and keeps the report', () => {
    expect(job('unit')).toMatch(/run: npm run test:coverage$/m);
    expect(job('unit')).toMatch(/path: apps\/web\/coverage\/$/m);
  });

  it('runs them with the throwaway Postgres and the checker installed: the machine route test drives the real API and checker (MACHINE-ROUTE)', () => {
    const unit = job('unit');
    const order = [
      String.raw`run: npm ci --ignore-scripts\n {8}working-directory: apps/api`,
      String.raw`run: npm ci --ignore-scripts\n {8}working-directory: apps/linkcheck`,
      String.raw`run: sh \.\./api/scripts/test-db\.sh start >> "\$GITHUB_ENV"`,
      'run: npm run test:coverage',
      String.raw`- if: always\(\) && env\.NWFL_TEST_PG_CONTAINER != ''\n {8}run: sh \.\./api/scripts/test-db\.sh stop "\$NWFL_TEST_PG_CONTAINER"`,
    ].map((step) => unit.search(new RegExp(step, 'm')));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('runs the main browser suite in parts, by browser and then by shard, each on the built site with the browser it needs', () => {
    const part = parsed('e2e-part');
    const { browser, shard, include } = part.strategy!.matrix;
    expect(part.strategy!['fail-fast']).toBe(false);
    expect(shard).toEqual(shard.map((_, i) => i + 1));
    // Every project of the config belongs to one browser's parts; the last job would find a missing one too.
    expect(include.map((entry) => entry.browser)).toEqual(browser);
    const projects = include.flatMap((entry) => entry.projects.split(' ').map((option) => option.replace(/^--project=/, '')));
    expect(projects.sort()).toEqual((config.projects ?? []).map((project) => project.name).sort());
    const run = part.steps.find((step) => step.run?.includes('npm run e2e '))!;
    expect(run.run).toBe('sh scripts/capped.sh npm run e2e -- $PROJECTS --shard="$SHARD/$SHARDS"');
    expect(run.env).toEqual({ PROJECTS: '${{ matrix.projects }}', SHARD: '${{ matrix.shard }}', SHARDS: shard.length, PLAYWRIGHT_JSON_OUTPUT_FILE: '${{ runner.temp }}/e2e/main.${{ matrix.browser }}-${{ matrix.shard }}.json' });
    inOrder(job('e2e-part'), ['run: sh scripts/install-browsers.sh \\$\\{\\{ matrix\\.browser \\}\\}$', 'run: npm run build$', 'run: sh scripts/capped.sh npm run e2e -- ']);
  });

  it('runs the leak test and the officers\u2019 editor against the real API, on the full build, before the public-only build replaces it, and the canary last', () => {
    const real = job('e2e-real');
    expect(real.match(/run: .*install-browsers/g)).toHaveLength(1);
    inOrder(real, [
      'run: sh scripts/install-browsers.sh chromium webkit$',
      'run: npm run build$',
      'run: npm ci --ignore-scripts && npm run build\\n {8}working-directory: apps/api$',
      'run: sh \\.\\./api/scripts/test-db\\.sh start >> "\\$GITHUB_ENV"$',
      'run: sh scripts/capped.sh npm run e2e:redaction$',
      'run: sh scripts/capped.sh npm run e2e:editor-real$',
      // The throwaway database goes, by the id it was started with, whatever happened.
      '- if: always\\(\\) && env\\.NWFL_TEST_PG_CONTAINER != \'\'\\n {8}run: sh \\.\\./api/scripts/test-db\\.sh stop "\\$NWFL_TEST_PG_CONTAINER"$',
      'run: npm run build:public-only$',
      'run: sh scripts/capped.sh npm run e2e:public-only$',
    ]);
    const { steps } = parsed('e2e-real');
    for (const suite of ['redaction', 'editor-real', 'public-only']) expect(steps.find((step) => step.run === `sh scripts/capped.sh npm run e2e:${suite}`)?.env, suite).toEqual({ PLAYWRIGHT_JSON_OUTPUT_FILE: `\${{ runner.temp }}/e2e/${suite}.json` });
  });

  it('gives every part a time limit, and Playwright a shorter one of its own on CI, so that a hang ends with its test named', async () => {
    const minutes = 60_000;
    expect(parsed('e2e-part')['timeout-minutes']! * minutes).toBeGreaterThan(config.globalTimeout!);
    const real = await Promise.all([import('../playwright.redaction.config'), import('../playwright.editor-real.config'), import('../playwright.public-only.config')]);
    const limits = real.map((one) => one.default.globalTimeout!);
    for (const limit of [config.globalTimeout!, ...limits]) expect(limit).toBeGreaterThan(0);
    expect(parsed('e2e-real')['timeout-minutes']! * minutes).toBeGreaterThan(limits.reduce((sum, limit) => sum + limit, 0));
    expect(parsed('e2e')['timeout-minutes']).toBeLessThanOrEqual(10);
    // A slow package mirror must not eat the part's time: the script tries again, and this limit is behind it.
    for (const name of ['e2e-part', 'e2e-real']) expect(parsed(name).steps.find((step) => step.run?.startsWith('sh scripts/install-browsers.sh '))?.['timeout-minutes'], name).toBe(10);
  });

  it('runs no more browsers at once than half of the runner\u2019s four cores, whatever the machine', () => {
    expect(config.workers).toBe(2);
  });

  it('keeps the report and traces of a failed part under a name of its own, and hands every part\u2019s list to the last job', () => {
    for (const [name, own] of [['e2e-part', '-${{ matrix.browser }}-${{ matrix.shard }}'], ['e2e-real', '-real']] as const) {
      const uploads = parsed(name).steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@'));
      expect(uploads).toHaveLength(3);
      expect(uploads.find((step) => step.if === 'failure()')?.with, name).toMatchObject({ name: `web-playwright-report${own}`, path: 'apps/web/playwright-report/\napps/web/test-results/\n' });
      // GitHub's storage fails now and then after a whole part has passed: one more try, and that one may fail the part.
      const [first, again] = uploads.filter((step) => step.if !== 'failure()');
      expect([first!.id, first!['continue-on-error'], first!.if]).toEqual(['list', true, undefined]);
      expect([again!['continue-on-error'], again!.if]).toEqual([undefined, "steps.list.outcome == 'failure'"]);
      for (const step of [first!, again!]) expect(step.with, name).toEqual({ name: `web-e2e-part${own}`, path: '${{ runner.temp }}/e2e/', 'if-no-files-found': 'error', overwrite: true, 'retention-days': 7 });
    }
  });

  it('ends in one job of the old name that always reports, and fails first unless every part succeeded', () => {
    const last = parsed('e2e');
    expect(last.name).toBe('E2E (Chromium, WebKit iPhone, axe), then the public-only canary');
    expect(last.needs).toEqual(['e2e-part', 'e2e-real']);
    // Without always() a failed or cancelled part would leave this job skipped, and a skipped check counts as passed.
    expect(last.if).toBe('always()');
    const first = last.steps[0]!;
    expect(first.env).toEqual({ PARTS: '${{ needs.e2e-part.result }}', REAL: '${{ needs.e2e-real.result }}' });
    const run = (PARTS: string, REAL: string): number | null => spawnSync('bash', ['-e', '-c', first.run!], { env: { PATH: process.env['PATH'], PARTS, REAL } }).status;
    expect(run('success', 'success')).toBe(0);
    for (const bad of ['failure', 'cancelled', 'skipped', '']) {
      expect(run('success', bad), `real ${bad}`).toBe(1);
      expect(run(bad, 'success'), `parts ${bad}`).toBe(1);
    }
    for (const step of last.steps) {
      expect(step.if).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
    expect(last.steps.at(-1)!.run).toBe('node scripts/e2e-parts.mjs "$RUNNER_TEMP/e2e"');
  });

  it('builds the image from apps/web and starts it with a read-only root, the canary image too', () => {
    const docker = job('docker');
    expect(docker).toMatch(/docker\/build-push-action@/);
    expect(docker).toMatch(/context: apps\/web$/m);
    expect(docker).toMatch(/push: false/);
    expect(docker).toMatch(/docker run .*--read-only .*--tmpfs \/tmp/);
    expect(docker).toMatch(/\/healthz/);
    expect(docker).toMatch(/--build-arg PUBLIC_ONLY=true/);
    expect(docker).toMatch(/\/auth\/callback/);
  });

  // LG-N3: the build reads the API's site redaction module and vendored fc-shared from the named context `api`.
  it('gives every image build the api context', () => {
    for (const name of ['docker', 'publish']) {
      const body = job(name);
      const actions = body.match(/docker\/build-push-action@/g) ?? [];
      expect((body.match(/^ {10}build-contexts: api=apps\/api$/gm) ?? []).length, name).toBe(actions.length);
      for (const line of body.match(/docker build .*/g) ?? []) expect(line).toMatch(/ --build-context api=\.\.\/api /);
    }
  });

  it('publishes to ghcr.io/rpgoldberg/nwfl-mensa-site/web on a push to develop, main or a release/web-* branch only, once every check passed', () => {
    const publish = job('publish');
    expect(publish).toMatch(/^ {4}if: github\.event_name == 'push' && \(github\.ref == 'refs\/heads\/develop' \|\| github\.ref == 'refs\/heads\/main' \|\| startsWith\(github\.ref, 'refs\/heads\/release\/web-'\)\)$/m);
    expect(publish).toMatch(/^ {4}name: Publish the image \(develop, main and release branches\)$/m);
    // A release/web-* push must run the workflow at all (never release/**: other apps' release branches stay out).
    expect(ci).toMatch(/^ {2}push:\n {4}branches: \[develop, main, 'release\/web-\*'\]$/m);
    expect(ci).toMatch(/^ {2}pull_request:\n {4}branches: \[develop, main\]$/m);
    expect(publish).toMatch(/^ {4}needs: \[lint, typecheck, unit, e2e, docker\]$/m);
    expect(publish).toMatch(/uses: docker\/login-action@/);
    expect(publish).toMatch(/registry: ghcr\.io$/m);
    expect(publish).toMatch(/password: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
    expect(publish).toMatch(/context: apps\/web$/m);
    expect(publish).toMatch(/push: true$/m);
    expect(publish).toMatch(/tags: ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/web:\$\{\{ steps\.sha\.outputs\.short \}\}$/m);
    expect(publish).toMatch(/steps\.image\.outputs\.digest/);
    expect(publish).toMatch(/echo .*ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/web@\$\{\{ steps\.image\.outputs\.digest \}\}/);
  });

  // fc-infra's pins cite the read-back line. apps/api/test/tooling/image-labels-workflow.test.ts checks
  // this in full, but only api.yml runs it; this catches a change that runs only this workflow.
  it('builds the image with the commit sha as REVISION, then reads its labels back, in the pull-request build and the publish', () => {
    const reads = {
      docker: 'run: node ../api/scripts/image-labels.ts local nwfl-mensa-web:ci "$GITHUB_SHA"',
      publish: 'run: node ../api/scripts/image-labels.ts registry "ghcr.io/rpgoldberg/nwfl-mensa-site/web@$DIGEST" "$GITHUB_SHA"',
    };
    for (const [name, read] of Object.entries(reads)) {
      const body = job(name);
      const build = body.search(/^ {10}build-args: REVISION=\$\{\{ github\.sha \}\}$/m);
      expect(build, name).toBeGreaterThan(-1);
      expect(body.indexOf(read), name).toBeGreaterThan(build);
    }
    expect(job('publish')).toMatch(/^ {10}DIGEST: \$\{\{ steps\.image\.outputs\.digest \}\}$/m);
  });

  it('installs with npm ci and never runs dependency install scripts', () => {
    for (const line of ci.match(/run: npm (ci|install).*$/gm) ?? []) expect(line).toMatch(/^run: npm ci --ignore-scripts/);
  });
});
