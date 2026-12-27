// scripts/api-changed.ts: does a pull request change anything the API's jobs test? Real git repositories,
// each with a base and a merge of the pull request into it, as GitHub checks one out. A wrong "false" here
// would let a red API through, so whatever it cannot tell must be an error or "true", never "false".
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { API_FILES, apiChanged, concernsApi, main } from '../../scripts/api-changed.js';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scratch = mkdtempSync(path.join(tmpdir(), 'api-changed-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let repo: string;
let n = 0;
/** git in the test's own repository, with no configuration of this machine. */
const git = (...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Pat Example', '-c', 'user.email=pat@example.org', ...args], { cwd: repo, encoding: 'utf8', env: { PATH: process.env['PATH'], GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();
const put = (file: string, text = `${file}\n`): void => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), text);
};
const commit = (message: string): string => {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
};
/** Checks out the merge of `branch` into develop, as a pull request run has it; gives develop's commit. */
const mergeRef = (branch: string): string => {
  git('checkout', '-q', '--detach', 'develop');
  git('merge', '-q', '--no-ff', '-m', 'merge', branch);
  return git('rev-parse', 'develop');
};

beforeEach(() => {
  repo = path.join(scratch, String(n++));
  mkdirSync(repo);
  git('init', '-q', '-b', 'develop');
  put('README.md');
  put('apps/api/src/a.ts', 'one\ntwo\nthree\nfour\nfive\n');
  put('apps/web/src/b.ts');
  put('apps/linkcheck/src/urls.ts');
  commit('base');
  git('checkout', '-q', '-b', 'pr');
});

describe('concernsApi', () => {
  it('is true for the API, its workflow and the linkcheck files the API copies, and for nothing that only looks like them', () => {
    for (const file of ['apps/api/x', 'apps/api/test/deep/y.ts', '.github/workflows/api.yml', 'apps/linkcheck/src/urls.ts', 'apps/linkcheck/package-lock.json']) expect(concernsApi(file), file).toBe(true);
    for (const file of ['apps/api', 'apps/api2/x', 'x/apps/api/y', '.github/workflows/api.yml.bak', '.github/workflows/api-gate.yml', 'apps/linkcheck/src/cli.ts', 'apps/web/src/b.ts', 'README.md', '']) expect(concernsApi(file), file).toBe(false);
  });

  it('names files that exist, so a renamed one is noticed here', () => {
    for (const file of API_FILES) expect(existsSync(path.resolve(API, '../..', file)), file).toBe(true);
  });
});

describe('what the API\u2019s tests read beside it', () => {
  /** The files outside the API that a source or test of it names by a path relative to itself. */
  const outside = (): string[] => {
    const root = path.resolve(API, '../..');
    const found = new Set<string>();
    for (const dir of ['src', 'test', 'scripts']) {
      for (const name of readdirSync(path.join(API, dir), { recursive: true, encoding: 'utf8' })) {
        if (!/\.[cm]?[jt]s$/.test(name)) continue;
        const file = path.join(API, dir, name);
        for (const [, named = ''] of readFileSync(file, 'utf8').matchAll(/['"`]((?:\.\.\/)+[^'"`\s]+)['"`]/g)) {
          const target = path.resolve(path.dirname(file), named);
          for (const at of [target, target.replace(/\.js$/, '.ts')]) {
            if (!at.startsWith(API + path.sep) && at.startsWith(root + path.sep) && statSync(at, { throwIfNoEntry: false })?.isFile()) found.add(path.relative(root, at));
          }
        }
      }
    }
    return [...found].sort();
  };

  it('is on the list, each file, so a change of it runs the API\u2019s jobs', () => {
    const files = outside();
    expect(files).toContain('apps/web/src/pages/privacy.astro');
    expect(files.filter((file) => !concernsApi(file))).toEqual([]);
  }, 60_000);
});

describe('apiChanged, on a pull request', () => {
  const ask = (base: string): boolean => apiChanged('pull_request', base, repo);

  it('is false for a change outside the API, and true for one inside, or beside it on the list', () => {
    put('README.md', 'new\n');
    put('apps/web/src/b.ts', 'new\n');
    commit('outside');
    expect(ask(mergeRef('pr'))).toBe(false);
    git('checkout', '-q', 'pr');
    put('apps/linkcheck/src/urls.ts', 'new\n');
    commit('copied file');
    expect(ask(mergeRef('pr'))).toBe(true);
  });

  it('is true for a file deleted from the API, and for one moved out of it or into it', () => {
    rmSync(path.join(repo, 'apps/api/src/a.ts'));
    commit('deleted');
    expect(ask(mergeRef('pr'))).toBe(true);
    for (const [from, to] of [['apps/api/src/a.ts', 'apps/web/src/a.ts'], ['apps/web/src/b.ts', 'apps/api/src/b.ts']] as const) {
      git('checkout', '-q', '-B', 'move', 'develop');
      renameSync(path.join(repo, from), path.join(repo, to));
      commit('moved');
      expect(ask(mergeRef('move')), `${from} to ${to}`).toBe(true);
    }
  });

  it('finds the one API file among more than 300, and a name git would quote', () => {
    for (let i = 0; i < 400; i++) put(`docs/${String(i).padStart(3, '0')}.md`);
    commit('many');
    expect(ask(mergeRef('pr'))).toBe(false);
    git('checkout', '-q', 'pr');
    put('apps/api/test/\u00fcber "x"\n.txt');
    commit('one more');
    expect(ask(mergeRef('pr'))).toBe(true);
  });

  it('looks at the whole pull request, not its last push: an API change stays seen after develop is merged in, or the branch is rewritten', () => {
    put('apps/api/src/a.ts', 'ONE\ntwo\nthree\nfour\nfive\n');
    commit('api');
    git('checkout', '-q', 'develop');
    put('apps/web/src/c.ts');
    commit('develop goes on');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '-m', 'merge develop', 'develop');
    put('README.md', 'last push\n');
    commit('outside, last');
    expect(ask(mergeRef('pr'))).toBe(true);
    // Rewritten: the API change folded into one commit with another, on the new base.
    git('checkout', '-q', '-B', 'pr', 'pr');
    git('reset', '-q', '--soft', 'develop');
    commit('rewritten');
    expect(ask(mergeRef('pr'))).toBe(true);
    // Rewritten without it.
    git('checkout', '-q', '-B', 'pr', 'develop');
    put('README.md', 'only this\n');
    commit('outside only');
    expect(ask(mergeRef('pr'))).toBe(false);
  });

  it('merging develop into the branch does not count develop\u2019s own API changes; a base older than the merge runs too much, never too little', () => {
    const old = git('rev-parse', 'develop');
    put('README.md', 'new\n');
    commit('outside');
    git('checkout', '-q', 'develop');
    put('apps/api/src/a.ts', 'changed on develop\n');
    commit('develop changes the API');
    git('checkout', '-q', 'pr');
    git('merge', '-q', '-m', 'merge develop', 'develop');
    const base = mergeRef('pr');
    expect(ask(base)).toBe(false);
    expect(ask(old)).toBe(true);
  });

  it('is true for a pull request that changes nothing: that is no reason to skip', () => {
    commit('empty');
    expect(ask(mergeRef('pr'))).toBe(true);
  });

  it('is an error, not an answer, for a base git does not have, or that is no commit id', () => {
    put('README.md', 'new\n');
    commit('outside');
    mergeRef('pr');
    expect(() => ask('0123456789'.repeat(4))).toThrow();
    for (const bad of ['', 'develop', 'HEAD', '--output=x', '0'.repeat(39)]) expect(() => ask(bad), bad).toThrow(/no commit id/);
  });
});

describe('the command', () => {
  it('is true on a push, whatever the base; any other event counts as one', () => {
    for (const event of ['push', 'workflow_dispatch', '']) expect(apiChanged(event, '', repo), event).toBe(true);
  });

  it('prints one line for GITHUB_OUTPUT, and says why on the other stream', () => {
    put('README.md', 'new\n');
    commit('outside');
    const base = mergeRef('pr');
    const run = (...argv: string[]): { code: number; out: string[]; err: string[] } => {
      const out: string[] = [];
      const err: string[] = [];
      return { code: main(argv, { cwd: repo, out: (line) => out.push(line), err: (line) => err.push(line) }), out, err };
    };
    expect(run('pull_request', base)).toEqual({ code: 0, out: ['api=false'], err: ['nothing of the API changed'] });
    expect(run('push', '')).toEqual({ code: 0, out: ['api=true'], err: ['the API\u2019s jobs run'] });
    const lost = run('pull_request', 'a'.repeat(40));
    expect([lost.code, lost.out]).toEqual([1, []]);
    expect(lost.err[0]).toMatch(/^::error::cannot tell what changed, so the API's jobs run: /);
    expect(run('pull_request')).toEqual({ code: 2, out: [], err: ['usage: node scripts/api-changed.ts <event> <base-sha>'] });
  });

  it('runs as a plain node script from apps/api, before anything is installed', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['scripts/api-changed.ts', 'push', ''], { cwd: API });
    expect(stdout).toBe('api=true\n');
  });
});
