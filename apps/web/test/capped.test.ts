// scripts/capped.sh: the browser tests on GitHub's runner, held so that they cannot starve the machine. Here
// a stand-in for sudo writes down what it was given; the cap itself needs systemd, and is seen in CI's log.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'capped.sh');
const dir = mkdtempSync(path.join(tmpdir(), 'capped-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(path.join(dir, 'sudo'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/given"\nexit 7\n`);
chmodSync(path.join(dir, 'sudo'), 0o755);

function run(args: string[], totalMb = 16_000) {
  writeFileSync(path.join(dir, 'meminfo'), `MemTotal:       ${totalMb * 1024} kB\nMemFree:        1 kB\n`);
  rmSync(path.join(dir, 'given'), { force: true });
  const { status, stdout, stderr } = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env['PATH']}`, HOME: '/home/pat', MEMINFO: path.join(dir, 'meminfo') } });
  return { status, out: stdout + stderr };
}

describe('scripts/capped.sh', () => {
  it('leaves the machine 4 GB, no swap, a process limit and the larger share of the CPU, and gives back the exit code', () => {
    const { status, out } = run(['npm', 'run', 'e2e', '--', 'a b']);
    expect(status).toBe(7);
    expect(out).toContain('capped: 11904 MB of 16000 MB');
    const given = readFileSync(path.join(dir, 'given'), 'utf8').split('\n');
    for (const property of ['MemoryMax=11904M', 'MemorySwapMax=0', 'TasksMax=4096', 'CPUWeight=50', '--scope', `--uid=${process.getuid!()}`, `--gid=${process.getgid!()}`, 'HOME=/home/pat']) expect(given).toContain(property);
    // The command comes last, each argument whole.
    expect(given.slice(-7)).toEqual(['capped', 'npm', 'run', 'e2e', '--', 'a b', '']);
  });

  it('refuses to run with no command, or on a machine too small to spare the memory', () => {
    expect(run([])).toMatchObject({ status: 2, out: expect.stringContaining('usage: ') as string });
    expect(run(['true'], 8000)).toMatchObject({ status: 2, out: expect.stringContaining('too little') as string });
  });
});
