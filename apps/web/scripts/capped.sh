#!/bin/sh
# ============================================================================
# capped.sh - runs a command on GitHub's runner so that it cannot starve the machine.
#
#   sh scripts/capped.sh npm run e2e
#
# A machine that runs out of memory or CPU loses touch with GitHub, and the job ends with no log and no
# report. So the browsers run in a scope of their own: all memory but 4 GB, no swap, a process limit, and
# half the runner's own weight when both want the CPU. Too much memory then ends a browser or the tests,
# not the machine, and this says so. The exit code is the command's own.
# For GitHub's runner only: it needs systemd and sudo without a password.
# ============================================================================
set -eu
[ "$#" -gt 0 ] || { echo "usage: capped.sh <command> [argument...]" >&2; exit 2; }

KEEP_MB=4096
total=$(awk '/^MemTotal:/ { print int($2 / 1024) }' "${MEMINFO:-/proc/meminfo}")
cap=$((total - KEEP_MB))
[ "$cap" -ge "$KEEP_MB" ] || { echo "capped: ${total} MB of memory is too little to keep ${KEEP_MB} MB free" >&2; exit 2; }
echo "capped: ${cap} MB of ${total} MB"

# The inner shell runs in the scope as this user, so the scope's own counters are at hand when it ends.
exec sudo --preserve-env env "PATH=$PATH" "HOME=$HOME" systemd-run --scope --quiet --collect \
  --uid="$(id -u)" --gid="$(id -g)" \
  -p MemoryMax="${cap}M" -p MemorySwapMax=0 -p TasksMax=4096 -p CPUWeight=50 \
  -- sh -c '
    code=0
    "$@" || code=$?
    group=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)
    echo "capped: at most $(($(cat "$group/memory.peak") / 1048576)) MB used, file cache included"
    kills=$(sed -n "s/^oom_kill //p" "$group/memory.events")
    if [ "$kills" != 0 ]; then echo "::error::capped: out of memory, $kills processes were ended"; [ "$code" != 0 ] || code=1; fi
    exit "$code"
  ' capped "$@"
