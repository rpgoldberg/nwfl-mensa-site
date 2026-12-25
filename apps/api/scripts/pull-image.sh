#!/bin/sh
# ============================================================================
# pull-image.sh - fetches images by their digest, for CI.
#
#   sh scripts/pull-image.sh <name:tag@sha256:...>...
#
# A registry that does not answer, or breaks off, is asked for the same digest
# again after 10, 30 and 60 seconds; then this gives up with exit 1. An image
# without a digest is refused (exit 2) before anything is fetched.
# ============================================================================
set -eu

[ "$#" -gt 0 ] || { echo "usage: pull-image.sh <name:tag@sha256:...>..." >&2; exit 2; }
for image in "$@"; do
  # Any line of it that is no such name.
  if printf '%s\n' "$image" | grep -Evqx '[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}'; then
    echo "pull-image: '$image' names no image by its digest" >&2
    exit 2
  fi
done

for image in "$@"; do
  for wait in 10 30 60 no; do
    docker pull --quiet "$image" && continue 2
    [ "$wait" = no ] && break
    echo "pull-image: $image was not fetched; again in $wait seconds" >&2
    sleep "$wait"
  done
  echo "pull-image: $image could not be fetched" >&2
  exit 1
done
