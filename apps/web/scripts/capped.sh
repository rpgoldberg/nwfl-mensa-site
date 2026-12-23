#!/bin/sh
# ============================================================================
# capped.sh - runs a command on GitHub's runner so that it cannot starve the machine.
#
#   sh scripts/capped.sh npm run e2e
#
# A machine that runs out of memory or CPU loses touch with GitHub, and the job ends with no log and no
# report. So this moves itself, and with it the browsers it starts, into a control group of their own: all
# memory but 4 GB, no swap, a process limit, and half the runner's weight when both want the CPU. Too much
# memory then ends a browser or the tests, not the machine, and this says so and fails. Otherwise the exit
# code is the command's own, and the command has this environment and user.
# For GitHub's runner only: it needs control groups (v2) and sudo without a password.
# ============================================================================
set -eu
[ "$#" -gt 0 ] || { echo "usage: capped.sh <command> [argument...]" >&2; exit 2; }

KEEP_MB=4096
total=$(awk '/^MemTotal:/ { print int($2 / 1024) }' "${MEMINFO:-/proc/meminfo}")
cap=$((total - KEEP_MB))
[ "$cap" -ge "$KEEP_MB" ] || { echo "capped: ${total} MB of memory is too little to keep ${KEEP_MB} MB free" >&2; exit 2; }

group=${CGROUPS:-/sys/fs/cgroup}/capped.$$
sudo mkdir "$group"
# A limit that cannot be set ends this: tests without their cap must not pass for tests with it.
put() { echo "$2" | sudo tee "$group/$1" >/dev/null || { echo "capped: cannot set $1" >&2; exit 2; }; }
put memory.max "$((cap * 1048576))"
put memory.swap.max 0
put pids.max 4096
put cpu.weight 50
put cgroup.procs "$$"
echo "capped: ${cap} MB of ${total} MB"

code=0
"$@" || code=$?

echo "capped: at most $(($(cat "$group/memory.peak") / 1048576)) MB used, file cache included"
kills=$(sed -n 's/^oom_kill //p' "$group/memory.events")
if [ "$kills" != 0 ]; then
  echo "::error::capped: out of memory; processes ended: $kills"
  [ "$code" != 0 ] || code=1
fi
exit "$code"
