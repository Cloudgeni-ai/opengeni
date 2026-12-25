#!/usr/bin/env bash
# Builds the three programs every sandbox image gets, as static Linux
# binaries in one directory (OUT, default ./guest-out):
#
#   compute-guest  our init, PID 1 (this workspace, for musl)
#   envd           E2B's in-guest daemon, from a pinned commit of E2B's
#                  runtime (Apache-2.0)
#   bash           GNU bash, put at /bin/bash in images that have none
#                  (the E2B SDK runs commands and terminals with it)
#
# None of them is committed; images are built from this directory
# (`compute-host build-image --guest <OUT>`). Needs cargo with the
# x86_64-unknown-linux-musl target (added with rustup when missing),
# musl-gcc, git and curl. Go comes from PATH or /usr/local/go when it is at
# least the version envd's go.mod asks for; otherwise that version is
# fetched, checksummed, into TOOLS (~/.cache/compute-guest).
# ENVD_SRC may name a checkout of the runtime at the pinned commit to build
# from instead of fetching it. envd and bash are built again only when
# OUT's VERSIONS does not match their pins.
set -euo pipefail

# envd: E2B's runtime at this commit answers the E2B JS SDK 2.56.0 (envd
# 0.10.0). Change both together, and the conformance suite with them.
ENVD_REPO=https://github.com/e2b-dev/runtime.git
ENVD_COMMIT=8dcde5b50ee73b56a412405163fca7b487aa2e5c
ENVD_VERSION=0.10.0

BASH_VERSION_PINNED=5.2.37
BASH_SHA256=9599b22ecd1d5787ad7d3b7bf0c59f312b3396d1e281175dd1f8a4014da621ff

GO_VERSION=1.26.8
GO_SHA256=d0f743b33e8d8945e6b1f432edd15785c70507121d6e2a723b21285eddf8b57b

here=$(cd "$(dirname "$0")" && pwd)
OUT=$(mkdir -p "${OUT:-$PWD/guest-out}" && cd "${OUT:-$PWD/guest-out}" && pwd)
TOOLS=${TOOLS:-$HOME/.cache/compute-guest}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
log() { printf '[guest-build %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
fail() { echo "guest-build: $*" >&2; exit 1; }
# fetch NAME SHA256 URL...: prints the path of NAME's verified download.
# The pinned checksum makes every source as good as the first, so each is
# tried in turn, and a verified copy is kept in $TOOLS so later builds need
# no network for it.
fetch() {
  local name=$1 sum=$2 url dest=$TOOLS/downloads/$1
  shift 2
  if [ -f "$dest" ] && echo "$sum  $dest" | sha256sum -c --quiet >/dev/null 2>&1; then
    printf '%s\n' "$dest"
    return 0
  fi
  mkdir -p "$TOOLS/downloads"
  for url in "$@"; do
    if curl -fsSL --connect-timeout 20 --retry 3 --retry-all-errors -o "$dest.part" "$url" &&
      echo "$sum  $dest.part" | sha256sum -c --quiet >/dev/null 2>&1; then
      mv "$dest.part" "$dest"
      printf '%s\n' "$dest"
      return 0
    fi
    log "no good $name from $url" >&2
  done
  rm -f "$dest.part"
  fail "no source gave $name with its pinned checksum"
}
versions=$(printf 'envd %s %s\nbash %s\n' "$ENVD_VERSION" "$ENVD_COMMIT" "$BASH_VERSION_PINNED")

for tool in cargo git curl strip; do
  command -v "$tool" >/dev/null || fail "$tool is not on PATH"
done
# In compute/, where rustup picks the toolchain rust-toolchain.toml pins.
if command -v rustup >/dev/null &&
  ! (cd "$here/.." && rustup target list --installed) | grep -x x86_64-unknown-linux-musl >/dev/null; then
  log "adding the x86_64-unknown-linux-musl target"
  (cd "$here/.." && rustup target add x86_64-unknown-linux-musl)
fi

log "compute-guest"
(cd "$here/.." && cargo build --release --target x86_64-unknown-linux-musl -p compute-guest)
target=${CARGO_TARGET_DIR:-$here/../target}
install -m 0755 "$target/x86_64-unknown-linux-musl/release/compute-guest" "$OUT/compute-guest"
strip "$OUT/compute-guest"

if [ "$(cat "$OUT/VERSIONS" 2>/dev/null)" = "$versions" ] && [ -x "$OUT/envd" ] && [ -x "$OUT/bash" ]; then
  log "envd and bash are already at their pins"
  ls -l "$OUT"
  exit 0
fi
rm -f "$OUT/VERSIONS"
command -v musl-gcc >/dev/null || fail "musl-gcc is not on PATH (Debian and Ubuntu: musl-tools)"

[ -x /usr/local/go/bin/go ] && PATH=$PATH:/usr/local/go/bin
go_new_enough() {
  local have
  have=$(go env GOVERSION 2>/dev/null) || return 1
  [ "$(printf '%s\n' "go$GO_VERSION" "$have" | sort -V | head -1)" = "go$GO_VERSION" ]
}
if ! go_new_enough; then
  if [ ! -x "$TOOLS/go-$GO_VERSION/bin/go" ]; then
    log "fetching Go $GO_VERSION"
    mkdir -p "$TOOLS"
    go_tar=$(fetch "go$GO_VERSION.linux-amd64.tar.gz" "$GO_SHA256" \
      "https://go.dev/dl/go$GO_VERSION.linux-amd64.tar.gz" \
      "https://dl.google.com/go/go$GO_VERSION.linux-amd64.tar.gz")
    rm -rf "$TOOLS/go-$GO_VERSION.part" && mkdir "$TOOLS/go-$GO_VERSION.part"
    tar -xzf "$go_tar" -C "$TOOLS/go-$GO_VERSION.part" --strip-components=1
    mv "$TOOLS/go-$GO_VERSION.part" "$TOOLS/go-$GO_VERSION"
  fi
  PATH=$TOOLS/go-$GO_VERSION/bin:$PATH
fi

log "envd $ENVD_VERSION at ${ENVD_COMMIT:0:12}"
src=${ENVD_SRC:-}
if [ -z "$src" ]; then
  src=$work/runtime
  git init -q "$src"
  git -C "$src" fetch -q --depth 1 "$ENVD_REPO" "$ENVD_COMMIT"
  git -C "$src" checkout -q FETCH_HEAD
fi
if [ -d "$src/.git" ] && [ "$(git -C "$src" rev-parse HEAD)" != "$ENVD_COMMIT" ]; then
  echo "ENVD_SRC is not at $ENVD_COMMIT" >&2
  exit 1
fi
(cd "$src/packages/envd" && CGO_ENABLED=0 go build -trimpath \
  -ldflags "-s -w -buildid= -X=main.commitSHA=${ENVD_COMMIT:0:7}" -o "$OUT/envd" .)
version=$("$OUT/envd" -version)
if [ "$version" != "$ENVD_VERSION" ]; then
  echo "envd says it is $version, not $ENVD_VERSION" >&2
  exit 1
fi

log "bash $BASH_VERSION_PINNED"
bash_tar=$(fetch "bash-$BASH_VERSION_PINNED.tar.gz" "$BASH_SHA256" \
  "https://ftp.gnu.org/gnu/bash/bash-$BASH_VERSION_PINNED.tar.gz" \
  "https://ftpmirror.gnu.org/bash/bash-$BASH_VERSION_PINNED.tar.gz" \
  "https://mirrors.kernel.org/gnu/bash/bash-$BASH_VERSION_PINNED.tar.gz")
tar -xzf "$bash_tar" -C "$work"
(cd "$work/bash-$BASH_VERSION_PINNED" &&
  CC=musl-gcc CFLAGS="-Os" ./configure -q --enable-static-link --without-bash-malloc \
    --disable-nls >/dev/null &&
  make -s -j"$(nproc)" >/dev/null 2>&1)
install -m 0755 "$work/bash-$BASH_VERSION_PINNED/bash" "$OUT/bash"
strip "$OUT/bash"

echo "$versions" >"$OUT/VERSIONS"
ls -l "$OUT"
log "done"
