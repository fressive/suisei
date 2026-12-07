#!/bin/sh
set -eu

# Unpack the offline Vollection bundle into its data directory once.
#
# The archive ships compressed inside the image; the directory it expands into
# is a mounted volume, so this runs on the first start only and survives every
# later redeploy. Re-running it is safe: an already expanded bundle is left
# untouched.
unpack_vollection_bundle() {
  archive=/opt/suisei-assets/vollection.tar.zst
  target=/opt/suisei-vollection
  [ -f "$archive" ] || return 0
  if [ -s "$target/collected_vulnerabilities.db" ]; then
    return 0
  fi
  echo "[suisei-entrypoint] Unpacking offline Vollection bundle into ${target} (first start)..." >&2
  mkdir -p "$target"
  tar --zstd -xf "$archive" -C "$target"
  chmod -R a+rX "$target"
}

unpack_vollection_bundle

# Run non-serve CLI commands directly without spinning up the web server.
if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec node packages/cli/src/bin.ts "$@"
fi

TSEC_BENCH_RAW="${TSEC_BENCH:-${tsec_bench:-}}"
TSEC_BENCH_NORM="$(printf '%s' "$TSEC_BENCH_RAW" | tr '[:upper:]' '[:lower:]')"
if [ "$TSEC_BENCH_NORM" = "true" ] || [ "$TSEC_BENCH_NORM" = "1" ] || [ "$TSEC_BENCH_NORM" = "yes" ]; then
  if [ "$#" -eq 0 ]; then
    set -- serve
  fi
  node packages/cli/src/bin.ts "$@" &
  SERVER_PID=$!

  trap 'kill -TERM "$SERVER_PID" 2>/dev/null || true; wait "$SERVER_PID" 2>/dev/null || true' TERM INT

  if ! node /app/scripts/tsec-bench-bootstrap.mjs --server-pid "$SERVER_PID"; then
    echo "[suisei-entrypoint] TSEC_BENCH bootstrap failed, shutting down server" >&2
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    exit 1
  fi

  wait "$SERVER_PID"
  exit $?
fi

if [ "$#" -eq 0 ]; then
  set -- serve
fi
exec node packages/cli/src/bin.ts "$@"
