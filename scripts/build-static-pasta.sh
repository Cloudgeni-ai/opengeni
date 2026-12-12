#!/usr/bin/env bash
# Builds the static musl pasta executables the Opengeni agent ships for Linux.
#
# Managed Linux browsers run in their own network namespace, bridged to the
# machine by pasta (passt's userspace network stack; see
# packages/browserd/src/browser-network-isolation.ts). Most machines have no
# pasta installed, and a stock pasta forwards each loopback port on both
# address families, so Opengeni builds its own: the checksum-pinned passt
# source release plus the patches in agent/vendor/pasta/patches, linked
# statically against the musl libc of a checksum-pinned zig toolchain. The
# inputs are pinned and zig is hermetic, so every run on an x86_64 Linux host
# gives the same bytes; anyone can rebuild them and compare the result with
# agent/vendor/pasta/SHA256SUMS.
#
#   scripts/build-static-pasta.sh <out-dir>
#   scripts/build-static-pasta.sh --check
#
# Writes <out-dir>/pasta-<version>-<arch>-linux-musl for x86_64 and aarch64.
# `--check` builds into a temporary directory instead and fails unless both
# executables equal the committed ones in agent/vendor/pasta/. Needs bash,
# curl, tar, xz, make, patch and sha256sum. OPENGENI_SHELL_TOOLS_CACHE, when
# set, is a directory of downloads keyed by SHA-256 (as for
# scripts/fetch-shell-tools.ts).
set -euo pipefail

PASST_VERSION=2026_12_04.a39d958
PASST_SOURCE_URL="https://passt.top/passt/snapshot/passt-$PASST_VERSION.tar.xz"
PASST_SOURCE_SHA256=664e4c8dc7fddf7acc250685eeb39ab0fc4c9d4e3ea2ab135ec226f5d0864a50
ZIG_VERSION=0.16.0
ZIG_URL="https://ziglang.org/download/$ZIG_VERSION/zig-x86_64-linux-$ZIG_VERSION.tar.xz"
ZIG_SHA256=70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00
ARCHES="x86_64 aarch64"

log() { printf 'build-static-pasta: %s\n' "$*" >&2; }

if [ "$#" -ne 1 ]; then
  log "usage: $0 <out-dir> | --check"
  exit 2
fi
if [ "$(uname -s)-$(uname -m)" != "Linux-x86_64" ]; then
  # passt bakes the build host's page size into the executable, so one host
  # type keeps the output identical (4096 bytes, as distribution builds use).
  log "run this on an x86_64 Linux host (for example a linux/amd64 container)"
  exit 2
fi
if [ "$(getconf PAGE_SIZE)" != 4096 ]; then
  log "run this on a host with 4096-byte pages"
  exit 2
fi
VENDOR_ROOT="$(cd "$(dirname "$0")/../agent/vendor/pasta" && pwd)"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
if [ "$1" = --check ]; then
  VENDOR_DIR="$VENDOR_ROOT"
  OUT_DIR="$WORK_DIR/out"
  mkdir "$OUT_DIR"
else
  VENDOR_DIR=""
  mkdir -p "$1"
  OUT_DIR="$(cd "$1" && pwd)"
fi

# fetch <url> <sha256> <file>: a verified download, reused from the cache.
fetch() {
  local cached=""
  if [ -n "${OPENGENI_SHELL_TOOLS_CACHE:-}" ]; then
    cached="$OPENGENI_SHELL_TOOLS_CACHE/$2"
    if [ -f "$cached" ] && printf '%s  %s\n' "$2" "$cached" | sha256sum -c --status; then
      cp "$cached" "$3"
      return
    fi
  fi
  curl -fsSL --retry 3 -o "$3" "$1"
  if ! printf '%s  %s\n' "$2" "$3" | sha256sum -c --status; then
    log "$1 does not match its pinned SHA-256"
    exit 1
  fi
  if [ -n "$cached" ]; then
    mkdir -p "$OPENGENI_SHELL_TOOLS_CACHE"
    cp "$3" "$cached"
  fi
}

fetch "$ZIG_URL" "$ZIG_SHA256" "$WORK_DIR/zig.tar.xz"
fetch "$PASST_SOURCE_URL" "$PASST_SOURCE_SHA256" "$WORK_DIR/passt.tar.xz"
mkdir "$WORK_DIR/zig"
tar -xJf "$WORK_DIR/zig.tar.xz" -C "$WORK_DIR/zig" --strip-components=1
export PATH="$WORK_DIR/zig:$PATH"
export ZIG_GLOBAL_CACHE_DIR="$WORK_DIR/zig-cache" ZIG_LOCAL_CACHE_DIR="$WORK_DIR/zig-cache"
export SOURCE_DATE_EPOCH=0 LC_ALL=C TZ=UTC

for arch in $ARCHES; do
  log "building pasta $PASST_VERSION for $arch-linux-musl"
  # A fresh source tree for each architecture: the generated seccomp filter
  # names the target architecture, and a filter left from another one would
  # make pasta kill itself on its first system call.
  rm -rf "$WORK_DIR/src"
  mkdir "$WORK_DIR/src"
  tar -xJf "$WORK_DIR/passt.tar.xz" -C "$WORK_DIR/src"
  (
    cd "$WORK_DIR/src/passt-$PASST_VERSION"
    for change in "$VENDOR_ROOT"/patches/*.patch; do
      patch -p1 --no-backup-if-mismatch --quiet <"$change"
    done
    # -fno-strict-aliasing: passt's checksum code asks gcc for it with an
    # optimize attribute, which clang ignores. The __builtin_cpu_supports
    # define leaves out the x86_64 AVX2 re-exec, which needs a libgcc symbol
    # zig doesn't provide; there is no AVX2 executable to re-exec anyway.
    make passt \
      CC="zig cc -target $arch-linux-musl" VERSION="$PASST_VERSION" \
      CFLAGS="-g0 -fno-strict-aliasing '-D__builtin_cpu_supports(x)=0'" \
      LDFLAGS="-static -s" >/dev/null
    if ! grep -q "AUDIT_ARCH_$(printf '%s' "$arch" | tr '[:lower:]' '[:upper:]')" seccomp.h; then
      log "the seccomp filter does not name $arch"
      exit 1
    fi
  )
  cp "$WORK_DIR/src/passt-$PASST_VERSION/passt" "$OUT_DIR/pasta-$PASST_VERSION-$arch-linux-musl"
done

( cd "$OUT_DIR" && sha256sum pasta-"$PASST_VERSION"-*-linux-musl )
if [ -n "$VENDOR_DIR" ]; then
  for arch in $ARCHES; do
    name="pasta-$PASST_VERSION-$arch-linux-musl"
    if ! cmp -s "$OUT_DIR/$name" "$VENDOR_DIR/$name"; then
      log "$name differs from agent/vendor/pasta/$name"
      exit 1
    fi
  done
  log "the committed executables are exactly what this script builds"
fi
