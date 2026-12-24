// scripts/install-browsers.sh: a package mirror that crawls must cost a few minutes, not the part. Stand-ins
// for sudo and Playwright's own command, and a real `timeout`: the first install hangs with a child of its
// own, as apt does, and has to be gone before the next one starts.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'install-browsers.sh');
const scratch = mkdtempSync(path.join(tmpdir(), 'install-browsers-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const MIRRORS = 'http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttp://archive.ubuntu.com/ubuntu/\tpriority:2\n';

/** Runs the script; `deps` is what each install of the system packages does, in turn. */
function run(deps: ('hangs' | 'fails' | 'works')[], { args = ['chromium', 'webkit'], download = 0 } = {}) {
  const dir = mkdtempSync(path.join(scratch, 'run-'));
  const at = (file: string) => path.join(dir, file);
  const put = (file: string, text: string) => {
    writeFileSync(at(file), `#!/bin/sh\n${text}`);
    chmodSync(at(file), 0o755);
  };
  writeFileSync(at('mirrors'), MIRRORS);
  writeFileSync(at('turns'), deps.join('\n'));
  put('sudo', '"$@"\n');
  put('dpkg', `echo "dpkg $*" >> "${at('calls')}"\n`);
  put('npx', `echo "$*" >> "${at('calls')}"
[ "$2" = install-deps ] || exit ${download}
turn=$(head -1 "${at('turns')}"); sed -i 1d "${at('turns')}"
[ ! -e "${at('child')}" ] || ! kill -0 "$(cat "${at('child')}")" 2>/dev/null || echo "the last one still runs" >> "${at('calls')}"
case "$turn" in
  hangs) sleep 60 & echo $! > "${at('child')}"; wait ;;
  fails) exit 100 ;;
esac
`);
  const { status, stdout, stderr } = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000, env: { PATH: `${dir}:${process.env['PATH']}`, TRIES: '1 1 1', MIRRORS: at('mirrors') } });
  return { status, out: stdout + stderr, calls: existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8').trim().split('\n') : [], mirrors: readFileSync(at('mirrors'), 'utf8') };
}
const DEPS = 'playwright install-deps chromium webkit';
const DOWNLOAD = 'playwright install chromium webkit';

describe('scripts/install-browsers.sh', () => {
  it('installs the system packages, then the browsers, once each when nothing is wrong, and leaves the mirrors alone', () => {
    expect(run(['works'])).toMatchObject({ status: 0, calls: [DEPS, DOWNLOAD], mirrors: MIRRORS });
  });

  it('ends an install that hangs, with all it started, and tries again from the other mirror', () => {
    const { status, out, calls, mirrors } = run(['hangs', 'works']);
    expect(status).toBe(0);
    expect(calls).toEqual([DEPS, 'dpkg --configure -a', DEPS, DOWNLOAD]);
    expect(mirrors).toBe(MIRRORS.replace('priority:1', 'priority:9'));
    expect(out).toContain('::warning::install-browsers: the system packages were not in after 1 s (try 1)');
  }, 30_000);

  it('tries again after a failure too, and gives up red after the third, without fetching a browser', () => {
    expect(run(['fails', 'works']).status).toBe(0);
    const { status, out, calls } = run(['hangs', 'fails', 'hangs']);
    expect(status).toBe(1);
    expect(calls.filter((call) => call === DEPS)).toHaveLength(3);
    expect(calls).not.toContain(DOWNLOAD);
    expect(calls).not.toContain('the last one still runs');
    expect(out).toContain('::error::install-browsers: the system packages could not be installed');
  }, 30_000);

  it('is red when the browsers cannot be fetched, and when none is named', () => {
    expect(run(['works'], { download: 1 }).status).toBe(1);
    expect(run([], { args: [] })).toMatchObject({ status: 2, calls: [] });
  });
});
