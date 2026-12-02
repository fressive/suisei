#!/bin/sh
set -eu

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
