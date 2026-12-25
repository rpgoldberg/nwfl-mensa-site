// scripts/pull-image.sh: images fetched by digest, tried again after a wait when the registry does not answer. docker and
// sleep are stand-ins that write down how they were called.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKFLOWS = path.join(API, '../../.github/workflows');
const image = (name: string, digit = 'a') => `made-up/${name}:v1@sha256:${digit.repeat(64)}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'pull-image-'));
  // Fails as often as the file `fails` says, then succeeds.
  writeFileSync(path.join(dir, 'docker'), `#!/bin/sh\necho "docker $*" >> "${dir}/calls"\nleft=$(cat "${dir}/fails")\n[ "$left" -eq 0 ] && exit 0\necho $((left - 1)) > "${dir}/fails"\necho "502 Bad Gateway" >&2\nexit 1\n`, { mode: 0o755 });
  writeFileSync(path.join(dir, 'sleep'), `#!/bin/sh\necho "sleep $*" >> "${dir}/calls"\n`, { mode: 0o755 });
  writeFileSync(path.join(dir, 'calls'), '');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pull(fails: number, ...images: string[]) {
  writeFileSync(path.join(dir, 'fails'), String(fails));
  const run = spawnSync('sh', ['scripts/pull-image.sh', ...images], { cwd: API, encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}` } });
  return { status: run.status, err: run.stderr, calls: readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').filter(Boolean) };
}

describe('pull-image.sh', () => {
  it('fetches each image once, by its digest, when the registry answers', () => {
    expect(pull(0, image('one'), image('two', 'b'))).toMatchObject({ status: 0, calls: [`docker pull --quiet ${image('one')}`, `docker pull --quiet ${image('two', 'b')}`] });
  });

  it('tries the same digest again after a longer wait each time', () => {
    const ask = `docker pull --quiet ${image('one')}`;
    expect(pull(3, image('one'))).toMatchObject({ status: 0, calls: [ask, 'sleep 10', ask, 'sleep 30', ask, 'sleep 60', ask] });
  });

  it('gives up after the fourth try, names the image and fetches no other', () => {
    const run = pull(99, image('one'), image('two'));
    expect(run.status).toBe(1);
    expect(run.calls.filter((call) => call.startsWith('docker'))).toEqual(Array(4).fill(`docker pull --quiet ${image('one')}`));
    expect(run.err).toContain(`pull-image: ${image('one')} could not be fetched`);
  });

  it.each([
    ['a tag alone', ['made-up/one:v1']],
    ['a short digest', [`made-up/one:v1@sha256:${'a'.repeat(63)}`]],
    ['a long digest', [`made-up/one:v1@sha256:${'a'.repeat(65)}`]],
    ['a digest that is not hex', [`made-up/one:v1@sha256:${'g'.repeat(64)}`]],
    ['an empty name', ['']],
    ['a digest without a name', [`@sha256:${'a'.repeat(64)}`]],
    ['a flag', [`--quiet@sha256:${'a'.repeat(64)}`]],
    ['two lines, one of them good', [`made-up/one:v1\n${image('two')}`]],
    ['nothing', []],
    ['a good one and a tag alone', [image('one'), 'made-up/two:v1']],
  ])('refuses %s before it asks for anything', (_what, images) => {
    expect(pull(0, ...images)).toMatchObject({ status: 2, calls: [] });
  });
});

describe('who fetches images', () => {
  it('no workflow asks docker for one itself', () => {
    for (const file of readdirSync(WORKFLOWS)) expect(readFileSync(path.join(WORKFLOWS, file), 'utf8'), file).not.toMatch(/docker pull/);
  });

  it('check-render-binary.sh has all its images before it starts anything', () => {
    const script = readFileSync(path.join(API, 'scripts/check-render-binary.sh'), 'utf8').replace(/^#.*$/gm, '');
    const fetched = script.indexOf('sh scripts/pull-image.sh "$NODE_IMAGE" "$SYFT" "$GRYPE"');
    expect(fetched).toBeGreaterThan(-1);
    expect(fetched).toBeLessThan(script.search(/docker (create|run)/));
    // Every image it runs is one of these.
    const used = new Set([...script.matchAll(/"\$([A-Z_]+)"/g)].map((match) => match[1]));
    expect([...used].sort()).toEqual(['GRYPE', 'IMAGE_UNDER_TEST', 'MAX_ADDED', 'NODE_IMAGE', 'SYFT']);
  });
});
