#!/usr/bin/env bash
# Build Opengeni api/worker/web images from a commit with the repo's own
# Dockerfile on a Docker host (the dev VM) and push them to the test ACR.
#
#   images/build-and-push.sh <git-ref> [tag]
#
# Runs locally (where this checkout and the Azure credentials live) and drives
# the build over SSH:
#   BUILD_HOST=pgorch@98.71.98.72 BUILD_SSH_KEY=~/.ssh/pgorch
#   BUILD_WORKTREE=~/w/w4  (relative to the build user's home, or absolute
#   such as /w/w4/src). If it is a git worktree, <git-ref> is checked out there
#   from a bundle sent over ssh; otherwise the tree of <git-ref> is sent with
#   git archive (the images ignore .git), keeping .release/.
# TARGETS (default "api worker web"); "sandbox" builds docker/sandbox.Dockerfile
# as opengeni-sandbox:<tag> (the OpenSandbox box image).
# The artifact runtime bundle (.release/artifact-runtime) is required by the
# API image. It is downloaded from the main CI run's
# artifact-runtime-containers-<sha> artifact for the nearest main ancestor
# (ARTIFACT_RUNTIME_SHA, default: merge-base of <git-ref> with origin/main).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
source "$HERE/../lib/common.sh"
REF="${1:?git ref}"
SHA="$(git -C "$REPO_ROOT" rev-parse "$REF")"
TAG="${2:-${SHA:0:7}}"
BUILD_HOST="${BUILD_HOST:-pgorch@98.71.98.72}"
BUILD_SSH_KEY="${BUILD_SSH_KEY:-$HOME/.ssh/pgorch}"
BUILD_WORKTREE="${BUILD_WORKTREE:-w/w4}"
case "$BUILD_WORKTREE" in /*) WT="$BUILD_WORKTREE";; *) WT="~/$BUILD_WORKTREE";; esac
# BUILD_DOCKER_CONFIG keeps the registry login and the buildx plugin/builder
# private to this harness on a shared build host (default: <worktree>/../.docker).
BUILD_DOCKER_CONFIG="${BUILD_DOCKER_CONFIG:-}"
SSH=(ssh -i "$BUILD_SSH_KEY" -o StrictHostKeyChecking=no "$BUILD_HOST")
TARGETS="${TARGETS:-api worker web}"
BUILD_CPUS="${BUILD_CPUS:-6}"
# BUILDKIT_PREFIX names our BuildKit container, its volume and the buildx
# builder on the shared build host (default w4: w4-buildkit, w4-builder).
BK="${BUILDKIT_PREFIX:-w4}"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
base="${BUILD_BASE:-$(git -C "$REPO_ROOT" merge-base "$SHA" origin/main 2>/dev/null || echo "")}"
if "${SSH[@]}" "git -C $WT rev-parse --git-dir >/dev/null 2>&1"; then
  log "bundling $SHA"
  # git bundle needs a ref, not a bare SHA: point a temporary ref at it.
  git -C "$REPO_ROOT" update-ref refs/w4-build/src "$SHA"
  if [ -n "$base" ]; then
    git -C "$REPO_ROOT" bundle create "$work/src.bundle" "^$base" refs/w4-build/src >/dev/null 2>&1 || git -C "$REPO_ROOT" bundle create "$work/src.bundle" refs/w4-build/src >/dev/null
  else
    git -C "$REPO_ROOT" bundle create "$work/src.bundle" refs/w4-build/src >/dev/null
  fi
  git -C "$REPO_ROOT" update-ref -d refs/w4-build/src
  "${SSH[@]}" "cat > /tmp/w4-src.bundle" < "$work/src.bundle"
  "${SSH[@]}" "cd $WT && git fetch -q /tmp/w4-src.bundle '+refs/*:refs/w4-bundle/*' 2>/dev/null; git fetch -q /tmp/w4-src.bundle $SHA 2>/dev/null || true; git checkout -q --detach $SHA && rm -f /tmp/w4-src.bundle && git log --oneline -1"
else
  log "sending the tree of $SHA (git archive) to $WT"
  "${SSH[@]}" "mkdir -p $WT && cd $WT && find . -mindepth 1 -maxdepth 1 ! -name .release -exec rm -rf {} +"
  git -C "$REPO_ROOT" archive --format=tar "$SHA" | "${SSH[@]}" "tar xf - -C $WT && echo $SHA > $WT/.w4-source-sha"
  # The artifact runtime bundle belongs to one base; drop a stale one.
  "${SSH[@]}" "test \"\$(cat $WT/.release/.w4-runtime-sha 2>/dev/null)\" = '${ARTIFACT_RUNTIME_SHA:-$base}' || rm -rf $WT/.release/artifact-runtime"
fi

rt_sha="${ARTIFACT_RUNTIME_SHA:-$base}"
if ! "${SSH[@]}" "test -f $WT/.release/artifact-runtime/amd64/installation.json"; then
  log "fetching artifact runtime bundle for $rt_sha"
  id="$(gh api "repos/Cloudgeni-ai/opengeni/actions/artifacts?name=artifact-runtime-containers-$rt_sha" --jq '.artifacts[0].id')"
  gh api "repos/Cloudgeni-ai/opengeni/actions/artifacts/$id/zip" > "$work/rt.zip"
  mkdir "$work/rt" && (cd "$work/rt" && unzip -q ../rt.zip)
  tar czf - -C "$work/rt" . | "${SSH[@]}" "mkdir -p $WT/.release/artifact-runtime && tar xzf - -C $WT/.release/artifact-runtime && echo $rt_sha > $WT/.release/.w4-runtime-sha"
fi

DENV=""; [ -n "$BUILD_DOCKER_CONFIG" ] && DENV="DOCKER_CONFIG=$BUILD_DOCKER_CONFIG"
"$HERE/../azure/acr-token.sh" | "${SSH[@]}" "$DENV docker login $ACR_LOGIN_SERVER -u 00000000-0000-0000-0000-000000000000 --password-stdin >/dev/null && echo acr-login-ok"
for t in $TARGETS; do
  log "building $t:$TAG"
  if [ "$t" = sandbox ]; then
    # The artifact runtime bundle is verified against the SHA it was built for.
    build="-f docker/sandbox.Dockerfile --build-arg OPENGENI_SOURCE_SHA=$rt_sha"
  else
    build="-f docker/opengeni.Dockerfile --target $t --build-arg OPENGENI_DEPLOYMENT_REVISION=$TAG"
  fi
  # Bounded parallelism on the shared build host: our own BuildKit container
  # ($BK-buildkit, --cpus BUILD_CPUS) behind a remote buildx builder, created once.
  "${SSH[@]}" "${DENV:+export $DENV;} docker inspect $BK-buildkit >/dev/null 2>&1 || docker run -d --name $BK-buildkit --privileged --cpus $BUILD_CPUS --restart unless-stopped -v $BK-buildkit-state:/var/lib/buildkit moby/buildkit:v0.26.2 >/dev/null; docker buildx inspect $BK-builder >/dev/null 2>&1 || docker buildx create --name $BK-builder --driver remote docker-container://$BK-buildkit >/dev/null"
  "${SSH[@]}" "${DENV:+export $DENV;} cd $WT && nice -n 10 docker buildx build --builder $BK-builder -q --platform linux/amd64 $build -t $ACR_LOGIN_SERVER/opengeni-$t:$TAG --push . >/dev/null && echo pushed $t"
done
"${SSH[@]}" "$DENV docker logout $ACR_LOGIN_SERVER >/dev/null"
log "pushed tag $TAG"
