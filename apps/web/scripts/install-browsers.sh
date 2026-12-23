#!/bin/sh
# ============================================================================
# install-browsers.sh - Playwright's browsers and their system packages, on GitHub's runner.
#
#   sh scripts/install-browsers.sh chromium webkit
#
# The system packages (140 MB for WebKit, by apt) take seconds as a rule. Now and then the runner's first
# mirror serves them at 50 to 70 kB/s, never quite stopping, for 16 to 26 minutes. apt's own time-out is for
# a silent connection and does not see that. So each try has a time limit and is ended with all it started,
# which also frees apt's lock; the next one keeps what is already there and asks the next mirror first. The
# browsers themselves come from Playwright's own servers, which were not slow.
# ============================================================================
set -eu
[ "$#" -gt 0 ] || { echo "usage: install-browsers.sh <browser>..." >&2; exit 2; }

MIRRORS=${MIRRORS:-/etc/apt/apt-mirrors.txt}
try=0
done=no
for seconds in ${TRIES:-120 120 180}; do
  try=$((try + 1))
  # As root from the start, so that `timeout` may end apt too.
  if sudo env "PATH=$PATH" timeout --kill-after=10 "$seconds" npx playwright install-deps "$@"; then done=yes; break; fi
  echo "::warning::install-browsers: the system packages were not in after $seconds s (try $try)"
  # What an end in the middle of unpacking left half done, and the first mirror to the back of the list.
  sudo env "PATH=$PATH" dpkg --configure -a || true
  if [ -f "$MIRRORS" ]; then sudo sed -i 's/priority:1$/priority:9/' "$MIRRORS"; fi
done
[ "$done" = yes ] || { echo "::error::install-browsers: the system packages could not be installed in $try tries"; exit 1; }
timeout --kill-after=10 120 npx playwright install "$@"
