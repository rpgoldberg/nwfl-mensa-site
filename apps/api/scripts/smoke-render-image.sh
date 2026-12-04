#!/bin/sh
# ============================================================================
# smoke-render-image.sh - run the render sidecar (NEWS-RENDER R0, D6) from
# the production image the way the worker pod does (README, "The render
# sidecar").
#
#   sh scripts/smoke-render-image.sh <image>
#
# A throwaway volume stands in for the pod's emptyDir /run/news-render:
# root-owned, group 10003 (the pod's fsGroup) with the setgid bit, as the
# kubelet leaves it; a tmpfs owned by the sidecar's uid stands in for the
# memory-backed emptyDir /run/news-render-scratch. Every container has a
# read-only root, no capabilities, no privilege escalation and no network:
#   1. the sidecar refuses to start (exit 2) with a name off its allow-list
#      in its env (PGPASSWORD), behind the image's dumb-init (not PID 1), and
#      without --disable-sigusr1 (NODE_ENV=production);
#   2. as uid 10006 plus group 10003 it listens as PID 1, socket mode 660,
#      group 10003;
#   3. a worker, uid 10001 plus 10003, gets a PDF of a made-up edition from
#      the image's own Typst (a PDF/UA-1 build) through NEWS_RENDER_SOCKET;
#   4. a stranger, uid 10005 without the group, is refused at the socket;
#   5. SIGTERM stops it with exit 0;
#   6. the image holds no CA store (A9 F2): no CA bundle or certificate path,
#      no SSL_CERT_* setting, and its Typst, asked for an @preview package,
#      stops at "OpenSSL error", before any name lookup or connection. Typst's
#      downloader is compiled in whatever the features; with no CA store it
#      cannot start. The same check, run with the host's CA store mounted,
#      must fail (its negative control), or this step fails.
# Everything it started is removed by recorded id or name, pass or fail.
# ============================================================================
set -eu

IMAGE_UNDER_TEST=${1:?usage: smoke-render-image.sh <image>}
suffix=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
render_vol=nwfl-smoke-render-$suffix
render=
SOCK=/run/news-render/render.sock
# SMOKE_CAPS: more `docker run` flags for every container here, for a shared box (say "--memory=2g --pids-limit=512").
LOCKED="--read-only --cap-drop ALL --security-opt no-new-privileges --network none ${SMOKE_CAPS:-}"
AS_RENDER="--user 10006:10006 --group-add 10003 -v $render_vol:/run/news-render --tmpfs /run/news-render-scratch:uid=10006,gid=10006,mode=0700"
AS_PID1='--no-healthcheck --entrypoint node'

cleanup() {
  if [ -n "$render" ]; then
    docker logs "$render" 2>&1 | tail -20 || true
    docker rm -f "$render" >/dev/null 2>&1 || true
  fi
  docker volume rm "$render_vol" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker volume create "$render_vol" >/dev/null
docker run --rm --user 0:0 --network none -v "$render_vol:/run/news-render" --entrypoint sh "$IMAGE_UNDER_TEST" \
  -c 'chown 0:10003 /run/news-render && chmod 2770 /run/news-render'

# refuses <what> <expected log text> <docker run arguments...>: the container exits 2, saying so.
refuses() {
  what=$1
  says=$2
  shift 2
  if out=$(docker run --rm "$@" 2>&1); then
    echo "smoke-render: started ($what)" >&2; exit 1
  else
    code=$?
    [ "$code" = 2 ] || { printf '%s\n' "$out" >&2; echo "smoke-render: expected exit 2 ($what), got $code" >&2; exit 1; }
  fi
  printf '%s\n' "$out" | grep -q -- "$says" || { printf '%s\n' "$out" >&2; echo "smoke-render: no \"$says\" ($what)" >&2; exit 1; }
  echo "smoke-render: refused ($what, exit 2)"
}

# 1.
# shellcheck disable=SC2086
refuses 'PGPASSWORD' 'its environment holds PGPASSWORD' $LOCKED $AS_RENDER -e PGPASSWORD=smoke-not-a-secret \
  $AS_PID1 "$IMAGE_UNDER_TEST" --disable-sigusr1 dist/render/render-sidecar.js
# shellcheck disable=SC2086
refuses 'behind dumb-init' 'must be PID 1 of its container' $LOCKED $AS_RENDER "$IMAGE_UNDER_TEST" node --disable-sigusr1 dist/render/render-sidecar.js
# shellcheck disable=SC2086
refuses 'without --disable-sigusr1' 'will not start without --disable-sigusr1' $LOCKED $AS_RENDER $AS_PID1 "$IMAGE_UNDER_TEST" dist/render/render-sidecar.js

# 2.
# shellcheck disable=SC2086
render=$(docker run -d $LOCKED $AS_RENDER $AS_PID1 "$IMAGE_UNDER_TEST" --disable-sigusr1 dist/render/render-sidecar.js)
tries=0
until docker logs "$render" 2>&1 | grep -q -F 'render sidecar listening (PID 1: clearing'; do
  tries=$((tries + 1))
  [ "$tries" -lt 60 ] || { echo 'smoke-render: it did not listen' >&2; exit 1; }
  sleep 0.5
done
# shellcheck disable=SC2086
mode=$(docker run --rm $LOCKED --user 10001:10001 --group-add 10003 -v "$render_vol:/run/news-render" --entrypoint stat \
  "$IMAGE_UNDER_TEST" -c '%a %g %F' "$SOCK")
echo "smoke-render: $SOCK $mode"
[ "$mode" = "660 10003 socket" ] || { echo 'smoke-render: expected 660 10003 socket' >&2; exit 1; }

# 3.
CLIENT=$(cat <<'EOF'
import { renderSocketPath, socketRender } from './dist/render/socket-render.js';
const text = (s) => ({ type: 'text', text: s, bold: false, italic: false });
const issue = {
  schema: 'issue-render/1', audience: 'members',
  edition: { masthead: 'Pensa Mensa', title: 'Smoke 2099', volume: 1, issueNumber: 1, calendarMonths: [{ year: 2099, month: 2 }], mastheadImage: null },
  standing: [], offices: [{ title: 'President', holders: ['Quill Ambersmith'] }],
  pieces: [{ section: 'front', position: 1, size: 'normal', title: 'A Report', pictures: [], tree: { blocks: [{ type: 'paragraph', children: [text('Made-up text, owl \u{1f989}, kanji \u6f22.')] }] } }],
  treasurer: null, membership: null, events: [{ date: '2099-02-03', time: '6:00 PM', title: 'Games Night', venue: 'Hall', location: 'Niceville', phone: '', url: '' }],
  puzzle: null, ballot: null,
};
const outcome = await socketRender({ path: renderSocketPath(process.env) })({ issue, creationSeconds: 4070908800, images: [] });
if (outcome.kind !== 'pdf') throw new Error(`no PDF: ${JSON.stringify(outcome)}`);
const head = Buffer.from(outcome.pdf.subarray(0, 8)).toString('latin1');
if (!head.startsWith('%PDF-') || !Buffer.from(outcome.pdf).includes('pdfuaid')) throw new Error('not a PDF/UA document');
if (JSON.stringify(outcome.warnings) !== JSON.stringify([{ code: 'glyph-missing', count: 1, detail: 'U+6F22' }])) throw new Error(`warnings: ${JSON.stringify(outcome.warnings)}`);
console.log(`smoke-render: a PDF/UA-1 issue, ${outcome.pdf.byteLength} bytes, with its glyph-missing warning`);
EOF
)
# shellcheck disable=SC2086
out=$(docker run --rm $LOCKED --user 10001:10001 --group-add 10003 -v "$render_vol:/run/news-render" -e NEWS_RENDER_SOCKET=$SOCK \
  "$IMAGE_UNDER_TEST" node --input-type=module -e "$CLIENT" 2>&1) || { printf '%s\n' "$out" >&2; echo 'smoke-render: the client failed' >&2; exit 1; }
printf '%s\n' "$out"
printf '%s\n' "$out" | grep -q 'a PDF/UA-1 issue' || { echo 'smoke-render: no PDF' >&2; exit 1; }

# 4.
# shellcheck disable=SC2086
stranger=$(docker run --rm $LOCKED --user 10005:10005 -v "$render_vol:/run/news-render" "$IMAGE_UNDER_TEST" \
  node -e "require('net').createConnection(process.argv[1]).on('connect', () => { console.log('connected'); process.exit(0); }).on('error', (e) => { console.log(e.code); process.exit(0); })" "$SOCK")
echo "smoke-render: a stranger gets ${stranger}"
[ "$stranger" = EACCES ] || { echo 'smoke-render: expected EACCES for a stranger' >&2; exit 1; }

# 5.
docker stop --time 10 "$render" >/dev/null
code=$(docker inspect "$render" --format '{{.State.ExitCode}}')
[ "$code" = 0 ] || { echo "smoke-render: exit ${code} after SIGTERM" >&2; exit 1; }
echo 'smoke-render: stopped on SIGTERM (exit 0)'

# 6.
# no_ca_store [docker run arguments...]: exit 0 when the image, run so, has no CA store and its Typst's
# package download stops at the TLS setup.
no_ca_store() {
  # shellcheck disable=SC2086
  docker run --rm $LOCKED --tmpfs /tmp --user 10006:10006 "$@" --entrypoint sh "$IMAGE_UNDER_TEST" -c '
    for p in /etc/ssl /usr/lib/ssl /etc/pki /usr/share/ca-certificates /usr/local/share/ca-certificates /etc/ca-certificates; do
      [ -e "$p" ] && { echo "a CA store path exists: $p"; exit 1; }
    done
    found=$(find / -xdev \( -name "*.pem" -o -name "*.crt" -o -name "ca-bundle*" -o -name "cacert*" -o -name "ca-certificates*" \) 2>/dev/null | head -1)
    [ -z "$found" ] || { echo "a certificate file exists: $found"; exit 1; }
    env | grep -q "^SSL_CERT_" && { echo "an SSL_CERT_ setting exists"; exit 1; }
    mkdir -p /tmp/r && printf "#import \"@preview/example:0.1.0\": *\n" > /tmp/r/probe.typ
    said=$(/usr/local/bin/typst compile --root /tmp/r --package-path /tmp/p --package-cache-path /tmp/c /tmp/r/probe.typ - 2>&1 >/dev/null | head -1)
    [ "$said" = "error: failed to download package (OpenSSL error)" ] || { echo "the package download got further: $said"; exit 1; }
  '
}
no_ca_store || { echo 'smoke-render: the image has a CA store, or its Typst got past the TLS setup' >&2; exit 1; }
if [ -d /etc/ssl/certs ] && no_ca_store -v /etc/ssl/certs:/etc/ssl/certs:ro >/dev/null 2>&1; then
  echo 'smoke-render: the CA store check passed with a CA store mounted: it checks nothing' >&2; exit 1
fi
echo 'smoke-render: no CA store; Typst stops at "OpenSSL error" (with one mounted, the check fails)'
