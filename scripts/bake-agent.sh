#!/usr/bin/env bash
# bake-agent.sh — compile, sign, and stage the opengeni-agent binaries the API
# image serves from /agent/* (the "agent ships inside the control-plane"
# decision; agent-distribution).
#
#   scripts/bake-agent.sh [build]   compile and checksum every target, unsigned
#   scripts/bake-agent.sh sign      sign what `build` staged
#   scripts/bake-agent.sh inputs    print the digest of everything the binaries
#                                   are built from (`inputs --paths` lists the
#                                   source paths it covers); installs the
#                                   workspace's dependencies when missing
#
# Run both as CI STEPS in the deployed-env API image build
# (release-candidate.yml, ci.yml, and operator-controlled per-SHA builds)
# BEFORE `docker build`: first install the pinned tools
# (scripts/install-agent-build-tools.sh zigbuild rsign) and `build`, both
# without the signing key, then `sign` in a step of its own that alone
# receives the key. ci.yml runs `build` per target in its key-less
# api-agent-bake job before release approval, and `sign` in the approved
# api-image job after verifying each bake's digest.
# It builds both complete Linux target cohorts with one exact input identity:
# a portable musl agent embedding browserd, the pinned browser driver, and the
# native computer helper. Only the agent is baked: it carries both helpers, so
# standalone copies beside it would only double the API image (about 238 MB for
# both targets). The agent receives its checksum and signature in
# agent/install/baked/ before the Dockerfile's existing `COPY . .`.
#
# WHY an input digest instead of the commit: the agent is about 85% of what a
# new API image adds, yet most commits change nothing it is built from. The
# bake's identity (OPENGENI_RUNTIME_BUILD_ID, which the agent and its embedded
# browserd compare when they start) is the `inputs` digest: the tracked source
# paths below by content, browserd as Bun bundles it, the toolchain that
# actually compiles them (rustc and Cargo as selected inside agent/, Bun) and
# any compile-affecting environment.
# When OGE_BAKE_REUSE_DIR holds an earlier bake of the same digest, signed by
# the release key, `build` stages that bake's exact bytes instead of compiling,
# so the API image's agent layer stays byte-identical. Anything that changes
# an input changes the digest and compiles a new agent.
#
# WHY a pre-build CI step (not the Dockerfile): the minisign signing key
# (OPENGENI_AGENT_MINISIGN_KEY) must never enter the Docker build layers. Signing
# here keeps the key in the CI step's masked env only; the build context receives
# already-signed, public artifacts.
#
# WHY a separate signing mode: the build fetches and runs third-party tooling
# (cargo-zigbuild, zig, Bun, every crate build script). None of it may run
# while the key is in the environment or on disk, so `build` refuses a key,
# and `sign` runs only the pinned rsign over artifacts that are already built.
#
#   OPENGENI_AGENT_MINISIGN_KEY   the minisign secret key body (same key the
#                                 install scripts pin), for `sign` only; `build`
#                                 refuses to run with it set. When ABSENT, `sign`
#                                 exits non-zero unless OGE_BAKE_ALLOW_UNSIGNED=1
#                                 (so a key-less bake fails loud rather than
#                                 baking an unverifiable binary). An un-baked
#                                 asset just falls through to the GitHub-Releases
#                                 redirect at serve time.
#   OGE_BAKE_TARGETS              space-separated cargo target triples to bake.
#                                 Default: the two Linux musl triples install.sh
#                                 resolves for Linux x86_64/aarch64. `sign` must
#                                 get the same targets as `build`.
#   OGE_BAKE_ALLOW_UNSIGNED=1     let `sign` leave a checksum-only (unsigned) bake.
#   OGE_BAKE_REUSE_DIR            optional; <dir>/<target>/ may hold an earlier
#                                 signed bake (agent, .sha256, .minisig). It is
#                                 reused only when its checksum matches, its
#                                 signature verifies against the pinned release
#                                 key and the binary carries this bake's input
#                                 digest; otherwise the target is compiled.
#   OPENGENI_RUNTIME_BUILD_ID     derived by `build` from the input digest; a
#                                 different preset value is refused.
#
# Mirrors agent-release.yml's coherent Linux build: glibc helpers embedded in a
# static musl parent via cargo-zigbuild, signed
# with rsign2 (pure-Rust minisign). Both tools are pure-Rust so the runner needs no
# system minisign / musl-gcc. Their exact versions live in
# scripts/install-agent-build-tools.sh.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BAKED_DIR="$REPO_ROOT/agent/install/baked"
AGENT_DIR="$REPO_ROOT/agent"
TOOLS="$REPO_ROOT/scripts/install-agent-build-tools.sh"
# Baked (served) components. browserd and computer-native are built only to be
# embedded in the agent.
COMPONENTS="opengeni-agent"

# The tracked paths that count by content, kept deliberately broad:
#   agent/                  the Rust workspace, its lockfile, vendored crates,
#                           toolchain file, Cargo config and build scripts
#   shell-tools manifest    the pinned rg and jq and their notices
#   scripts and docker/     this script, the tool pins, the fetch and
#                           root-distrust steps it runs
#   root files              Bun's version and compiler config
AGENT_INPUT_PATHS=(
  agent
  packages/runtime/src/sandbox/shell-tools-manifest.ts
  packages/runtime/src/sandbox/shell-tools-THIRD-PARTY-NOTICES.txt
  scripts/bake-agent.sh
  scripts/install-agent-build-tools.sh
  scripts/fetch-shell-tools.ts
  docker/distrust-embedded-roots.ts
  docker/distrusted-roots.pem
  bunfig.toml
  .bun-version
  tsconfig.base.json
)
# The tracked paths browserd is bundled from. They count only through the
# bundle: most commits to the shared packages, the lockfile and the patches
# leave browserd's program as it was, and counting them by content rebuilt and
# re-shipped the same agent (scripts/verify-baked-agent.test.ts checks Bun's own
# list of bundled files against these paths).
BROWSERD_ENTRY=packages/browserd/src/main.ts
BROWSERD_SOURCE_PATHS=(
  packages/browserd
  packages/contracts
  packages/interaction
  package.json
  bun.lock
  patches
)
# Environment variables that can change what Cargo, rustc, the C toolchain or
# Bun produce. Their values join the digest.
BUILD_ENV_PATTERN='^(RUSTFLAGS|RUSTDOCFLAGS|RUSTC|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTC_BOOTSTRAP|RUSTUP_TOOLCHAIN|CARGO_ENCODED_RUSTFLAGS|CARGO_BUILD_[A-Z0-9_]+|CARGO_PROFILE_[A-Z0-9_]+|CARGO_TARGET_[A-Z0-9_]+|CARGO_ZIGBUILD_[A-Z0-9_]+|CARGO_UNSTABLE_[A-Z0-9_]+|CC|CXX|AR|CFLAGS|CXXFLAGS|LDFLAGS|(CC|CXX|AR|CFLAGS|CXXFLAGS)_[A-Za-z0-9_]+|ZIG_[A-Z0-9_]+|NODE_ENV|OPENGENI_EMBEDDED_[A-Z0-9_]+)='

TARGETS="${OGE_BAKE_TARGETS:-x86_64-unknown-linux-musl aarch64-unknown-linux-musl}"
MODE="${1:-build}"

log() { printf '%s\n' "bake-agent: $*" >&2; }

sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

check_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c --status "$1"
  else
    shasum -a 256 -c --status "$1"
  fi
}

sha256_of_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | cut -d' ' -f1
  else
    shasum -a 256 | cut -d' ' -f1
  fi
}

# ---------------------------------------------------------------------------
# inputs: the digest of everything the binaries are built from.
# ---------------------------------------------------------------------------
# browserd's program: every file Bun bundles from its entry point, with the
# installed dependencies, before the build identity goes in. A bundle for
# plain `bun` keeps every platform's branches, so one digest covers all targets.
browserd_bundle_digest() {
  local bundle status=0
  if [ ! -d "$REPO_ROOT/node_modules" ]; then
    (cd "$REPO_ROOT" && bun install --frozen-lockfile) >&2 || return 1
  fi
  bundle="$(mktemp -d)" || return 1
  (cd "$REPO_ROOT" && bun build --target=bun "$BROWSERD_ENTRY" --outdir "$bundle") >&2 \
    && [ -s "$bundle/main.js" ] \
    && (cd "$bundle" && find . -type f | LC_ALL=C sort | while IFS= read -r file; do
      printf '%s %s\n' "$(sha256_of_stdin < "$file")" "$file"
    done) || status=1
  rm -rf "$bundle"
  return "$status"
}

input_digest() {
  # Uncommitted or untracked changes would compile into a binary the digest
  # does not describe. Every step checks its own status: this runs inside a
  # command substitution, where `set -e` does not apply.
  local changes
  changes="$(git -C "$REPO_ROOT" status --porcelain=v1 --untracked-files=all -- "${AGENT_INPUT_PATHS[@]}" "${BROWSERD_SOURCE_PATHS[@]}")" || return 1
  if [ -n "$changes" ]; then
    log "the agent's inputs have uncommitted changes; commit them before baking:"
    printf '%s\n' "$changes" >&2
    return 1
  fi
  local tree browserd rustc cargo bun environment
  tree="$(git -C "$REPO_ROOT" ls-tree -r --full-tree HEAD -- "${AGENT_INPUT_PATHS[@]}")" || return 1
  [ -n "$tree" ] || return 1
  browserd="$(browserd_bundle_digest)" || { log "could not bundle browserd"; return 1; }
  # The toolchain agent/rust-toolchain.toml selects, as Cargo will use it.
  rustc="$(cd "$AGENT_DIR" && rustc -Vv)" || return 1
  cargo="$(cd "$AGENT_DIR" && cargo -V)" || return 1
  bun="$(cd "$REPO_ROOT" && bun --revision)" || return 1
  [ -n "$rustc" ] && [ -n "$cargo" ] && [ -n "$bun" ] || return 1
  environment="$(env | LC_ALL=C sort | grep -E "$BUILD_ENV_PATTERN" || true)"
  printf 'opengeni-agent-bake-inputs v2\n%s\n%s\n%s\n%s\nbun %s\n%s\n' \
    "$tree" "$browserd" "$rustc" "$cargo" "$bun" "$environment" | sha256_of_stdin
}

# ---------------------------------------------------------------------------
# sign: sign the staged cohort with the pinned rsign, and run nothing else.
# ---------------------------------------------------------------------------
sign() {
  # Keep the key out of every child's environment; rsign reads it from a file
  # that exists only for the signing loop.
  local key="${OPENGENI_AGENT_MINISIGN_KEY:-}"
  unset OPENGENI_AGENT_MINISIGN_KEY
  if [ -z "$key" ]; then
    log "WARNING: OPENGENI_AGENT_MINISIGN_KEY is absent — binaries stay checksum-only (UNSIGNED)."
    if [ "${OGE_BAKE_ALLOW_UNSIGNED:-0}" != "1" ]; then
      log "ERROR: refusing to leave unsigned binaries. Set OPENGENI_AGENT_MINISIGN_KEY, or OGE_BAKE_ALLOW_UNSIGNED=1 to override."
      exit 1
    fi
    return
  fi
  "$TOOLS" --check rsign
  # Sign exactly the complete cohort `build` checksummed, nothing partial.
  for target in $TARGETS; do
    for component in $COMPONENTS; do
      asset="$component-$target"
      test -s "$BAKED_DIR/$asset" || { log "$asset was not built; run \`$0 build\` first"; exit 1; }
      ( cd "$BAKED_DIR" && check_sha256 "$asset.sha256" ) \
        || { log "$asset does not match its checksum"; exit 1; }
    done
  done
  STAGE_DIR="$(mktemp -d)"
  trap 'rm -rf "$STAGE_DIR"' EXIT
  KEY_FILE="$STAGE_DIR/signing-key"
  (umask 077 && printf '%s' "$key" > "$KEY_FILE")
  key=""
  for target in $TARGETS; do
    for component in $COMPONENTS; do
      asset="$component-$target"
      rsign sign -W -s "$KEY_FILE" -x "$STAGE_DIR/$asset.minisig" "$BAKED_DIR/$asset"
      test -s "$STAGE_DIR/$asset.minisig"
    done
  done
  rm -f "$KEY_FILE"
  # Signatures enter the image input directory only once every one exists.
  for target in $TARGETS; do
    for component in $COMPONENTS; do
      cp "$STAGE_DIR/$component-$target.minisig" "$BAKED_DIR/"
    done
  done
  log "signed into $BAKED_DIR:"
  ls -l "$BAKED_DIR" >&2
}

case "$MODE" in
  build) ;;
  sign)
    sign
    exit 0
    ;;
  inputs)
    if [ "${2:-}" = "--paths" ]; then
      printf '%s\n' "${AGENT_INPUT_PATHS[@]}" "${BROWSERD_SOURCE_PATHS[@]}"
      exit 0
    fi
    input_digest
    exit 0
    ;;
  *)
    log "usage: $0 [build|sign|inputs [--paths]]"
    exit 2
    ;;
esac

# ---------------------------------------------------------------------------
# build: compile and checksum every target, never with the key present.
# ---------------------------------------------------------------------------
if [ -n "${OPENGENI_AGENT_MINISIGN_KEY:-}" ]; then
  log "ERROR: OPENGENI_AGENT_MINISIGN_KEY must not be present while building; give it only to \`$0 sign\`."
  exit 1
fi

# A distributable canary is one exact-input runtime, never a development agent
# that discovers independently downloaded companions beside itself.
RUNTIME_BUILD_ID="$(input_digest)"
if [[ ! "$RUNTIME_BUILD_ID" =~ ^[a-f0-9]{64}$ ]]; then
  log "could not derive the agent's input digest"
  exit 1
fi
if [ -n "${OPENGENI_RUNTIME_BUILD_ID:-}" ] && [ "$OPENGENI_RUNTIME_BUILD_ID" != "$RUNTIME_BUILD_ID" ]; then
  log "OPENGENI_RUNTIME_BUILD_ID is derived from the agent's inputs ($RUNTIME_BUILD_ID); unset the preset $OPENGENI_RUNTIME_BUILD_ID"
  exit 1
fi
export OPENGENI_RUNTIME_BUILD_ID="$RUNTIME_BUILD_ID"
log "agent input digest $RUNTIME_BUILD_ID"

mkdir -p "$BAKED_DIR"
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT

# Reuse an earlier bake of exactly these inputs where one is offered and
# proves itself; compile every other target.
REUSE_DIR="${OGE_BAKE_REUSE_DIR:-}"
COMPILE_TARGETS=""
for target in $TARGETS; do
  asset="opengeni-agent-$target"
  if [ -n "$REUSE_DIR" ] && [ -e "$REUSE_DIR/$target/$asset" ]; then
    # Verify the copy that is staged, not the offered original.
    offered="$STAGE_DIR/offered-$target"
    mkdir "$offered"
    if cp "$REUSE_DIR/$target/$asset" "$REUSE_DIR/$target/$asset.sha256" \
      "$REUSE_DIR/$target/$asset.minisig" "$offered/" 2>/dev/null \
      && (cd "$REPO_ROOT" && bun scripts/verify-baked-agent.ts "$offered" "$asset" "$RUNTIME_BUILD_ID"); then
      mv "$offered/$asset" "$offered/$asset.sha256" "$STAGE_DIR/"
      chmod 0755 "$STAGE_DIR/$asset"
      log "reusing the signed $target bake of these inputs"
      continue
    fi
    log "the offered $target bake does not prove itself; compiling instead"
  fi
  COMPILE_TARGETS="$COMPILE_TARGETS $target"
done

if [ -n "$COMPILE_TARGETS" ]; then
  # --- Toolchain: cargo-zigbuild gives a robust static musl cross-link with no
  # system musl-gcc (the agent-release.yml pattern). It needs BOTH its own binary
  # AND a `zig` compiler (the `ziglang` wheel), which cache differently; the
  # installer checks each exact version on its own, so a cached cargo-zigbuild
  # can never mask a missing or different zig. Idempotent.
  "$TOOLS" zigbuild

  # The pinned rg and jq each agent embeds and appends to its commands' PATH
  # (agent/crates/opengeni-agent/build.rs). Verified against the manifest.
  SHELL_TOOLS_DIR="$STAGE_DIR/shell-tools"
  SHELL_TOOLS_MARKER='Third-party notices for the shell tools Opengeni ships'
  shell_tools_targets=()
  for target in $COMPILE_TARGETS; do shell_tools_targets+=(--target "$target"); done
  (
    cd "$REPO_ROOT"
    bun scripts/fetch-shell-tools.ts --out "$SHELL_TOOLS_DIR" "${shell_tools_targets[@]}"
  )
fi

for target in $COMPILE_TARGETS; do
  case "$target" in
    x86_64-unknown-linux-musl) bun_target=bun-linux-x64 ;;
    aarch64-unknown-linux-musl) bun_target=bun-linux-arm64 ;;
    *) log "unsupported canary interaction target $target"; exit 1 ;;
  esac
  browserd="$STAGE_DIR/opengeni-browserd-$target"
  computer_native="$STAGE_DIR/opengeni-computer-native-$target"
  log "building the complete $target interaction runtime"
  (
    cd "$REPO_ROOT"
    # Helpers use host-native glibc; the parent agent remains portable musl.
    bun build --compile --target="$bun_target" packages/browserd/src/main.ts \
      --define "process.env.OPENGENI_RUNTIME_BUILD_ID=\"$RUNTIME_BUILD_ID\"" \
      --outfile "$browserd"
    # The compiled runtime carries Bun's own root list (see #5314).
    bun docker/distrust-embedded-roots.ts docker/distrusted-roots.pem "$browserd"
    bun docker/distrust-embedded-roots.ts --check docker/distrusted-roots.pem "$browserd"
  )
  test -s "$browserd"
  interp="$(readelf -l "$browserd" | sed -n 's/.*program interpreter: \(.*\)]/\1/p')"
  case "$target:$interp" in
    x86_64-unknown-linux-musl:/lib64/ld-linux-x86-64.so.2|aarch64-unknown-linux-musl:/lib/ld-linux-aarch64.so.1) ;;
    *) log "browserd must use the native glibc dynamic linker"; exit 1 ;;
  esac
  if readelf -d "$browserd" | grep -F 'libc.musl'; then
    log "browserd must not link musl libc"; exit 1
  fi
  # computer-native loads the session's libpipewire at runtime for GNOME
  # Wayland screen capture, which a static musl binary cannot do.
  native_target="${target%-musl}-gnu"
  (
    cd "$AGENT_DIR"
    rustup target add "$target" "$native_target"
    cargo zigbuild --locked --release --target "$native_target.2.28" -p opengeni-computer-native
  )
  cp "$AGENT_DIR/target/$native_target/release/opengeni-computer-native" "$computer_native"
  test -s "$computer_native"
  interp="$(readelf -l "$computer_native" | sed -n 's/.*program interpreter: \(.*\)]/\1/p')"
  case "$target:$interp" in
    x86_64-unknown-linux-musl:/lib64/ld-linux-x86-64.so.2|aarch64-unknown-linux-musl:/lib/ld-linux-aarch64.so.1) ;;
    *) log "computer-native must use the native glibc dynamic linker"; exit 1 ;;
  esac
  (
    cd "$AGENT_DIR"
    OPENGENI_EMBEDDED_BROWSERD="$browserd" \
    OPENGENI_EMBEDDED_COMPUTER_NATIVE="$computer_native" \
    OPENGENI_EMBEDDED_SHELL_TOOLS="$SHELL_TOOLS_DIR" \
      cargo zigbuild --locked --release --target "$target" -p opengeni-agent
  )
  cp "$AGENT_DIR/target/$target/release/opengeni-agent" "$STAGE_DIR/opengeni-agent-$target"
  # The embedded notices travel only with the embedded tools.
  if ! grep -aqF "$SHELL_TOOLS_MARKER" "$STAGE_DIR/opengeni-agent-$target"; then
    log "the $target agent does not carry the pinned rg and jq"; exit 1
  fi
  for component in $COMPONENTS; do
    asset="$component-$target"
    test -s "$STAGE_DIR/$asset"
    chmod 0755 "$STAGE_DIR/$asset"
    ( cd "$STAGE_DIR" && sha256_of_file "$asset" > "$asset.sha256" )
  done
done

# Nothing enters the image input directory until every requested target is
# built. A signature from an earlier bake never outlives its binary.
for target in $TARGETS; do
  # Standalone helpers from older bakes are never served for a baked target;
  # keep them out of the image input on reused checkouts.
  rm -f "$BAKED_DIR/opengeni-browserd-$target" "$BAKED_DIR/opengeni-browserd-$target.sha256" \
    "$BAKED_DIR/opengeni-browserd-$target.minisig" \
    "$BAKED_DIR/opengeni-computer-native-$target" \
    "$BAKED_DIR/opengeni-computer-native-$target.sha256" \
    "$BAKED_DIR/opengeni-computer-native-$target.minisig"
  for component in $COMPONENTS; do
    asset="$component-$target"
    rm -f "$BAKED_DIR/$asset.minisig"
    cp "$STAGE_DIR/$asset" "$STAGE_DIR/$asset.sha256" "$BAKED_DIR/"
  done
done

log "baked into $BAKED_DIR (unsigned until \`$0 sign\`):"
ls -l "$BAKED_DIR" >&2
