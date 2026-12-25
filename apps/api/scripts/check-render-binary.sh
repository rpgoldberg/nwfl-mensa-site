#!/bin/sh
# ============================================================================
# check-render-binary.sh - NEWS-RENDER items 1 and 25 on the Typst binary an
# image ships (CI: the one its runner built, with Typst's own release
# profile), not only on the release binary the test job uses.
#
#   sh scripts/check-render-binary.sh <image>
#
# Needs node_modules (npm ci) and docker. It copies /usr/local/bin/typst out
# of the image, then:
#   1. what Typst adds to the image, the binary and /app/render (template and
#      fonts), is at most 70 MB (item 25);
#   2. the corpus, every field (item 1), the acceptance items and the
#      template checks pass with that binary as NWFL_TYPST, run in the
#      Dockerfile's own node image (the image's Debian, so its libssl), with
#      no network, capped;
#   3. syft (pinned by digest) finds the crates cargo auditable embedded in
#      the binary, more than 0, and grype (pinned by digest) finds no High or
#      Critical among them (item 25).
# What it starts it removes by recorded id or path, pass or fail.
# ============================================================================
set -eu

IMAGE_UNDER_TEST=${1:?usage: check-render-binary.sh <image>}
SYFT=anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a
GRYPE=anchore/grype:v0.122.1@sha256:661583704a253c0448ed63998b5ea2cd9d5a76ee71eedc4aed439b8ce3e93a1c
NODE_IMAGE=$(sed -n 's/^ARG NODE_IMAGE=//p' Dockerfile)
MAX_ADDED=70000000
CAPS="--memory=2g --memory-swap=2g --pids-limit=512 --cpus=2"

# All three before the long part, so that a registry that does not answer is waited for here.
sh scripts/pull-image.sh "$NODE_IMAGE" "$SYFT" "$GRYPE"

work=$(mktemp -d "${TMPDIR:-/tmp}/nwfl-render-binary.XXXXXX")
copy=
cleanup() {
  [ -n "$copy" ] && docker rm "$copy" >/dev/null 2>&1 || true
  rm -rf "${work:?}"
}
trap cleanup EXIT INT TERM

copy=$(docker create "$IMAGE_UNDER_TEST")
docker cp "$copy:/usr/local/bin/typst" "$work/typst"
docker cp "$copy:/app/render" "$work/render"
chmod 0755 "$work" "$work/typst"

# 1. Size.
added=$(( $(wc -c < "$work/typst") + $(find "$work/render" -type f -exec cat {} + | wc -c) ))
echo "check-render-binary: Typst and /app/render add $added bytes (at most $MAX_ADDED)"
[ "$added" -le "$MAX_ADDED" ] || { echo "check-render-binary: over the 70 MB budget" >&2; exit 1; }

# 2. The corpus and the items with this binary.
here=$(pwd)
# shellcheck disable=SC2086
docker run --rm --network none $CAPS --user "$(id -u):$(id -g)" -e HOME=/tmp -e CI=true \
  -e NWFL_TYPST=/opt/typst/typst --tmpfs /tmp:exec -v "$work:/opt/typst:ro" -v "$here:$here" -w "$here" \
  --entrypoint node "$NODE_IMAGE" node_modules/vitest/vitest.mjs run \
  test/render/render-corpus.test.ts test/render/render-items.test.ts test/render/template.test.ts
echo "check-render-binary: the corpus and the items pass with the image's Typst"

# 3. Its crates, and their High and Critical findings.
mkdir -p "$work/scan/tmp"
chmod 0777 "$work/scan" "$work/scan/tmp"
# shellcheck disable=SC2086
docker run --rm $CAPS --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work:/in:ro" -v "$work/scan:/scan" "$SYFT" dir:/in -q -o syft-json=/scan/sbom.json
crates=$(node -e "const d=require('$work/scan/sbom.json');console.log(d.artifacts.filter(a=>a.type==='rust-crate'&&a.locations.some(l=>/(^|\/)typst$/.test(l.path))).length)")
echo "check-render-binary: syft sees $crates crates in the binary"
[ "$crates" -gt 0 ] || { echo "check-render-binary: no crate list in the binary (cargo auditable?)" >&2; exit 1; }
# shellcheck disable=SC2086
docker run --rm $CAPS --user "$(id -u):$(id -g)" -e HOME=/tmp -e TMPDIR=/scan/tmp -e GRYPE_DB_CACHE_DIR=/scan/db -v "$work/scan:/scan" "$GRYPE" sbom:/scan/sbom.json -q -o json --file /scan/grype.json
# shellcheck disable=SC2086
docker run --rm $CAPS --user "$(id -u):$(id -g)" -e HOME=/tmp -e TMPDIR=/scan/tmp -e GRYPE_DB_CACHE_DIR=/scan/db -v "$work/scan:/scan" "$GRYPE" db status | sed -n 's/^Built:/check-render-binary: grype database built/p'
node -e "
const m=require('$work/scan/grype.json').matches;
const bad=m.filter(x=>['High','Critical'].includes(x.vulnerability.severity));
for (const x of m) console.log('check-render-binary: '+x.vulnerability.severity+' '+x.vulnerability.id+' '+x.artifact.name+' '+x.artifact.version);
if (bad.length) { console.error('check-render-binary: '+bad.length+' High or Critical in the Typst binary'); process.exit(1); }
console.log('check-render-binary: '+m.length+' findings in the binary, none High or Critical');"
