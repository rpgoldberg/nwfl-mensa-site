// The API's CI: .github/workflows/api.yml at the repository root, the only
// place GitHub reads workflows from. It runs when apps/api, the workflow
// itself, or a linkcheck file the API copies changes, inside apps/api. The secret scan, MT-06 and the made-up
// people guard run once for the whole repository (secrets.yml).
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: REPO, encoding: 'utf8' }).trim();
const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'api.yml'), 'utf8');

/** The body of one job: from its key to the next job key. */
function job(name: string): string {
  const start = ci.search(new RegExp(`^  ${name}:$`, 'm'));
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = ci.slice(start + 1);
  const next = rest.search(/^ {2}[\w-]+:$/m);
  return next === -1 ? rest : rest.slice(0, next);
}

interface Step {
  if?: unknown;
  run?: string;
  env?: Record<string, string>;
  'continue-on-error'?: unknown;
}

/** One job as GitHub reads it. */
function parsed(name: string): { name?: string; if?: unknown; needs?: unknown; strategy?: { 'fail-fast'?: unknown; matrix: { shard: number[] } }; steps: Step[] } {
  return (parse(ci) as { jobs: Record<string, ReturnType<typeof parsed>> }).jobs[name]!;
}

describe('api workflow', () => {
  it('runs only for changes to the API, to itself, or to the linkcheck files the API copies or drives (EDITOR A3a, L-ITEM)', () => {
    const on = (parse(ci) as { on: Record<string, { paths?: unknown }> }).on;
    for (const event of ['push', 'pull_request']) {
      expect(on[event]?.paths, event).toEqual([
        'apps/api/**',
        '.github/workflows/api.yml',
        'apps/linkcheck/src/urls.ts',
        'apps/linkcheck/src/extract.ts',
        'apps/linkcheck/src/items.ts',
        'apps/linkcheck/test/urls.test.ts',
        'apps/linkcheck/test/url-rules.test.ts',
        'apps/linkcheck/test/fixtures/url-rules.json',
        'apps/linkcheck/package.json',
        'apps/linkcheck/package-lock.json',
      ]);
    }
  });

  it('runs every step inside apps/api, with Node from its .nvmrc and npm cached by its lockfile', () => {
    expect(ci).toMatch(/^defaults:\n {2}run:\n {4}working-directory: apps\/api$/m);
    const setups = ci.match(/uses: actions\/setup-node@\S+.*\n(?: {8}.*\n)+/g) ?? [];
    // lint, shard, test, proto, image and publish (NEWS-RENDER R0: the last two run the render tests on the Typst their own build made).
    expect(setups.length).toBe(6);
    for (const setup of setups) {
      expect(setup).toMatch(/node-version-file: apps\/api\/\.nvmrc$/m);
      expect(setup).toMatch(/cache-dependency-path: apps\/api\/package-lock\.json$/m);
    }
  });

  it('checks the Typst the image job built: the corpus, the items, its size and its crates (NEWS-RENDER items 1 and 25)', () => {
    const image = ci.slice(ci.indexOf('\n  image:\n'), ci.indexOf('\n  migrate-image:\n'));
    expect(image).toContain('sh scripts/check-render-binary.sh nwfl-mensa-api:ci');
    expect(image.indexOf('npm ci --ignore-scripts')).toBeGreaterThan(image.indexOf('docker build'));
    expect(image.indexOf('npm ci --ignore-scripts')).toBeLessThan(image.indexOf('check-render-binary.sh'));
  });

  it('publishes one image: built once, checked, then that image pushed, with the image job\u2019s time (NEWS-RENDER S6, A9 F4)', () => {
    const publish = ci.slice(ci.indexOf('\n  publish:\n'));
    expect(publish).toMatch(/^ {4}timeout-minutes: 45$/m);
    const build = publish.slice(publish.indexOf('id: image'), publish.indexOf('id: image') + 600);
    expect(build).toMatch(/^ {10}load: true$/m);
    expect(build).toMatch(/^ {10}push: false$/m);
    const at = (text: string): number => {
      const i = publish.indexOf(text);
      expect(i, text).toBeGreaterThan(0);
      return i;
    };
    const checked = at('sh scripts/check-render-binary.sh "$IMAGE"');
    expect(at('sh scripts/smoke-render-image.sh "$IMAGE"')).toBeLessThan(checked);
    expect(at('npm ci --ignore-scripts')).toBeLessThan(checked);
    expect(at('docker push --quiet "$IMAGE"')).toBeGreaterThan(checked);
    expect(publish.match(/build-push-action@/g)?.length).toBe(2);
    expect(publish).toContain('IMAGE: ghcr.io/rpgoldberg/nwfl-mensa-site/api:${{ steps.sha.outputs.short }}');
  });

  it('reads the pushed digest back from the registry, prints its mediaType and fails on an index of more than one platform (fc repin)', () => {
    const publish = ci.slice(ci.indexOf('\n  publish:\n'));
    const start = publish.indexOf('      - name: The pushed digest is one platform\'s image\n');
    expect(start).toBeGreaterThan(publish.indexOf('docker push --quiet "$IMAGE"'));
    const step = publish.slice(start, publish.indexOf('\n\n', start) + 1);
    expect(step).toBe(
      [
        '      - name: The pushed digest is one platform\'s image',
        '        env:',
        '          DIGEST: ${{ steps.push.outputs.digest }}',
        '        run: |',
        '          raw=$(docker buildx imagetools inspect --raw "ghcr.io/rpgoldberg/nwfl-mensa-site/api@$DIGEST")',
        '          kind=$(printf \'%s\' "$raw" | node scripts/manifest-kind.ts)',
        '          echo "$kind" | tee -a "$GITHUB_STEP_SUMMARY"',
        '',
      ].join('\n'),
    );
    // Before the revision read-back, which stays as it was.
    expect(start).toBeLessThan(publish.indexOf('node scripts/image-labels.ts registry "ghcr.io/rpgoldberg/nwfl-mensa-site/api@$DIGEST" "$GITHUB_SHA"'));
  });

  it('keeps its jobs, with the repository-wide checks moved out', () => {
    expect([...ci.matchAll(/^ {2}([\w-]+):$/gm)].map((m) => m[1]).filter((name) => !['push', 'pull_request', 'run'].includes(name!))).toEqual(['lint', 'shard', 'test', 'proto', 'image', 'migrate-image', 'publish']);
    expect(ci).not.toMatch(/gitleaks|no-fc-credentials/);
  });

  it('reads the repository, and only the publishing job may write packages', () => {
    expect(ci).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(ci.split('\n').filter((line) => /\bwrite\b/.test(line) && !/^\s*#/.test(line))).toEqual(['      packages: write']);
  });

  it('lints, typechecks and builds in one job, and tests with coverage in shards, each on its own throwaway Postgres', () => {
    for (const step of ['npm ci --ignore-scripts', 'npm run lint', 'npm run typecheck', 'npm run build']) expect(job('lint')).toContain(`run: ${step}\n`);
    const shard = job('shard');
    for (const step of ['npm ci --ignore-scripts', 'sh scripts/test-db.sh start >> "$GITHUB_ENV"']) expect(shard).toContain(`run: ${step}\n`);
    expect(shard).toContain('npm run test:coverage --');
    expect(shard).toContain('--shard="$SHARD/$SHARDS"');
    expect(shard).toContain('--reporter=blob');
  });

  it('numbers the shards 1 to n with no gap, takes n from the matrix itself, and lets each one finish', () => {
    const { strategy, steps } = parsed('shard');
    const shards = strategy!.matrix.shard;
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    expect(strategy!['fail-fast']).toBe(false);
    expect(steps.find((step) => step.env?.['SHARD'] !== undefined)?.env).toEqual({ SHARD: '${{ matrix.shard }}', SHARDS: '${{ strategy.job-total }}' });
  });

  it('ends in one job of the old name that always reports, and fails first unless lint and every shard succeeded', () => {
    const test = parsed('test');
    expect(test.name).toBe('Lint, typecheck, test');
    expect(test.needs).toEqual(['lint', 'shard']);
    // Without always() a failed or cancelled shard would leave this job skipped, and a skipped check counts as passed.
    expect(test.if).toBe('always()');
    const first = test.steps[0]!;
    expect(first.env).toEqual({ LINT: '${{ needs.lint.result }}', SHARDS: '${{ needs.shard.result }}' });
    const run = (LINT: string, SHARDS: string): number | null => spawnSync('bash', ['-e', '-c', first.run!], { env: { PATH: process.env['PATH'], LINT, SHARDS } }).status;
    expect(run('success', 'success')).toBe(0);
    for (const bad of ['failure', 'cancelled', 'skipped', '']) {
      expect(run('success', bad), `shards ${bad}`).toBe(1);
      expect(run(bad, 'success'), `lint ${bad}`).toBe(1);
    }
    for (const step of test.steps) {
      expect(step.if).toBeUndefined();
      expect(step['continue-on-error']).toBeUndefined();
    }
  });

  it('holds the merged coverage to vitest.config.ts, relaxed only inside a shard, and checks that no test file was lost', () => {
    const off = /--coverage\.thresholds/;
    expect(job('shard')).toMatch(off);
    const test = job('test');
    expect(test).not.toMatch(off);
    const merge = test.indexOf('npm run test:coverage -- --merge-reports=');
    const list = test.indexOf('vitest list --filesOnly --json=');
    const check = test.indexOf('node scripts/shard-results.ts ');
    expect(merge).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(merge);
    expect(check).toBeGreaterThan(list);
    // The shards hand their reports over by artifact: none is a failure, and a re-run shard replaces its own.
    expect(job('shard')).toMatch(/if-no-files-found: error$/m);
    expect(job('shard')).toMatch(/overwrite: true$/m);
  });

  it('pulls the Dockerfile\'s pinned base image before it tests, for the contained sidecar tests, and no longer lifts the runner\'s namespace limits (UNTRUSTED-PDF-GATE M1, fix round 2)', () => {
    const test = job('shard');
    const pull = test.indexOf(`run: docker pull --quiet "$(sed -n 's/^ARG NODE_IMAGE=//p' Dockerfile)"`);
    expect(pull).toBeGreaterThan(-1);
    expect(pull).toBeLessThan(test.indexOf('npm run test:coverage --'));
    expect(test).not.toContain('apparmor_restrict_unprivileged_userns');
    expect(test).not.toContain('unshare');
  });

  it('runs both PDF sidecars, the engine and the gate, from the image (UNTRUSTED-PDF-GATE)', () => {
    const image = job('image');
    expect(image).toContain('run: sh scripts/smoke-sidecar-image.sh nwfl-mensa-api:ci');
    const smoke = readFileSync(path.join(REPO, 'scripts', 'smoke-sidecar-image.sh'), 'utf8');
    for (const needed of ['dist/pdf/engine-sidecar.js', 'dist/pdf/gate-sidecar.js', '--user 10002:10002', '--user 10004:10004', 'PDF_GATE_SOCKET', '--entrypoint node', 'DB_PASSWORD', '--read-only']) {
      expect(smoke, needed).toContain(needed);
    }
    // Fix round 2: each sidecar is served as PID 1 with --disable-sigusr1, and refused behind dumb-init or without the flag.
    for (const needed of ['$AS_PID1 "$IMAGE_UNDER_TEST" --disable-sigusr1 dist/pdf/engine-sidecar.js)', '$AS_PID1 "$IMAGE_UNDER_TEST" --disable-sigusr1 dist/pdf/gate-sidecar.js)', 'must be PID 1 of its container', 'will not start without --disable-sigusr1', 'listening (PID 1: clearing']) {
      expect(smoke, needed).toContain(needed);
    }
    expect(smoke).not.toContain("'is PID 1'");
    // Fix round 3: no HEALTHCHECK runs in a sidecar (an exec'd process makes it exit 1, N3), and node is non-dumpable (S6).
    expect(smoke).toContain("AS_PID1='--no-healthcheck --entrypoint node'");
    expect(smoke).toContain('[ "$dump" = "status=open environ=EACCES mem=EACCES" ]');
    // ARCHIVE-SEARCH S2: the gate sidecar also answers the worker a copy's text, and none for a marked copy.
    for (const needed of ['workerText(env, {})', "grep -q \"read the copy's text\"", "grep -q 'gave no text for a marked copy'"]) expect(smoke, needed).toContain(needed);
  });

  it('checks the protos against the base commit, with the whole history at hand', () => {
    const proto = job('proto');
    expect(proto).toMatch(/fetch-depth: 0/);
    expect(proto).toContain('run: sh scripts/buf-breaking.sh "$BASE"');
    expect(proto).toMatch(/git diff --exit-code -- src\/gen$/m);
  });

  it('builds the image from apps/api and runs it read-only', () => {
    const image = job('image');
    expect(image).toMatch(/docker build .* -t nwfl-mensa-api:ci \.$/m);
    expect(image).toMatch(/docker run -d --read-only/);
  });

  it('builds the migration image from apps/api and smoke-runs it against a throwaway Postgres', () => {
    const migrate = job('migrate-image');
    expect(migrate).toMatch(/docker build -f Dockerfile\.migrate .*-t nwfl-mensa-api-migrate:ci \.$/m);
    expect(migrate).toContain('run: sh scripts/smoke-migrate-image.sh nwfl-mensa-api-migrate:ci');
  });

  it('publishes to ghcr.io/rpgoldberg/nwfl-mensa-site/api on a push to develop or main only, once every check passed', () => {
    const publish = job('publish');
    expect(publish).toMatch(/^ {4}if: github\.event_name == 'push' && \(github\.ref == 'refs\/heads\/develop' \|\| github\.ref == 'refs\/heads\/main'\)$/m);
    expect(publish).toMatch(/^ {4}name: Publish the image \(develop and main\)$/m);
    expect(ci).toMatch(/^ {2}push:\n {4}branches: \[develop, main\]$/m);
    expect(ci).toMatch(/^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened\]\n {4}branches: \[develop, main\]$/m);
    expect(publish).toMatch(/^ {4}needs: \[test, proto, image, migrate-image\]$/m);
    expect(publish).toMatch(/^ {4}permissions:\n {6}contents: read\n {6}packages: write$/m);
    expect(publish).toMatch(/uses: docker\/login-action@[0-9a-f]{40}/);
    expect(publish).toMatch(/password: \$\{\{ secrets\.GITHUB_TOKEN \}\}$/m);
    expect(publish).toMatch(/context: apps\/api$/m);
    expect(publish).toMatch(/tags: ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/api:\$\{\{ steps\.sha\.outputs\.short \}\}$/m);
    expect(publish).toMatch(/echo .*ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/api@\$\{\{ steps\.push\.outputs\.digest \}\}/);
  });

  it('also publishes the migration image as api-migrate and prints its digest', () => {
    const publish = job('publish');
    expect(publish).toMatch(/file: apps\/api\/Dockerfile\.migrate$/m);
    expect(publish).toMatch(/tags: ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/api-migrate:\$\{\{ steps\.sha\.outputs\.short \}\}$/m);
    expect(publish).toMatch(/echo .*ghcr\.io\/rpgoldberg\/nwfl-mensa-site\/api-migrate@\$\{\{ steps\.migrate-image\.outputs\.digest \}\}/);
  });
});
