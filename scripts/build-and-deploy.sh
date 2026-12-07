#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

REMOTE_HOST="${REMOTE_HOST:-}"
REMOTE_COMPOSE_DIR="${REMOTE_COMPOSE_DIR:-~/suisei}"
SERVICE_NAME="${SERVICE_NAME:-suisei}"
RUNTIME_IMAGE="${RUNTIME_IMAGE:-suisei:latest}"
SANDBOX_IMAGE="${SANDBOX_IMAGE:-suisei-sandbox:latest}"
BASE_IMAGE="${BASE_IMAGE:-suisei-base:latest}"
# Registry mode: images are pushed to a registry and the remote pulls them.
# The registry stores layers content-addressed, so a pull only transfers the
# layers that actually changed instead of the whole image.
REGISTRY="${SUISEI_REGISTRY:-}"
DEPLOY_TAG="${SUISEI_DEPLOY_TAG:-}"

NPM_CONFIG_REGISTRY="${NPM_CONFIG_REGISTRY:-}"
PIP_INDEX_URL="${PIP_INDEX_URL:-}"
GITHUB_MIRROR="${GITHUB_MIRROR:-}"
NEKOZUKI_BASE_URL="${NEKOZUKI_BASE_URL:-}"
WITH_FULL_ROCKYOU="${WITH_FULL_ROCKYOU:-}"
WORDLIST_MIRROR="${WORDLIST_MIRROR:-}"
ZSTD_LEVEL="${ZSTD_LEVEL:-3}"
# 允许容器内以 host 沙盒后端运行（compose.yml 会将其透传给容器）。
# 设为 0/false 可关闭，回退到 local 沙盒。
SUISEI_ALLOW_HOST_SANDBOX="${SUISEI_ALLOW_HOST_SANDBOX:-true}"

WITH_BASE=0
WITH_SANDBOX=1
BUILD_ONLY=0
DEPLOY_ONLY=0
ROLLBACK_TAG=1
SYNC_COMPOSE=1
KEEP_ROLLBACK_TAGS="${KEEP_ROLLBACK_TAGS:-2}"

usage() {
  cat <<'EOF'
Usage: scripts/build-and-deploy.sh [options]

Build Suisei Docker images locally and stream changed images to the remote host,
then restart the remote `suisei` service via Docker Compose.

Options:
  --with-base          Force rebuild of local `suisei-base:latest` before runtime
  --no-sandbox         Skip building/pushing `suisei-sandbox:latest`
  --build-only         Only build locally; do not transfer or restart remote
  --deploy-only        Skip local build; push current local images to remote
  --remote USER@HOST   Override remote SSH target (required; or set REMOTE_HOST)
  --compose-dir DIR    Override remote compose directory (default: ~/suisei)
  --registry REGISTRY  Push images to REGISTRY and let the remote pull them.
                       Only changed layers are transferred.
  --tag TAG            Registry tag to publish (default: short git SHA, else latest)
  --no-sync-compose    Do not sync local `compose.yml` to remote compose directory
  --no-rollback-tag    Do not tag existing remote images as `rollback-YYYYMMDD-HHMM`
  -h, --help           Show this help

Environment overrides:
  REMOTE_HOST (required for deploy), REMOTE_COMPOSE_DIR, SERVICE_NAME,
  NPM_CONFIG_REGISTRY, PIP_INDEX_URL, GITHUB_MIRROR, NEKOZUKI_BASE_URL,
  WITH_FULL_ROCKYOU, WORDLIST_MIRROR, ZSTD_LEVEL (default: 3),
  SUISEI_ALLOW_HOST_SANDBOX (default: true),
  SUISEI_REGISTRY, SUISEI_DEPLOY_TAG,
  KEEP_ROLLBACK_TAGS (default: 2)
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
      require_opt_arg "$1" "$#" "${2:-}"
      REMOTE_HOST="$2"
      shift 2
      ;;
    --remote=*)
      REMOTE_HOST="${1#*=}"
      if [[ -z "${REMOTE_HOST}" ]]; then
        echo "Error: --remote requires a non-empty value." >&2
        exit 1
      fi
      shift
      ;;
    --compose-dir)
      require_opt_arg "$1" "$#" "${2:-}"
      REMOTE_COMPOSE_DIR="$2"
      shift 2
      ;;
    --compose-dir=*)
      REMOTE_COMPOSE_DIR="${1#*=}"
      if [[ -z "${REMOTE_COMPOSE_DIR}" ]]; then
        echo "Error: --compose-dir requires a non-empty value." >&2
        exit 1
      fi
      shift
      ;;
    --no-sync-compose)
      SYNC_COMPOSE=0
      shift
      ;;
    --registry)
      require_opt_arg "$1" "$#" "${2:-}"
      REGISTRY="${2%/}"
      shift 2
      ;;
    --registry=*)
      REGISTRY="${1#*=}"
      REGISTRY="${REGISTRY%/}"
      if [[ -z "${REGISTRY}" ]]; then
        echo "Error: --registry requires a non-empty value." >&2
        exit 1
      fi
      shift
      ;;
    --tag)
      require_opt_arg "$1" "$#" "${2:-}"
      DEPLOY_TAG="$2"
      shift 2
      ;;
    --tag=*)
      DEPLOY_TAG="${1#*=}"
      if [[ -z "${DEPLOY_TAG}" ]]; then
        echo "Error: --tag requires a non-empty value." >&2
        exit 1
      fi
      shift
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

# Strip only the image tag (after the last slash), preserving registry:port hosts.
image_repo() {
  local img="$1"
  local tail="${img##*/}"
  if [[ "${tail}" == *:* ]]; then
    printf '%s\n' "${img%:*}"
  else
    printf '%s\n' "${img}"
  fi
}

# Compute a deterministic hash of Dockerfile's base stage + wordlist installer + base build args
# so changes to sandbox-base/base automatically invalidate stale local suisei-base images.
compute_base_inputs_hash() {
  local hash_input
  hash_input="$(
    {
      awk '/^FROM \$\{RUNTIME_BASE\} AS runtime/ { exit } { print }' Dockerfile
      cat scripts/install-wordlists.sh
      printf 'NPM=%s\nPIP=%s\nGH=%s\nNEKO=%s\nROCKYOU=%s\nWL_MIRROR=%s\n' \
        "${NPM_CONFIG_REGISTRY}" \
        "${PIP_INDEX_URL}" \
        "${GITHUB_MIRROR}" \
        "${NEKOZUKI_BASE_URL}" \
        "${WITH_FULL_ROCKYOU}" \
        "${WORDLIST_MIRROR}"
    } | sha256sum | awk '{print $1}'
  )"
  printf '%s\n' "${hash_input}"
}

remote_ssh() {
  ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=8 "${REMOTE_HOST}" "$@"
}

remote_dir_expr() {
  local dir="$1"
  if [[ "${dir}" == "~" ]]; then
    printf '"$HOME"'
  elif [[ "${dir}" == "~/"* ]]; then
    local rest="${dir#"~/"}"
    printf '"$HOME/"%q' "${rest}"
  else
    printf '%q' "${dir}"
  fi
}

require_cmd docker
require_cmd sha256sum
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
[[ -n "${WITH_FULL_ROCKYOU}" ]] && build_args+=(--build-arg "WITH_FULL_ROCKYOU=${WITH_FULL_ROCKYOU}")
[[ -n "${WORDLIST_MIRROR}" ]] && build_args+=(--build-arg "WORDLIST_MIRROR=${WORDLIST_MIRROR}")

export DOCKER_BUILDKIT=1

if [[ "${DEPLOY_ONLY}" -eq 0 ]]; then
  base_inputs_hash="$(compute_base_inputs_hash)"
  existing_base_hash=""
  if docker image inspect "${BASE_IMAGE}" >/dev/null 2>&1; then
    existing_base_hash="$(docker image inspect --format '{{ index .Config.Labels "suisei.base.hash" }}' "${BASE_IMAGE}" 2>/dev/null || true)"
  fi

  if [[ "${WITH_BASE}" -eq 1 ]] || ! docker image inspect "${BASE_IMAGE}" >/dev/null 2>&1 || [[ "${existing_base_hash}" != "${base_inputs_hash}" ]]; then
    if [[ "${WITH_BASE}" -eq 1 ]]; then
      log "Building ${BASE_IMAGE} (target=base, forced by --with-base)..."
    elif ! docker image inspect "${BASE_IMAGE}" >/dev/null 2>&1; then
      log "Building ${BASE_IMAGE} (target=base, local image missing)..."
    else
      log "Building ${BASE_IMAGE} (target=base, base Dockerfile/args changed)..."
    fi
    docker build \
      --target base \
      --label "suisei.base.hash=${base_inputs_hash}" \
      "${build_args[@]}" \
      -t "${BASE_IMAGE}" \
      .
  else
    log "Reusing up-to-date ${BASE_IMAGE} ($(docker image inspect --format '{{.Id}}' "${BASE_IMAGE}" | cut -c1-19))"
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
remote_ssh 'command -v docker >/dev/null && command -v zstd >/dev/null' || {
  echo "Error: remote host lacks docker or zstd." >&2
  exit 1
}

CANDIDATES=("${RUNTIME_IMAGE}")
if [[ "${WITH_SANDBOX}" -eq 1 ]]; then
  CANDIDATES+=("${SANDBOX_IMAGE}")
fi

for img in "${CANDIDATES[@]}"; do
  if ! docker image inspect "${img}" >/dev/null 2>&1; then
    echo "Error: local image not found: ${img}" >&2
    exit 1
  fi
done

# ---------------------------------------------------------------------------
# Transfer
# ---------------------------------------------------------------------------
# Two modes:
#   registry — push to a registry, remote pulls. The registry stores layers
#              content-addressed, so only changed layers cross the network.
#   stream   — no registry: `docker save | zstd | ssh docker load`. The whole
#              image is transferred, so it is skipped when the remote already
#              has the identical image.
# ---------------------------------------------------------------------------

registry_ref() {
  # registry_ref <local image> -> <registry>/<repo>:<tag>
  local img="$1" repo
  repo="$(image_repo "${img}")"
  printf '%s/%s:%s' "${REGISTRY}" "${repo}" "${DEPLOY_TAG}"
}

# A registry on the remote's loopback interface is reached from here through
# an SSH tunnel. The ref stays `localhost:<port>/...` on both sides, so the
# remote pulls exactly the image that was pushed.
TUNNEL_PID=""
open_registry_tunnel() {
  local port="$1"
  log "Opening SSH tunnel for localhost:${port} ..."
  ssh -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=8 \
    -N -L "127.0.0.1:${port}:127.0.0.1:${port}" "${REMOTE_HOST}" &
  TUNNEL_PID=$!
  # Wait for the tunnel to accept connections.
  local i
  for i in $(seq 1 20); do
    if ! kill -0 "${TUNNEL_PID}" 2>/dev/null; then
      echo "Error: SSH tunnel failed to start." >&2
      TUNNEL_PID=""
      exit 1
    fi
    if (exec 3<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then
      exec 3>&- 2>/dev/null || true
      return 0
    fi
    sleep 0.5
  done
  echo "Error: SSH tunnel did not become ready." >&2
  kill "${TUNNEL_PID}" 2>/dev/null || true
  TUNNEL_PID=""
  exit 1
}

close_registry_tunnel() {
  if [[ -n "${TUNNEL_PID}" ]]; then
    kill "${TUNNEL_PID}" 2>/dev/null || true
    wait "${TUNNEL_PID}" 2>/dev/null || true
    TUNNEL_PID=""
  fi
}

if [[ -n "${REGISTRY}" ]]; then
  if [[ -z "${DEPLOY_TAG}" ]]; then
    DEPLOY_TAG="$(git -C "${REPO_ROOT}" rev-parse --short HEAD 2>/dev/null || true)"
  fi
  if [[ -z "${DEPLOY_TAG}" ]]; then
    DEPLOY_TAG="latest"
  fi

  REGISTRY_HOST="${REGISTRY%%/*}"
  REGISTRY_PORT="${REGISTRY_HOST##*:}"
  if [[ "${REGISTRY_HOST}" == "${REGISTRY_PORT}" ]]; then
    # No port in the registry address.
    REGISTRY_PORT="5000"
  fi
  REGISTRY_HOST_NAME="${REGISTRY_HOST%%:*}"
  if [[ "${REGISTRY_HOST_NAME}" == "localhost" || "${REGISTRY_HOST_NAME}" == "127.0.0.1" ]]; then
    open_registry_tunnel "${REGISTRY_PORT}"
    trap close_registry_tunnel EXIT
  fi

  log "Publishing images to ${REGISTRY} with tag ${DEPLOY_TAG}..."
  for img in "${CANDIDATES[@]}"; do
    ref="$(registry_ref "${img}")"
    docker tag "${img}" "${ref}"
    docker tag "${img}" "${REGISTRY}/$(image_repo "${img}"):latest"
    docker push "${ref}"
    docker push "${REGISTRY}/$(image_repo "${img}"):latest"
  done
  close_registry_tunnel
  trap - EXIT

  log "Pulling images on ${REMOTE_HOST}..."
  for img in "${CANDIDATES[@]}"; do
    ref="$(registry_ref "${img}")"
    remote_ssh "docker pull $(printf '%q' "${ref}")"
  done

  if [[ "${ROLLBACK_TAG}" -eq 1 ]]; then
    ts="$(date '+%Y%m%d-%H%M')"
    log "Tagging the currently running remote image as rollback-${ts}..."
    for img in "${CANDIDATES[@]}"; do
      repo="$(image_repo "${img}")"
      remote_ssh "if docker image inspect $(printf '%q' "${img}") >/dev/null 2>&1; then docker tag $(printf '%q' "${img}") $(printf '%q' "${repo}:rollback-${ts}"); fi"
    done
  fi

  RUNTIME_IMAGE_REF="$(registry_ref "${RUNTIME_IMAGE}")"
  SANDBOX_IMAGE_REF="$(registry_ref "${SANDBOX_IMAGE}")"
else
  log "Checking remote host (${REMOTE_HOST}) tools and existing image IDs..."
  remote_ssh 'command -v docker >/dev/null && command -v zstd >/dev/null' || {
    echo "Error: remote host lacks docker or zstd." >&2
    exit 1
  }

  IMAGES_TO_PUSH=()
  for img in "${CANDIDATES[@]}"; do
    local_id="$(docker image inspect --format '{{.Id}}' "${img}")"
    remote_id="$(remote_ssh "docker image inspect --format '{{.Id}}' $(printf '%q' "${img}") 2>/dev/null || true")"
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
        repo="$(image_repo "${img}")"
        remote_ssh "if docker image inspect $(printf '%q' "${img}") >/dev/null 2>&1; then docker tag $(printf '%q' "${img}") $(printf '%q' "${repo}:rollback-${ts}"); fi"
      done
    fi

    log "Streaming ${IMAGES_TO_PUSH[*]} (zstd -T0 -${ZSTD_LEVEL}) to ${REMOTE_HOST}..."
    docker save "${IMAGES_TO_PUSH[@]}" \
      | zstd -T0 "-${ZSTD_LEVEL}" -c \
      | remote_ssh 'zstd -d -c | docker load'
  else
    log "All selected images already up to date on ${REMOTE_HOST}."
  fi

  RUNTIME_IMAGE_REF="${RUNTIME_IMAGE}"
  SANDBOX_IMAGE_REF="${SANDBOX_IMAGE}"
fi

REMOTE_CD_EXPR="$(remote_dir_expr "${REMOTE_COMPOSE_DIR}")"

if [[ "${SYNC_COMPOSE}" -eq 1 ]]; then
  local_compose_sha="$(sha256sum "${REPO_ROOT}/compose.yml" | awk '{print $1}')"
  remote_compose_sha="$(remote_ssh "cd ${REMOTE_CD_EXPR} && sha256sum compose.yml 2>/dev/null | awk '{print \$1}' || true")"
  if [[ "${local_compose_sha}" != "${remote_compose_sha}" ]]; then
    log "Syncing compose.yml to ${REMOTE_HOST}:${REMOTE_COMPOSE_DIR}/compose.yml..."
    remote_ssh "cd ${REMOTE_CD_EXPR} && { [ ! -f compose.yml ] || cp compose.yml compose.yml.bak; } && cat > compose.yml" < "${REPO_ROOT}/compose.yml"
  fi
fi

log "Restarting remote container via docker compose (${REMOTE_COMPOSE_DIR})..."
remote_ssh "cd ${REMOTE_CD_EXPR} && SUISEI_ALLOW_HOST_SANDBOX=$(printf '%q' "${SUISEI_ALLOW_HOST_SANDBOX}") SUISEI_IMAGE_REF=$(printf '%q' "${RUNTIME_IMAGE_REF}") SUISEI_SANDBOX_IMAGE=$(printf '%q' "${SANDBOX_IMAGE_REF}") docker compose up -d --no-build $(printf '%q' "${SERVICE_NAME}")"

remote_container_id="$(remote_ssh "cd ${REMOTE_CD_EXPR} && docker compose ps -q $(printf '%q' "${SERVICE_NAME}") | head -n 1")"
if [[ -z "${remote_container_id}" ]]; then
  echo "Error: failed to resolve running container id for compose service '${SERVICE_NAME}'." >&2
  exit 1
fi

log "Waiting for remote Suisei HTTP readiness..."
ready=0
for _ in $(seq 1 30); do
  if remote_ssh "docker exec $(printf '%q' "${remote_container_id}") node -e 'fetch(\"http://127.0.0.1:\" + (process.env.SUISEI_PORT || \"4317\") + \"/api/settings\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))' 2>/dev/null"; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "${ready}" -ne 1 ]]; then
  echo "Warning: remote container restarted, but HTTP readiness check did not pass within 30s." >&2
  remote_ssh "docker ps --filter $(printf '%q' "id=${remote_container_id}") --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}' && docker logs --tail 30 $(printf '%q' "${remote_container_id}")"
  exit 1
fi

PRUNE_REPOS=()
for img in "${CANDIDATES[@]}"; do
  repo="$(image_repo "${img}")"
  seen=0
  if [[ "${#PRUNE_REPOS[@]}" -gt 0 ]]; then
    for existing_repo in "${PRUNE_REPOS[@]}"; do
      if [[ "${existing_repo}" == "${repo}" ]]; then
        seen=1
        break
      fi
    done
  fi
  if [[ "${seen}" -eq 0 ]]; then
    PRUNE_REPOS+=("${repo}")
  fi
done

log "Pruning dangling Docker images and old rollback-* tags (keeping latest ${KEEP_ROLLBACK_TAGS} per repo)..."
prune_script="docker image prune -f >/dev/null || true;"
for repo in "${PRUNE_REPOS[@]}"; do
  q_repo="$(printf '%q' "${repo}")"
  q_prefix="$(printf '%q' "${repo}:rollback-")"
  prune_script+=" old_tags=\$(docker images --format '{{.Repository}}:{{.Tag}}' ${q_repo} | grep -F ${q_prefix} | sort -r | tail -n +$((KEEP_ROLLBACK_TAGS + 1)) || true); if [ -n \"\${old_tags}\" ]; then printf '%s\n' \"\${old_tags}\" | xargs -r docker rmi >/dev/null || true; fi;"
done
prune_script+=" df -h /"
remote_ssh "${prune_script}"

log "Deploy complete:"
remote_ssh "docker ps --filter $(printf '%q' "id=${remote_container_id}") --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}'; docker inspect $(printf '%q' "${remote_container_id}") --format 'Running ImageID={{.Image}}'"
