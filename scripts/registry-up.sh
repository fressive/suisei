#!/usr/bin/env bash
# Start (or reuse) a private image registry on the remote host.
#
# The registry is bound to the remote's loopback interface only, so it is
# reachable from the remote itself and from a local SSH tunnel, but never
# from the network. Storage lives in a named volume, so images survive a
# registry restart.
#
# After this, publish with the same address on both sides:
#   scripts/build-and-deploy.sh --remote user@host --registry localhost:5000/suisei
# The deploy script opens an SSH tunnel for `localhost` registries, so the
# remote pulls exactly the ref that was pushed.
set -euo pipefail

REMOTE_HOST="${REMOTE_HOST:-}"
REMOTE_REGISTRY_PORT="${REMOTE_REGISTRY_PORT:-5000}"
REGISTRY_NAME="${REGISTRY_NAME:-suisei-registry}"
REGISTRY_IMAGE="${REGISTRY_IMAGE:-registry:2}"
REGISTRY_VOLUME="${REGISTRY_VOLUME:-suisei-registry}"

usage() {
  cat <<'EOF'
Usage: scripts/registry-up.sh --remote USER@HOST [options]

Start a private Docker registry on the remote host, bound to its loopback
interface. Idempotent: an already running registry is left as it is.

Options:
  --remote USER@HOST   Remote SSH target (required; or set REMOTE_HOST)
  --port PORT          Registry port on the remote (default: 5000)
  --name NAME          Registry container name (default: suisei-registry)
  -h, --help           Show this help

Environment overrides:
  REMOTE_HOST (required), REMOTE_REGISTRY_PORT, REGISTRY_NAME, REGISTRY_IMAGE,
  REGISTRY_VOLUME
EOF
}

require_opt_arg() {
  local opt="$1"
  local remaining="$2"
  local val="${3:-}"
  if [[ "${remaining}" -lt 2 || -z "${val}" ]]; then
    echo "Error: ${opt} requires a non-empty value." >&2
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --remote)
      require_opt_arg "$1" "$#" "${2:-}"
      REMOTE_HOST="$2"
      shift 2
      ;;
    --remote=*)
      REMOTE_HOST="${1#*=}"
      shift
      ;;
    --port)
      require_opt_arg "$1" "$#" "${2:-}"
      REMOTE_REGISTRY_PORT="$2"
      shift 2
      ;;
    --port=*)
      REMOTE_REGISTRY_PORT="${1#*=}"
      shift
      ;;
    --name)
      require_opt_arg "$1" "$#" "${2:-}"
      REGISTRY_NAME="$2"
      shift 2
      ;;
    --name=*)
      REGISTRY_NAME="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "${REMOTE_HOST}" ]]; then
  echo "Error: remote host not set. Pass --remote USER@HOST or set REMOTE_HOST." >&2
  exit 1
fi

remote_ssh() {
  ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8 "${REMOTE_HOST}" "$@"
}

echo "[registry-up] Ensuring registry '${REGISTRY_NAME}' on ${REMOTE_HOST}:${REMOTE_REGISTRY_PORT}..."

remote_ssh "command -v docker >/dev/null" || {
  echo "Error: remote host has no docker." >&2
  exit 1
}

state="$(remote_ssh "docker inspect --format '{{.State.Running}}' $(printf '%q' "${REGISTRY_NAME}") 2>/dev/null || true")"
if [[ "${state}" == "true" ]]; then
  echo "[registry-up] Registry already running."
else
  if [[ -z "${state}" ]]; then
    remote_ssh "docker pull $(printf '%q' "${REGISTRY_IMAGE}")" >/dev/null
  fi
  remote_ssh "docker rm -f $(printf '%q' "${REGISTRY_NAME}") >/dev/null 2>&1 || true"
  remote_ssh "docker run -d --name $(printf '%q' "${REGISTRY_NAME}") \
    --restart unless-stopped \
    -p 127.0.0.1:$(printf '%q' "${REMOTE_REGISTRY_PORT}"):5000 \
    -v $(printf '%q' "${REGISTRY_VOLUME}"):/var/lib/registry \
    $(printf '%q' "${REGISTRY_IMAGE}")" >/dev/null
  echo "[registry-up] Registry container created."
fi

# Wait for the registry to answer on its catalog endpoint.
ready=0
for _ in $(seq 1 20); do
  if remote_ssh "curl -fsS http://127.0.0.1:$(printf '%q' "${REMOTE_REGISTRY_PORT}")/v2/ >/dev/null 2>&1"; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "Warning: registry did not answer on port ${REMOTE_REGISTRY_PORT} within 20s." >&2
  remote_ssh "docker logs --tail 20 $(printf '%q' "${REGISTRY_NAME}")" >&2 || true
  exit 1
fi

echo "[registry-up] Registry is ready."
echo "[registry-up] Publish with:"
echo "    scripts/build-and-deploy.sh --remote ${REMOTE_HOST} --registry localhost:${REMOTE_REGISTRY_PORT}/suisei"
