#!/usr/bin/env bash
# Copy the harness tooling images (bun, prometheus, postgres client) into the
# environment's ACR as loadtest/*, with ACR's server-side import (no Docker,
# no Docker Hub pulls from the cluster). Idempotent.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
source "$HERE/../lib/kube.sh"
ACR_PATH="$RG_PATH/providers/Microsoft.ContainerRegistry/registries/$ACR_NAME"
for pair in "oven/bun:1.3.5-slim=loadtest/bun:1.3.5-slim" \
            "prom/prometheus:v3.5.0=loadtest/prometheus:v3.5.0" \
            "library/postgres:17=loadtest/postgres:17"; do
  src="${pair%%=*}" dst="${pair#*=}"
  log "import docker.io/$src -> $ACR_LOGIN_SERVER/$dst"
  arm POST "$ACR_PATH/importImage?api-version=2023-07-01" \
    "{\"source\":{\"registryUri\":\"registry-1.docker.io\",\"sourceImage\":\"$src\"},\"targetTags\":[\"$dst\"],\"mode\":\"Force\"}" >/dev/null
done
log "tool images imported (import completes asynchronously within ACR)"
