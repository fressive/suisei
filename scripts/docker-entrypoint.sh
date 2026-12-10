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

# Auto-connect OpenVPN inside the container when a persistent .ovpn config exists
# (e.g. /data/tsec-active.ovpn) and NET_ADMIN + /dev/net/tun are available.
start_container_openvpn() {
  ovpn_file="${SUISEI_OVPN_FILE:-/data/tsec-active.ovpn}"
  [ -s "$ovpn_file" ] || return 0
  command -v openvpn >/dev/null 2>&1 || return 0
  [ -c /dev/net/tun ] || {
    echo "[suisei-entrypoint] /dev/net/tun unavailable; skipping container OpenVPN" >&2
    return 0
  }

  pid_file="/tmp/tsec-openvpn.pid"
  log_file="/tmp/tsec-openvpn.log"
  if [ -f "$pid_file" ]; then
    old_pid="$(cat "$pid_file" 2>/dev/null || true)"
    [ -n "$old_pid" ] && kill "$old_pid" 2>/dev/null || true
  fi
  for p in $(pgrep -x openvpn 2>/dev/null || true); do
    kill "$p" 2>/dev/null || true
  done
  rm -f "$pid_file" "$log_file"

  if ! openvpn --config "$ovpn_file" --daemon tsec-vpn --writepid "$pid_file" --log "$log_file"; then
    echo "[suisei-entrypoint] Failed to launch openvpn (missing NET_ADMIN?); continuing without VPN" >&2
    return 0
  fi

  i=0
  while [ "$i" -lt 15 ]; do
    if grep -q "Initialization Sequence Completed" "$log_file" 2>/dev/null; then
      tun_info="$(ip -4 -o addr show 2>/dev/null | grep -E 'tun[0-9]+' || true)"
      echo "[suisei-entrypoint] OpenVPN connected: ${tun_info:-tun ready}" >&2
      return 0
    fi
    if grep -qE "AUTH_FAILED|Options error|Exiting due to fatal error" "$log_file" 2>/dev/null; then
      echo "[suisei-entrypoint] OpenVPN failed to initialize (see $log_file); continuing without VPN" >&2
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "[suisei-entrypoint] OpenVPN startup still in progress (see $log_file)" >&2
}

# Run non-serve CLI commands directly without spinning up the web server.
if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec node packages/cli/src/bin.ts "$@"
fi

start_container_openvpn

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
