#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

REMOTE_HOST="${REMOTE_HOST:-}"
REMOTE_COMPOSE_DIR="${REMOTE_COMPOSE_DIR:-~/suisei}"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-suisei:latest}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-suisei-sandbox:latest}"
BASE_IMAGE="${BASE_IMAGE:-suisei-base:latest}"

NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY:-}"
PIP_INDEX_URL="${PIP_INDEX_URL:-}"
GITHUB_MIRROR="${GITHUB_MIRROR:-}"
NEKOZUKI_BASE_URL="${NEKOZUKI_BASE_URL:-}"
ZSTD_LEVEL="${ZSTD_LEVEL:-3}"

WITH_BASE=0
WITH_SANDBOX=1
BUILD_ONLY=0
DEPLOY_ONLY=0
ROLLBACK_TAG=1
KEEP_ROLLBACK_TAGS="${KEEP_ROLLBACK_TAGS:-2}"

usage() {
  cat <<'EOF'
Usage: scripts/build-and-deploy.sh [options]

Build Suisei Docker images locally and stream changed images to the remote host,
then restart the remote `suisei` service via Docker Compose.

Options:
  --with-base          Rebuild local `suisei-base:latest` before building runtime
  --no-sandbox         Skip building/pushing `suisei-sandbox:latest`
  --build-only         Only build locally; do not transfer or restart remote
  --deploy-only        Skip local build; push current local images to remote
  --remote USER@HOST   Override remote SSH target (required; or set REMOTE_HOST)
  --compose-dir DIR    Override remote compose directory (default: ~/suisei)
  --no-rollback-tag    Do not tag existing remote images as `rollback-YYYYMMDD-HHMM`
  -h, --help           Show this help

Environment overrides:
  REMOTE_HOST (required for deploy), REMOTE_COMPOSE_DIR, NPM_CONFIG_REGISTRY,
  PIP_INDEX_URL, GITHUB_MIRROR, NEKOZUKI_BASE_URL, ZSTD_LEVEL (default: 3)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --with-base)
      WITH_BASE=1
      shift
      ;;
    --no-sandbox)
      WITH_SANDBOX=0
      shift
      ;;
    --build-only)
      BUILD_ONLY=1
      shift
      ;;
    --deploy-only)
      DEPLOY_ONLY=1
      shift
      ;;
    --remote)
      REMOTE_HOST="$2"
      shift 2
      ;;
    --compose-dir)
      REMOTE_COMPOSE_DIR="$2"
      shift 2
      ;;
    --no-rollback-tag)
      ROLLBACK_TAG=0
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

if [[ "${BUILD_ONLY}" -eq 1 && "${DEPLOY_ONLY}" -eq 1 ]]; then
  echo "Error: --build-only and --deploy-only cannot be used together." >&2
  exit 1
fi

log() {
  printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"
}

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required command not found: $1" >&2
    exit 1
  fi
}

require_cmd docker
if [[ "${BUILD_ONLY}" -eq 0 ]]; then
  if [[ -z "${REMOTE_HOST}" ]]; then
    echo "Error: remote host not set. Pass --remote USER@HOST or set REMOTE_HOST." >&2
    exit 1
  fi
  require_cmd ssh
  require_cmd zstd
fi

build_args=()
[[ -n "${NPM_CONFIG_REGISTRY}" ]] && build_args+=(--build-arg "NPM_CONFIG_REGISTRY=${NPM_CONFIG_REGISTRY}")
[[ -n "${PIP_INDEX_URL}" ]] && build_args+=(--build-arg "PIP_INDEX_URL=${PIP_INDEX_URL}")
[[ -n "${GITHUB_MIRROR}" ]] && build_args+=(--build-arg "GITHUB_MIRROR=${GITHUB_MIRROR}")
[[ -n "${NEKOZUKI_BASE_URL}" ]] && build_args+=(--build-arg "NEKOZUKI_BASE_URL=${NEKOZUKI_BASE_URL}")

export DOCKER_BUILDKIT=1

if [[ "${DEPLOY_ONLY}" -eq 0 ]]; then
  if [[ "${WITH_BASE}" -eq 1 ]] || ! docker image inspect "${BASE_IMAGE}" >/dev/null 2>&1; then
    log "Building ${BASE_IMAGE} (target=base)..."
    docker build --target base "${build_args[@]}" -t "${BASE_IMAGE}" .
  else
    log "Reusing local ${BASE_IMAGE} ($(docker image inspect --format '{{.Id}}' "${BASE_IMAGE}" | cut -c1-19))"
  fi

  log "Building ${RUNTIME_IMAGE} (target=runtime, RUNTIME_BASE=${BASE_IMAGE})..."
  docker build \
    --target runtime \
    --build-arg "RUNTIME_BASE=${BASE_IMAGE}" \
    "${build_args[@]}" \
    -t "${RUNTIME_IMAGE}" \
    .

  if [[ "${WITH_SANDBOX}" -eq 1 ]]; then
    log "Building ${SANDBOX_IMAGE} (target=sandbox)..."
    docker build \
      --target sandbox \
      "${build_args[@]}" \
      -t "${SANDBOX_IMAGE}" \
      .
  fi
fi

if [[ "${BUILD_ONLY}" -eq 1 ]]; then
  log "Local build finished (--build-only)."
  exit 0
fi

log "Checking remote host (${REMOTE_HOST}) tools and existing image IDs..."
ssh "${REMOTE_HOST}" 'command -v docker >/dev/null && command -v zstd >/dev/null' || {
  echo "Error: remote host lacks docker or zstd." >&2
  exit 1
}

CANDIDATES=("${RUNTIME_IMAGE}")
if [[ "${WITH_SANDBOX}" -eq 1 ]]; then
  CANDIDATES+=("${SANDBOX_IMAGE}")
fi

IMAGES_TO_PUSH=()
for img in "${CANDIDATES[@]}"; do
  if ! docker image inspect "${img}" >/dev/null 2>&1; then
    echo "Error: local image not found: ${img}" >&2
    exit 1
  fi
  local_id="$(docker image inspect --format '{{.Id}}' "${img}")"
  remote_id="$(ssh "${REMOTE_HOST}" "docker image inspect --format '{{.Id}}' '${img}' 2>/dev/null || true")"
  if [[ -n "${remote_id}" && "${local_id}" == "${remote_id}" ]]; then
    log "Skipping ${img} (remote already matches ${local_id:0:19})"
  else
    remote_short="${remote_id:+${remote_id:0:19}}"
    log "Queued ${img}: local=${local_id:0:19} remote=${remote_short:-<none>}"
    IMAGES_TO_PUSH+=("${img}")
  fi
done

if [[ "${#IMAGES_TO_PUSH[@]}" -gt 0 ]]; then
  if [[ "${ROLLBACK_TAG}" -eq 1 ]]; then
    ts="$(date '+%Y%m%d-%H%M')"
    log "Tagging existing remote images with rollback-${ts}..."
    for img in "${IMAGES_TO_PUSH[@]}"; do
      repo="${img%%:*}"
      ssh "${REMOTE_HOST}" "if docker image inspect '${img}' >/dev/null 2>&1; then docker tag '${img}' '${repo}:rollback-${ts}'; fi"
    done
  fi

  log "Streaming ${IMAGES_TO_PUSH[*]} (zstd -T0 -${ZSTD_LEVEL}) to ${REMOTE_HOST}..."
  docker save "${IMAGES_TO_PUSH[@]}" \
    | zstd -T0 "-${ZSTD_LEVEL}" -c \
    | ssh "${REMOTE_HOST}" 'zstd -d -c | docker load'
else
  log "All selected images already up to date on ${REMOTE_HOST}."
fi

log "Restarting remote container via docker compose (${REMOTE_COMPOSE_DIR})..."
ssh "${REMOTE_HOST}" "cd ${REMOTE_COMPOSE_DIR} && docker compose up -d --no-build suisei"

log "Waiting for remote Suisei HTTP readiness..."
ready=0
for _ in $(seq 1 30); do
  if ssh "${REMOTE_HOST}" 'docker exec suisei node -e "fetch(\"http://127.0.0.1:4317/\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null'; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "Warning: remote container restarted, but HTTP readiness check did not pass within 30s." >&2
  ssh "${REMOTE_HOST}" 'docker ps --filter name=^suisei$ --format "table {{.Names}}\t{{.Status}}\t{{.Image}}" && docker logs --tail 30 suisei'
  exit 1
fi

log "Pruning dangling Docker images and old rollback-* tags (keeping latest ${KEEP_ROLLBACK_TAGS} per repo)..."
ssh "${REMOTE_HOST}" "docker image prune -f >/dev/null || true; for repo in suisei suisei-sandbox; do old_tags=\$(docker images --format '{{.Repository}}:{{.Tag}}' \"\${repo}\" | grep -E '^\${repo}:rollback-' | sort -r | tail -n +$((KEEP_ROLLBACK_TAGS + 1)) || true); if [[ -n \"\${old_tags}\" ]]; then docker rmi \${old_tags} >/dev/null || true; fi; done; df -h /"

log "Deploy complete:"
ssh "${REMOTE_HOST}" 'docker ps --filter name=^suisei$ --format "table {{.Names}}\t{{.Status}}\t{{.Image}}"; docker inspect suisei --format "Running ImageID={{.Image}}"'
