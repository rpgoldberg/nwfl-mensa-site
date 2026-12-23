// scripts/capped.sh: the browser tests on GitHub's runner, held so that they cannot starve the machine. Here
// sudo is a stand-in that runs its command as it is, and a folder stands in for the kernel's control
// groups: what the script writes there is what it would tell the kernel.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'scripts', 'capped.sh');
const scratch = mkdtempSync(path.join(tmpdir(), 'capped-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Runs the script on a machine of this size, whose kernel ends `kills` processes; `broken` is a limit that cannot be set. */
function run(args: string[], { totalMb = 16_000, kills = 0, broken = '' } = {}) {
  const dir = mkdtempSync(path.join(scratch, 'run-'));
  const groups = path.join(dir, 'groups');
  mkdirSync(groups);
  writeFileSync(path.join(dir, 'meminfo'), `MemTotal:       ${totalMb * 1024} kB\nMemFree:        1 kB\n`);
  // The kernel fills a new group with its files.
  writeFileSync(path.join(dir, 'sudo'), `#!/bin/sh
case "$*" in tee*/${broken || 'none'}) exit 1 ;; esac
"$@"
[ "$1" != mkdir ] || { echo ${3 * 1024 * 1024 * 1024} > "$2/memory.peak"; printf 'oom 0\\noom_kill ${kills}\\n' > "$2/memory.events"; }
`);
  chmodSync(path.join(dir, 'sudo'), 0o755);
  const { status, stdout, stderr } = spawnSync('sh', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${dir}:${process.env['PATH']}`, MEMINFO: path.join(dir, 'meminfo'), CGROUPS: groups, KEPT: 'as it was' } });
  const [group] = readdirSync(groups);
  const set = (file: string) => readFileSync(path.join(groups, group!, file), 'utf8').trim();
  return { status, out: stdout + stderr, group, set };
}

describe('scripts/capped.sh', () => {
  it('leaves the machine 4 GB, no swap, a process limit and the larger share of the CPU, and moves itself in before it starts the command', () => {
    const { status, out, group, set } = run(['sh', '-c', 'echo "$KEPT, $1, parent $PPID"; exit 7', 'sh', 'a b']);
    expect(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.weight'].map(set)).toEqual([String(11_904 * 1024 * 1024), '0', '4096', '50']);
    expect(group).toBe(`capped.${set('cgroup.procs')}`);
    // The command is the script's own child, with its environment and arguments, and its exit code is kept.
    expect(out).toContain(`as it was, a b, parent ${set('cgroup.procs')}`);
    expect(status).toBe(7);
    expect(out).toContain('capped: 11904 MB of 16000 MB');
    expect(out).toContain('capped: at most 3072 MB used');
  });

  it('is 0 for a command that passes, and red when the kernel ended a process for want of memory, even if the command passed', () => {
    expect(run(['true']).status).toBe(0);
    const { status, out } = run(['true'], { kills: 2 });
    expect(status).toBe(1);
    expect(out).toContain('::error::capped: out of memory; processes ended: 2');
  });

  it('does not run the command when a limit cannot be set, with no command, or on a machine too small to spare the memory', () => {
    for (const broken of ['memory.max', 'cgroup.procs']) {
      const { status, out } = run(['echo', 'started'], { broken });
      expect(status, broken).toBe(2);
      expect(out).toContain(`capped: cannot set ${broken}`);
      expect(out).not.toContain('started');
    }
    expect(run([])).toMatchObject({ status: 2, out: expect.stringContaining('usage: ') as string });
    expect(run(['true'], { totalMb: 8000 })).toMatchObject({ status: 2, out: expect.stringContaining('too little') as string });
  });
});
