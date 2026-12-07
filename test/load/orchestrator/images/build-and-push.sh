#!/usr/bin/env bash
# Build Opengeni api/worker/web images from a commit with the repo's own
# Dockerfile on a Docker host (the dev VM) and push them to the test ACR.
#
#   images/build-and-push.sh <git-ref> [tag]
#
# Runs locally (where this checkout and the Azure credentials live) and drives
# the build over SSH:
#   BUILD_HOST=pgorch@98.71.98.72 BUILD_SSH_KEY=~/.ssh/pgorch
#   BUILD_WORKTREE=~/w/w4  (a git worktree on the build host; the script
#   checks out <git-ref> there from a bundle sent over ssh)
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
SSH=(ssh -i "$BUILD_SSH_KEY" -o StrictHostKeyChecking=no "$BUILD_HOST")
TARGETS="${TARGETS:-api worker web}"

work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
log "bundling $SHA"
# git bundle needs a ref, not a bare SHA: point a temporary ref at it.
git -C "$REPO_ROOT" update-ref refs/w4-build/src "$SHA"
base="${BUILD_BASE:-$(git -C "$REPO_ROOT" merge-base "$SHA" origin/main 2>/dev/null || echo "")}"
if [ -n "$base" ]; then
  git -C "$REPO_ROOT" bundle create "$work/src.bundle" "^$base" refs/w4-build/src >/dev/null 2>&1 || git -C "$REPO_ROOT" bundle create "$work/src.bundle" refs/w4-build/src >/dev/null
else
  git -C "$REPO_ROOT" bundle create "$work/src.bundle" refs/w4-build/src >/dev/null
fi
git -C "$REPO_ROOT" update-ref -d refs/w4-build/src
"${SSH[@]}" "cat > /tmp/w4-src.bundle" < "$work/src.bundle"
"${SSH[@]}" "cd ~/$BUILD_WORKTREE && git fetch -q /tmp/w4-src.bundle '+refs/*:refs/w4-bundle/*' 2>/dev/null; git fetch -q /tmp/w4-src.bundle $SHA 2>/dev/null || true; git checkout -q --detach $SHA && rm -f /tmp/w4-src.bundle && git log --oneline -1"

rt_sha="${ARTIFACT_RUNTIME_SHA:-$base}"
if ! "${SSH[@]}" "test -f ~/$BUILD_WORKTREE/.release/artifact-runtime/amd64/installation.json"; then
  log "fetching artifact runtime bundle for $rt_sha"
  id="$(gh api "repos/Cloudgeni-ai/opengeni/actions/artifacts?name=artifact-runtime-containers-$rt_sha" --jq '.artifacts[0].id')"
  gh api "repos/Cloudgeni-ai/opengeni/actions/artifacts/$id/zip" > "$work/rt.zip"
  mkdir "$work/rt" && (cd "$work/rt" && unzip -q ../rt.zip)
  tar czf - -C "$work/rt" . | "${SSH[@]}" "mkdir -p ~/$BUILD_WORKTREE/.release/artifact-runtime && tar xzf - -C ~/$BUILD_WORKTREE/.release/artifact-runtime"
fi

"$HERE/../azure/acr-token.sh" | "${SSH[@]}" "docker login $ACR_LOGIN_SERVER -u 00000000-0000-0000-0000-000000000000 --password-stdin >/dev/null && echo acr-login-ok"
for t in $TARGETS; do
  log "building $t:$TAG"
  "${SSH[@]}" "cd ~/$BUILD_WORKTREE && nice -n 10 docker build -q --platform linux/amd64 -f docker/opengeni.Dockerfile --target $t --build-arg OPENGENI_DEPLOYMENT_REVISION=$TAG -t $ACR_LOGIN_SERVER/opengeni-$t:$TAG . >/dev/null && docker push -q $ACR_LOGIN_SERVER/opengeni-$t:$TAG"
done
"${SSH[@]}" "docker logout $ACR_LOGIN_SERVER >/dev/null"
log "pushed tag $TAG"
