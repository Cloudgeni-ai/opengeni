#!/bin/sh
# shellcheck shell=sh
#
# Opengeni Runner installer — Linux + macOS, STRICT POSIX sh.
# =============================================================================
#
#   curl -fsSL https://app.opengeni.ai/install.sh | sh
#
# READ THIS BEFORE PIPING IT TO A SHELL. This script downloads the
# `opengeni-agent` binary for your OS/arch, VERIFIES it two independent ways
# (a minisign signature against a public key PINNED in this script's body, AND
# a sha256 checksum), installs it to a per-user path, connects the requested
# workspace, and leaves the agent running as an ordinary per-user background
# service. It contains NO secrets. The pinned public key travels WITH this script,
# so a compromised CDN or mirror cannot serve a binary that verifies.
#
# Run model: the normal install uses `opengeni-agent start` so the machine stays
# online across logouts and reboots. `opengeni-agent run` is the explicit
# foreground mode. Re-running a same-version installer adds the new connection
# without interrupting existing links or commands; a real upgrade restarts once.
# Re-running it without a connection restarts an agent already running from the
# replaced binary (service or hand-started) and starts none that was not.
#
# Environment overrides (all optional):
#   OPENGENI_INSTALL_BASE_URL  Release asset base URL. Default:
#                              https://app.opengeni.ai. Point this at a local
#                              mock release dir (file:// or http://localhost)
#                              to test the verify flow offline.
#   OPENGENI_AGENT_VERSION     Pin a version (e.g. 1.2.3). Default: "latest",
#                              which resolves the immutable per-version path the
#                              edge advertises. The direct GitHub-Releases asset
#                              URL is the documented fallback (see below).
#   OPENGENI_MINISIGN_BOOTSTRAP_BASE_URL  Optional mirror of the pinned minisign
#                              0.11 archives, for hosts without a capable verifier.
#                              Archive SHA-256 pins cannot be overridden.
#   OPENGENI_ALLOW_DOWNGRADE=1 Explicitly allow an older verified agent to replace
#                              a newer installed one. By default, installers from
#                              lagging deployments cannot downgrade a shared agent.
#   OPENGENI_INSTALL_DIR       Install dir. Default: ~/.local/bin (no sudo).
#   OPENGENI_SYSTEM=1          Install to /usr/local/bin (needs sudo/root).
#   OPENGENI_ENROLL_TOKEN      Non-interactive connection token (CI/automation/fleet):
#                              the script runs `connect --token <tok>
#                              --non-interactive` itself — the token IS the
#                              requested grant. It adds or refreshes only that
#                              deployment/workspace connection and needs NO
#                              device-approve step. The workspace is
#                              encoded in the token; OPENGENI_WORKSPACE_ID is not
#                              needed on this path.
#   OPENGENI_NO_SERVICE=1      Save the connection without installing/starting a
#                              background service (use `opengeni-agent run`).
#   OPENGENI_API_URL           Control-plane API base URL for connection. Carried
#                              into both non-interactive and device-flow `connect`
#                              calls (the agent also reads it via clap). A script
#                              served by a deployment defaults this to that same
#                              origin; the committed managed-cloud default is
#                              https://app.opengeni.ai.
#   OPENGENI_WORKSPACE_ID      The workspace (UUID) an INTERACTIVE device-flow
#                              connection binds to (the approver must hold a grant
#                              in it). Honored by the agent's `connect`/`run`
#                              via clap ($OPENGENI_WORKSPACE_ID); the one-liner
#                              from the Machines page sets it so no UUID is typed.
#                              Not used on the OPENGENI_ENROLL_TOKEN path.
#   OPENGENI_INSTALL_REPLACE_APP=1  macOS local-build fallback only. Force-replace
#                              an existing non-ad-hoc app with a locally assembled
#                              bundle. A verified prebuilt release app from the
#                              stable Opengeni signing identity updates normally;
#                              retaining it would also retain stale helpers.
#
# macOS install shape. On macOS the verified binary is installed INSIDE an app
# bundle at "$HOME/Applications/OpenGeni Agent.app" (a STABLE CFBundleIdentifier,
# ai.opengeni.agent) and ~/.local/bin/opengeni-agent is a SYMLINK into that bundle
# — one code-signing identity for both the CLI and the background app. macOS TCC
# (Screen Recording / Accessibility) grants attach to that identity + bundle id, so
# the agent's screen/computer-use features work from either entry point. The two
# system permission prompts fire at `opengeni-agent connect`, not on first use.
#
# Immutable-per-version + GH-Releases fallback. The edge serves the latest
# release at $BASE/install.sh and immutable copies at $BASE/v/<ver>/install.sh.
# Assets resolve to $BASE/agent/<ver>/<asset> (immutable per version). If the
# edge is down, the SAME assets are mirrored on the GitHub Release:
#   https://github.com/Cloudgeni-ai/opengeni/releases/download/agent-v<ver>/<asset>
# point OPENGENI_INSTALL_BASE_URL there (with OPENGENI_AGENT_VERSION pinned) to
# install straight from GitHub Releases — the verify is identical.
#
# Exit codes (so a CI harness can assert on the failure mode):
#   0  success           3  download failed
#   2  usage/bad env     4  checksum mismatch
#   5  signature verify failed   6  no usable verify tool/bootstrap available
#   7  unsupported OS/arch
#   8  the downloaded agent cannot run on this machine (an installed agent is kept)
#   9  the machine could not be connected
# =============================================================================

set -eu

# --- The PINNED minisign public key (base64 line of opengeni-agent-minisign.pub).
# This is the SECOND line of agent/install/opengeni-agent-minisign.pub. It is the
# trust root: a binary is rejected unless its .minisig verifies against THIS key.
# Rotating the release key means shipping a new install script (audited) — by
# design.
OPENGENI_MINISIGN_PUBKEY='RWSaqgF1EVFuci7hXvDJO7cBh2xf2k0XKhCpvl23aWKG+nMAGfZ6D2Pn'

# --- Defaults / config -------------------------------------------------------
# Default release-asset base URL. A DEPLOYED control plane REWRITES the next line
# at serve time to its OWN origin, so `curl <control-plane>/install.sh | sh` pulls
# the per-SHA agent baked into that exact deployment (zero version drift, and no
# dependency on the public CDN — a private/air-gapped control plane may not even
# resolve it). The committed default is the public archive, for a from-source or
# standalone install. The OPENGENI_INSTALL_BASE_URL env override always wins.
# Keep this line's shape stable: apps/api/src/routes/install.ts rewrites it by
# exact match (DEFAULT_BASE_REWRITES).
OPENGENI_INSTALL_DEFAULT_BASE_URL="https://app.opengeni.ai"
BASE_URL="${OPENGENI_INSTALL_BASE_URL:-$OPENGENI_INSTALL_DEFAULT_BASE_URL}"
VERSION="${OPENGENI_AGENT_VERSION:-latest}"
# Default connection origin. A deployed control plane rewrites this marker next
# to the asset marker above, so fetching its installer also pins enrollment to
# that exact deployment without requiring a caller-supplied environment variable.
# Keep the line shape stable for apps/api/src/routes/install.ts.
OPENGENI_API_DEFAULT_URL="https://app.opengeni.ai"
OPENGENI_API_URL="${OPENGENI_API_URL:-$OPENGENI_API_DEFAULT_URL}"

# --- macOS app-bundle identity (constants) -----------------------------------
# The bundle id is the STABLE anchor for macOS TCC (Screen Recording /
# Accessibility) grants: the OS keys a grant to the code-signing identity + bundle
# id, so this MUST NOT change across releases or the user re-approves every update.
# It matches the id the release workflow signs the notarized bundle with and the
# id the agent's enroll-time preflight prompts under.
OPENGENI_APP_BUNDLE_ID="ai.opengeni.agent"
# Keep the signed bundle archive/install path compatible; plist display names use Opengeni.
OPENGENI_APP_NAME="OpenGeni Agent"
# The optional prebuilt bundle asset the release serves once Apple secrets are set
# (a Developer-ID-signed + notarized .app zipped with its .app dir as the archive
# root). When unavailable, the installer assembles an ad-hoc bundle locally instead.
OPENGENI_APP_BUNDLE_ASSET="OpenGeni-Agent.app.zip"
# Branded macOS bundle icon. The control plane serves this committed resource
# directly for local/per-SHA installs; new immutable agent releases carry the
# same bytes for public-archive installs.
OPENGENI_APP_ICON_ASSET="OpenGeni-Agent.icns"
# Set to 1 only when this invocation replaces an existing agent executable with
# different verified bytes. Per-SHA control-plane builds can intentionally share
# one release semver, so version text alone cannot decide whether the running
# service must restart. Adding another workspace with identical bytes remains
# live and does not interrupt in-flight commands.
OPENGENI_AGENT_WAS_UPGRADED=0
# Invocation-local verifier state. Never accept an executable path or capability
# result from the environment. Bootstrapped tools live only in TMPDIR_OG.
OPENGENI_INSTALL_MINISIGN=""
OPENGENI_INSTALL_OPENSSL_READY=unknown

log()  { printf '%s\n' "opengeni-install: $*" >&2; }
err()  { printf '%s\n' "opengeni-install: ERROR: $*" >&2; }
die()  { err "$2"; exit "$1"; }

# Read the strict release version reported by one agent binary. Unknown/custom
# binaries are deliberately not ordered: the installer preserves its historical
# replace behavior when either side does not report `opengeni-agent X.Y.Z`.
agent_release_version() {
  _policy_bin="$1"
  [ -x "$_policy_bin" ] || return 1
  "$_policy_bin" --version 2>/dev/null | awk '
    NR == 1 && $1 == "opengeni-agent" && $2 ~ /^[0-9]+\.[0-9]+\.[0-9]+$/ {
      print $2
      found = 1
    }
    END { if (!found) exit 1 }
  '
}

# Success means $1 is a strictly newer X.Y.Z than $2.
release_version_gt() {
  awk -v installed="$1" -v candidate="$2" 'BEGIN {
    if (installed !~ /^[0-9]+\.[0-9]+\.[0-9]+$/ || candidate !~ /^[0-9]+\.[0-9]+\.[0-9]+$/) exit 2
    split(installed, a, ".")
    split(candidate, b, ".")
    for (i = 1; i <= 3; i++) {
      if ((a[i] + 0) > (b[i] + 0)) exit 0
      if ((a[i] + 0) < (b[i] + 0)) exit 1
    }
    exit 1
  }'
}

# Record a genuine installed-version transition. This is intentionally called by
# the parent shell after macOS bundle helpers return: command substitution runs
# those helpers in a subshell, so a flag assigned inside them would be lost.
mark_upgrade_if_changed() {
  _policy_old="$1"
  _policy_installed="$2"
  _policy_new="$(agent_release_version "$_policy_installed" 2>/dev/null || true)"
  if [ -n "$_policy_old" ] && [ -n "$_policy_new" ] && [ "$_policy_old" != "$_policy_new" ]; then
    OPENGENI_AGENT_WAS_UPGRADED=1
  fi
}

# Record replacement of an installed executable with different verified bytes.
# This is the Linux per-SHA path's restart authority: two control-plane builds
# may both report (for example) 0.1.15 while carrying different protocol code.
# A first install and a byte-identical reinstall remain non-disruptive.
mark_upgrade_if_binary_changed() {
  _policy_old_bin="$1"
  _policy_new_bin="$2"
  [ -f "$_policy_old_bin" ] || return 0
  _policy_old_sha="$(sha256_of "$_policy_old_bin")"
  _policy_new_sha="$(sha256_of "$_policy_new_bin")"
  if [ "$_policy_old_sha" != "$_policy_new_sha" ]; then
    OPENGENI_AGENT_WAS_UPGRADED=1
  fi
}

# Protect the single shared install path when a user connects through a deployment
# that has not promoted as far as another deployment on the same machine. The
# verified candidate is still used when it is equal/newer, when ordering is
# unknown, or when the operator explicitly opts into a downgrade.
should_keep_newer_agent() {
  _policy_installed="$1"
  _policy_candidate="$2"
  [ "${OPENGENI_ALLOW_DOWNGRADE:-0}" != "1" ] || return 1
  _policy_installed_version="$(agent_release_version "$_policy_installed")" || return 1
  _policy_candidate_version="$(agent_release_version "$_policy_candidate")" || return 1
  if release_version_gt "$_policy_installed_version" "$_policy_candidate_version"; then
    log "keeping installed opengeni-agent $_policy_installed_version; verified candidate $_policy_candidate_version is older (set OPENGENI_ALLOW_DOWNGRADE=1 to override)"
    return 0
  fi
  return 1
}

# GATE 3: the verified agent must start on THIS machine (`--version`, where it
# is staged) before it can replace anything, so an agent this host cannot load
# is refused and an installed agent keeps running.
assert_agent_starts() {
  _gate_bin="$1"
  _gate_status=0
  _gate_output="$("$_gate_bin" --version 2>&1)" || _gate_status=$?
  _gate_line="$(printf '%s\n' "$_gate_output" | sed -n 1p)"
  if [ "$_gate_status" -eq 0 ] \
    && printf '%s\n' "$_gate_line" | grep -Eq '^opengeni-agent [0-9]+\.[0-9]+\.[0-9]+$'; then
    log "verified $_gate_line starts on this machine"
    return 0
  fi
  if [ "$_gate_status" -ne 0 ]; then
    _gate_why="exit status $_gate_status${_gate_line:+: $_gate_line}"
  else
    _gate_why="it reported '$_gate_line' instead of an opengeni-agent version"
  fi
  die 8 "the downloaded opengeni-agent cannot run on this machine ($_gate_why). Nothing was changed; an installed agent keeps running."
}

# A temp dir we always clean up, so a failed/partial download never lingers.
TMPDIR_OG=""
# The candidate staged beside the install path until it replaces the agent.
OPENGENI_STAGED_AGENT=""
cleanup() {
  if [ -n "$TMPDIR_OG" ]; then rm -rf "$TMPDIR_OG" 2>/dev/null || true; fi
  if [ -n "$OPENGENI_STAGED_AGENT" ]; then rm -f "$OPENGENI_STAGED_AGENT" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

# --- OS / arch detection → the release asset name ----------------------------
# Mirrors the cargo target triples. Linux is the static musl
# build (zero glibc dep — runs on any distro); macOS is a single universal binary.
detect_asset() {
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux)
      case "$arch" in
        x86_64|amd64)  echo "opengeni-agent-x86_64-unknown-linux-musl" ;;
        aarch64|arm64) echo "opengeni-agent-aarch64-unknown-linux-musl" ;;
        *) die 7 "unsupported Linux arch: $arch" ;;
      esac
      ;;
    Darwin)
      # One universal binary covers Intel + Apple Silicon.
      echo "opengeni-agent-universal-apple-darwin"
      ;;
    *) die 7 "unsupported OS: $os (this installer is Linux + macOS; use install.ps1 on Windows)" ;;
  esac
}

# --- Download helper (curl, then wget) ---------------------------------------
# Writes URL to OUT. Returns non-zero on any HTTP/transport failure (set -e in
# the caller turns that into the download-failed exit).
fetch() {
  _url="$1"; _out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$_url" -o "$_out"
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$_url" -O "$_out"
  else
    die 3 "neither curl nor wget is available to download $_url"
  fi
}

# --- sha256 of a file (the first available tool) -----------------------------
sha256_of() {
  _f="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_f" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_f" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$_f" | sed 's/^.*= //'
  else
    die 6 "no sha256 tool (sha256sum/shasum/openssl) available"
  fi
}

# --- minisign signature verify ----------------------------------------------
# Prefer an installed minisign/rsign2, then a capability-tested OpenSSL. Stock
# macOS LibreSSL and older OpenSSL cannot verify Ed25519. In that case download
# a pinned upstream minisign archive, authenticate its checksum BEFORE extracting
# or executing its verifier, and still verify the agent with the pinned key.
# A minisign pubkey base64 decodes to: 2-byte algo ("Ed") + 8-byte key id +
# 32-byte ed25519 public key. A .minisig's first base64 (the "untrusted comment"
# signature line) decodes to: 2-byte algo + 8-byte key id + 64-byte signature.
# Minisign "Ed" signs the raw file; "ED" signs its BLAKE2b-512 prehash. Both also
# authenticate the trusted comment. No backend skips either signature check.
verify_signature() {
  _file="$1"; _sig="$2"

  if command -v minisign >/dev/null 2>&1; then
    minisign -Vm "$_file" -x "$_sig" -P "$OPENGENI_MINISIGN_PUBKEY" >/dev/null 2>&1 \
      || die 5 "minisign signature verification FAILED for $(basename "$_file")"
    log "minisign signature verified (minisign binary)"
    return 0
  fi
  if command -v rsign >/dev/null 2>&1; then
    # rsign2 takes the pubkey via a file; write the pinned key out.
    _pk="$TMPDIR_OG/minisign.pub"
    printf 'untrusted comment: opengeni-agent pinned\n%s\n' "$OPENGENI_MINISIGN_PUBKEY" > "$_pk"
    rsign verify -p "$_pk" -x "$_sig" "$_file" >/dev/null 2>&1 \
      || die 5 "rsign2 signature verification FAILED for $(basename "$_file")"
    log "minisign signature verified (rsign2)"
    return 0
  fi
  if openssl_minisign_available; then
    verify_signature_openssl "$_file" "$_sig"
    return 0
  fi
  bootstrap_minisign
  "$OPENGENI_INSTALL_MINISIGN" -Vm "$_file" -x "$_sig" -P "$OPENGENI_MINISIGN_PUBKEY" >/dev/null 2>&1 \
    || die 5 "minisign signature verification FAILED for $(basename "$_file")"
  log "minisign signature verified (pinned temporary verifier)"
}

# Test a known-valid signature independently of release/key data. RFC 8032 §7.1,
# TEST 2: message 0x72, its public key in SPKI DER, and its detached signature.
# A bad release signature must remain an authentication failure, never trigger a
# verifier download. Requiring BLAKE2b also covers the release signer's ED mode.
openssl_minisign_available() {
  case "$OPENGENI_INSTALL_OPENSSL_READY" in
    1) return 0 ;;
    0) return 1 ;;
  esac
  OPENGENI_INSTALL_OPENSSL_READY=0
  command -v openssl >/dev/null 2>&1 || return 1
  _probe="$TMPDIR_OG/openssl-probe"
  mkdir -p "$_probe" || return 1
  printf '%s' 'MCowBQYDK2VwAyEAPUAXw+hDiVqStwqnTRt+vJyYLM8uxJaMwM1V8Sr0Zgw=' \
    | b64decode > "$_probe/key.der" || return 1
  printf '%s' 'kqAJqfDUyrhyDoILX2QlQKKye1QWUD+Ps3YiI+vbadoIWsHkPhWZbkWPNhPQ8R2MOHsurrQwKu6wDSkWErsMAA==' \
    | b64decode > "$_probe/signature" || return 1
  printf 'r' > "$_probe/message"
  openssl pkey -pubin -inform DER -in "$_probe/key.der" -out "$_probe/key.pem" >/dev/null 2>&1 || return 1
  openssl pkeyutl -verify -pubin -inkey "$_probe/key.pem" -rawin \
    -in "$_probe/message" -sigfile "$_probe/signature" >/dev/null 2>&1 || return 1
  openssl dgst -blake2b512 -binary "$_probe/message" > "$_probe/prehash" 2>/dev/null || return 1
  [ "$(wc -c < "$_probe/prehash")" -eq 64 ] || return 1
  OPENGENI_INSTALL_OPENSSL_READY=1
}

# Official 0.11 is retained because its macOS binary is Intel + Apple Silicon
# universal; its Linux archive includes static binaries for both supported arches.
# These archive pins were authenticated against the upstream minisign release key:
# https://github.com/jedisct1/minisign/releases/tag/0.11
bootstrap_minisign() {
  [ -z "$OPENGENI_INSTALL_MINISIGN" ] || return 0
  _bootstrap_root="$TMPDIR_OG/minisign-bootstrap"
  _bootstrap_os="$(uname -s)"
  _bootstrap_arch="$(uname -m)"
  case "$_bootstrap_os/$_bootstrap_arch" in
    Darwin/x86_64|Darwin/arm64|Darwin/aarch64)
      _bootstrap_archive=minisign-0.11-macos.zip
      _bootstrap_sha=e7c410ae8b8960d7087392472b040bda9b2f307c76df0384ac37f9ad103fc893
      _bootstrap_member=minisign
      ;;
    Linux/x86_64|Linux/amd64|Linux/aarch64|Linux/arm64)
      _bootstrap_archive=minisign-0.11-linux.tar.gz
      _bootstrap_sha=f0a0954413df8531befed169e447a66da6868d79052ed7e892e50a4291af7ae0
      case "$_bootstrap_arch" in
        x86_64|amd64) _bootstrap_member=minisign-linux/x86_64/minisign ;;
        aarch64|arm64) _bootstrap_member=minisign-linux/aarch64/minisign ;;
      esac
      ;;
    *) die 7 "unsupported verifier bootstrap platform: $_bootstrap_os/$_bootstrap_arch" ;;
  esac
  mkdir -p "$_bootstrap_root" || die 6 "cannot stage the pinned signature verifier"
  _bootstrap_download="$_bootstrap_root/$_bootstrap_archive"
  _bootstrap_base="${OPENGENI_MINISIGN_BOOTSTRAP_BASE_URL:-https://github.com/jedisct1/minisign/releases/download/0.11}"
  _bootstrap_url="${_bootstrap_base%/}/$_bootstrap_archive"
  log "downloading pinned minisign verifier (temporary; no host installation)"
  # Bound the bootstrap download. curl is present on stock macOS; timeout + wget
  # covers Linux hosts using GNU coreutils or BusyBox instead.
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --connect-timeout 15 --max-time 60 --max-filesize 1048576 \
      "$_bootstrap_url" -o "$_bootstrap_download" || die 3 "failed to download the pinned signature verifier"
  elif command -v wget >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then
    (ulimit -f 2048; timeout 60 wget -q "$_bootstrap_url" -O "$_bootstrap_download") \
      || die 3 "failed to download the pinned signature verifier"
  else
    die 6 "signature verifier bootstrap needs curl or wget with timeout; install minisign and re-run"
  fi
  [ "$(sha256_of "$_bootstrap_download")" = "$_bootstrap_sha" ] \
    || die 4 "pinned signature verifier archive checksum mismatch"
  _bootstrap_bin="$_bootstrap_root/minisign"
  case "$_bootstrap_os" in
    Darwin)
      command -v unzip >/dev/null 2>&1 || die 6 "unzip is required to extract the pinned signature verifier"
      unzip -p "$_bootstrap_download" "$_bootstrap_member" > "$_bootstrap_bin" \
        || die 6 "could not extract the authenticated signature verifier"
      ;;
    Linux)
      tar -xOf "$_bootstrap_download" "$_bootstrap_member" > "$_bootstrap_bin" \
        || die 6 "could not extract the authenticated signature verifier"
      ;;
  esac
  chmod 0755 "$_bootstrap_bin" || die 6 "could not prepare the authenticated signature verifier"
  "$_bootstrap_bin" -v >/dev/null 2>&1 || die 6 "authenticated signature verifier cannot run on this host"
  OPENGENI_INSTALL_MINISIGN="$_bootstrap_bin"
}

# Pure-openssl ed25519 verify of a minisign detached signature. Reconstructs a
# DER-wrapped ed25519 public key from the pinned base64 and verifies the
# signature over the file's BLAKE2b-512 prehash (minisign "ED" algorithm) — the
# form our release signer emits. Fails closed on any mismatch.
verify_signature_openssl() {
  _file="$1"; _sig="$2"

  # Decode the pinned pubkey: skip the 2-byte algo + 8-byte keyid, take 32 bytes.
  pk_raw="$TMPDIR_OG/pk.raw"
  printf '%s' "$OPENGENI_MINISIGN_PUBKEY" | b64decode > "$TMPDIR_OG/pk.bin" \
    || die 5 "could not decode the pinned public key"
  [ "$(wc -c < "$TMPDIR_OG/pk.bin")" -eq 42 ] || die 5 "pinned public key has an unexpected length"
  [ "$(dd if="$TMPDIR_OG/pk.bin" bs=1 count=2 2>/dev/null)" = Ed ] \
    || die 5 "unrecognized minisign public key algorithm"
  dd if="$TMPDIR_OG/pk.bin" of="$pk_raw" bs=1 skip=10 count=32 2>/dev/null
  [ "$(wc -c < "$pk_raw")" -eq 32 ] || die 5 "pinned public key has an unexpected length"

  # The signature line is the SECOND line of the .minisig (the base64 right after
  # the "untrusted comment:" line). Decode: 2-byte algo + 8-byte keyid + 64-byte
  # signature.
  sig_b64="$(sed -n '2p' "$_sig")"
  printf '%s' "$sig_b64" | b64decode > "$TMPDIR_OG/sig.bin" \
    || die 5 "could not decode the signature"
  [ "$(wc -c < "$TMPDIR_OG/sig.bin")" -eq 74 ] || die 5 "signature has an unexpected length"
  algo="$(dd if="$TMPDIR_OG/sig.bin" bs=1 count=2 2>/dev/null)"
  dd if="$TMPDIR_OG/pk.bin" of="$TMPDIR_OG/pk.id" bs=1 skip=2 count=8 2>/dev/null
  dd if="$TMPDIR_OG/sig.bin" of="$TMPDIR_OG/sig.id" bs=1 skip=2 count=8 2>/dev/null
  cmp -s "$TMPDIR_OG/pk.id" "$TMPDIR_OG/sig.id" || die 5 "signature key id does not match the pinned key"
  dd if="$TMPDIR_OG/sig.bin" of="$TMPDIR_OG/sig.raw" bs=1 skip=10 count=64 2>/dev/null
  [ "$(wc -c < "$TMPDIR_OG/sig.raw")" -eq 64 ] || die 5 "signature has an unexpected length"

  # Wrap the raw 32-byte ed25519 key in the fixed 12-byte SubjectPublicKeyInfo DER
  # prefix openssl expects (SEQ/SEQ/OID 1.3.101.112/BITSTRING). Emit it via POSIX
  # printf octal escapes (no xxd/hex tooling needed): the hex bytes
  # 30 2a 30 05 06 03 2b 65 70 03 21 00 are octal \060\052\060\005\006\003\053\145\160\003\041\000.
  printf '\060\052\060\005\006\003\053\145\160\003\041\000' > "$TMPDIR_OG/pk.der"
  cat "$pk_raw" >> "$TMPDIR_OG/pk.der"
  if command -v openssl >/dev/null 2>&1; then
    openssl pkey -pubin -inform DER -in "$TMPDIR_OG/pk.der" \
      -out "$TMPDIR_OG/pk.pem" 2>/dev/null \
      || die 5 "could not load the pinned ed25519 public key into openssl"
  fi

  # Determine the signed bytes: "ED" => BLAKE2b-512 prehash of the file; "Ed" =>
  # the file bytes directly. openssl's ed25519 verify is one-shot over a file.
  case "$algo" in
    ED)
      if openssl dgst -blake2b512 -binary "$_file" > "$TMPDIR_OG/prehash" 2>/dev/null; then
        _signed="$TMPDIR_OG/prehash"
      else
        die 6 "openssl lacks BLAKE2b-512; install minisign to verify this prehashed signature"
      fi
      ;;
    Ed) _signed="$_file" ;;
    *)  die 5 "unrecognized minisign algorithm in the signature" ;;
  esac

  openssl pkeyutl -verify -pubin -inkey "$TMPDIR_OG/pk.pem" -rawin \
    -in "$_signed" -sigfile "$TMPDIR_OG/sig.raw" >/dev/null 2>&1 \
    || die 5 "ed25519 signature verification FAILED for $(basename "$_file")"

  # Minisign's second signature authenticates the raw file signature followed by
  # the trusted comment, without its prefix or newline (also for prehashed ED).
  _trusted_line="$(sed -n '3p' "$_sig")"
  case "$_trusted_line" in
    'trusted comment: '*) _trusted_comment="${_trusted_line#trusted comment: }" ;;
    *) die 5 "missing minisign trusted comment" ;;
  esac
  printf '%s' "$(sed -n '4p' "$_sig")" | b64decode > "$TMPDIR_OG/sig.global" \
    || die 5 "could not decode the trusted comment signature"
  [ "$(wc -c < "$TMPDIR_OG/sig.global")" -eq 64 ] || die 5 "trusted comment signature has an unexpected length"
  cat "$TMPDIR_OG/sig.raw" > "$TMPDIR_OG/comment.message"
  printf '%s' "$_trusted_comment" >> "$TMPDIR_OG/comment.message"
  openssl pkeyutl -verify -pubin -inkey "$TMPDIR_OG/pk.pem" -rawin \
    -in "$TMPDIR_OG/comment.message" -sigfile "$TMPDIR_OG/sig.global" >/dev/null 2>&1 \
    || die 5 "minisign trusted comment signature verification FAILED"
  log "minisign signature verified (openssl ed25519)"
}

# base64 decode from stdin → stdout, portable across coreutils/busybox/macOS.
b64decode() {
  if base64 --help 2>&1 | grep -q -- '-d'; then base64 -d
  elif base64 --help 2>&1 | grep -q -- '-D'; then base64 -D
  else openssl base64 -d -A; fi
}

# --- The asset URL for a name. Immutable per version; "latest" goes to the
# edge's latest-pointer.
asset_url() {
  _name="$1"
  _base="${BASE_URL%/}"
  # A pinned GitHub Release URL is already the asset directory. Keep the normal
  # edge layout for every other base URL, but do not append it a second time to
  # the documented direct-release fallback.
  if [ "$VERSION" != "latest" ]; then
    case "$_base" in
      */releases/download/agent-v"$VERSION")
        echo "$_base/$_name"
        return
        ;;
    esac
  fi
  if [ "$VERSION" = "latest" ]; then
    echo "$_base/agent/latest/$_name"
  else
    echo "$_base/agent/v$VERSION/$_name"
  fi
}

# The connected runtime is a coherent unit: the Rust control agent, browserd,
# and the native computer helper must come from the same immutable release.
# Legacy releases have no companion assets; a new release may provide either
# both or none, never a partially mixed runtime.
interaction_target_from_agent_asset() {
  printf '%s' "$1" | sed 's/^opengeni-agent-//; s/\.exe$//'
}

release_asset_available() {
  _available_url="$(asset_url "$1").sha256"
  _available_probe="$TMPDIR_OG/available-$(basename "$1").sha256"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$_available_url" -o "$_available_probe" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$_available_url" -O "$_available_probe" 2>/dev/null
  else
    return 1
  fi
}

download_verified_asset() {
  _verified_name="$1"
  _verified_destination="$2"
  _verified_url="$(asset_url "$_verified_name")"
  _verified_sha="$TMPDIR_OG/$(basename "$_verified_name").sha256"
  _verified_sig="$TMPDIR_OG/$(basename "$_verified_name").minisig"
  fetch "$_verified_url" "$_verified_destination" \
    || die 3 "failed to download $_verified_url"
  fetch "$_verified_url.sha256" "$_verified_sha" \
    || die 3 "failed to download $_verified_url.sha256"
  fetch "$_verified_url.minisig" "$_verified_sig" \
    || die 3 "failed to download $_verified_url.minisig"
  _verified_want="$(cut -d' ' -f1 < "$_verified_sha")"
  _verified_got="$(sha256_of "$_verified_destination")"
  [ "$_verified_want" = "$_verified_got" ] \
    || die 4 "checksum mismatch for $_verified_name: expected $_verified_want got $_verified_got"
  verify_signature "$_verified_destination" "$_verified_sig"
  chmod 0755 "$_verified_destination"
}

stage_interaction_companions() {
  _companion_target="$(interaction_target_from_agent_asset "$1")"
  _companion_dir="$TMPDIR_OG/interaction-runtime"
  _browserd_asset="opengeni-browserd-$_companion_target"
  _computer_native_asset="opengeni-computer-native-$_companion_target"
  # browserd is the single presence marker. Releases before the coherent runtime
  # have none of these files. Once browserd exists, every companion is required
  # and verified below; a transient/missing second asset fails closed instead of
  # being misclassified by independent availability probes.
  release_asset_available "$_browserd_asset" || return 1
  rm -rf "$_companion_dir"
  mkdir -p "$_companion_dir" || die 2 "cannot stage the interaction runtime"
  download_verified_asset "$_browserd_asset" "$_companion_dir/opengeni-browserd"
  download_verified_asset "$_computer_native_asset" "$_companion_dir/opengeni-computer-native"
  printf '%s' "$_companion_dir"
}

install_interaction_companions() {
  _runtime_source="$1"
  _runtime_destination="$2"
  [ -n "$_runtime_source" ] || return 0
  mkdir -p "$_runtime_destination" \
    || die 2 "cannot create interaction runtime directory $_runtime_destination"
  for _runtime_name in opengeni-browserd opengeni-computer-native; do
    _runtime_stage="$_runtime_destination/.$_runtime_name.new.$$"
    cp "$_runtime_source/$_runtime_name" "$_runtime_stage" \
      || die 2 "cannot stage $_runtime_name in $_runtime_destination"
    chmod 0755 "$_runtime_stage"
    mv -f "$_runtime_stage" "$_runtime_destination/$_runtime_name" \
      || die 2 "cannot install $_runtime_name in $_runtime_destination"
  done
  log "installed the version-coherent browser/computer runtime in $_runtime_destination"
}

# --- Resolve the per-user install dir (no sudo by default) -------------------
resolve_install_dir() {
  if [ -n "${OPENGENI_INSTALL_DIR:-}" ]; then
    echo "$OPENGENI_INSTALL_DIR"; return
  fi
  if [ "${OPENGENI_SYSTEM:-0}" = "1" ]; then
    echo "/usr/local/bin"; return
  fi
  echo "${HOME}/.local/bin"
}

# --- macOS app-bundle helpers ------------------------------------------------
# Everything below is only ever called on Darwin (main() branches on `uname -s`),
# so it may lean on macOS-guaranteed tools (codesign, ditto, unzip).

# The CFBundleShortVersionString for the assembled bundle. Prefer a pinned VERSION;
# on "latest" ask the (already verified) binary; else a neutral placeholder — the
# version is cosmetic, the bundle id (not the version) anchors the TCC grant.
resolve_app_version() {
  _bin="$1"
  if [ "$VERSION" != "latest" ]; then printf '%s' "$VERSION"; return; fi
  _v="$("$_bin" --version 2>/dev/null | awk 'NR==1{print $NF}')"
  if [ -n "$_v" ]; then printf '%s' "$_v"; else printf '%s' "0.0.0"; fi
}

# Write the bundle's Info.plist. LSUIElement=true keeps the background agent out of
# the Dock. Kept in sync with the release workflow's plist (same keys + bundle id).
write_info_plist() {
  _plist="$1"; _ver="$2"
  cat > "$_plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>Opengeni Agent</string>
    <key>CFBundleDisplayName</key><string>Opengeni Agent</string>
    <key>CFBundleIdentifier</key><string>$OPENGENI_APP_BUNDLE_ID</string>
    <key>CFBundleExecutable</key><string>opengeni-agent</string>
    <key>CFBundleIconFile</key><string>$OPENGENI_APP_ICON_ASSET</string>
    <key>CFBundleShortVersionString</key><string>$_ver</string>
    <key>CFBundleVersion</key><string>$_ver</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>LSUIElement</key><true/>
    <key>LSMinimumSystemVersion</key><string>12.0</string>
</dict>
</plist>
PLIST
}

# True iff an app bundle exists AND carries a NON-ad-hoc code signature (a real
# Apple identity — Developer ID / Apple Development — so a TeamIdentifier is set).
# WHY it matters: such a bundle HOLDS the user's TCC grants; replacing its binary
# breaks them (TCC keys on the identity/cdhash) and forces a re-approve. So we
# never overwrite one. An ad-hoc bundle (`Signature=adhoc`, `TeamIdentifier=not
# set` — our own prior install) is safe to replace in place: its grants break on
# any binary update regardless of what we do.
macos_bundle_is_signed_nonadhoc() {
  _app="$1"
  [ -d "$_app" ] || return 1
  command -v codesign >/dev/null 2>&1 || return 1
  _info="$(codesign -dv "$_app" 2>&1)" || return 1
  case "$_info" in *Signature=adhoc*) return 1 ;; esac
  case "$_info" in *"TeamIdentifier=not set"*) return 1 ;; esac
  case "$_info" in *TeamIdentifier=*) return 0 ;; esac
  return 1
}

# Point the CLI symlink at the bundle's binary and echo its path.
# WHY a symlink INTO the bundle (not a second copy): the CLI (`opengeni-agent …`)
# and the background app must be the SAME binary / code-signing identity. A second
# copy would have its own cdhash → its own (missing) TCC grants → screen capture
# silently fails from the CLI. The symlink guarantees the process the user runs is
# the exact signed binary that holds the grants.
link_macos_cli() {
  _app="$1"; _install_dir="$2"
  mkdir -p "$_install_dir" 2>/dev/null || die 2 "cannot create install dir $_install_dir"
  ln -sf "$_app/Contents/MacOS/opengeni-agent" "$_install_dir/opengeni-agent"
}

# Prefer Apple's system xattr even when PATH contains another implementation.
# The fallback keeps the bundle simulation portable on non-macOS CI. Quarantine
# cleanup is best-effort and must never write into a caller's captured stdout.
macos_xattr_path() {
  if [ -x /usr/bin/xattr ]; then
    printf '%s' /usr/bin/xattr
    return 0
  fi
  command -v xattr 2>/dev/null
}

macos_clear_xattrs() {
  _xattr_target="$1"
  _xattr_bin="$(macos_xattr_path)" || return 0
  [ -n "$_xattr_bin" ] || return 0
  "$_xattr_bin" -cr "$_xattr_target" >/dev/null 2>&1 || true
}

# Probe the login keychain for a "Developer ID Application" code-signing identity
# and remember the chosen one in two globals: OPENGENI_SIGN_IDENTITY_HASH (the
# 40-hex SHA-1 to pass to `codesign --sign`, empty if none) and
# OPENGENI_SIGN_IDENTITY_NAME (the human label, for the log line). Called directly
# (NOT via `$(...)`) so the globals survive — a command substitution runs in a
# subshell and would drop them. When several identities are present it
# deterministically picks the FIRST that `security` lists and logs that choice.
# WHY: macOS keys TCC (Screen Recording / Accessibility) grants to the signing
# identity, so re-signing every update with the SAME Developer ID keeps the grants;
# an ad-hoc signature loses them on any update.
OPENGENI_SIGN_IDENTITY_HASH=""
OPENGENI_SIGN_IDENTITY_NAME=""
macos_developer_id_identity() {
  OPENGENI_SIGN_IDENTITY_HASH=""
  OPENGENI_SIGN_IDENTITY_NAME=""
  command -v security >/dev/null 2>&1 || return 0
  # `security find-identity -v -p codesigning` lines look like:
  #   1) <40-hex-sha1> "Developer ID Application: Name (TEAMID)"
  _ids="$(security find-identity -v -p codesigning 2>/dev/null | grep 'Developer ID Application')" \
    || _ids=""
  [ -n "$_ids" ] || return 0
  _n="$(printf '%s\n' "$_ids" | grep -c 'Developer ID Application')"
  _line="$(printf '%s\n' "$_ids" | head -n1)"
  _hash="$(printf '%s\n' "$_line" | awk '{print $2}')"
  [ -n "$_hash" ] || return 0
  OPENGENI_SIGN_IDENTITY_HASH="$_hash"
  OPENGENI_SIGN_IDENTITY_NAME="$(printf '%s\n' "$_line" | sed -n 's/.*"\(.*\)".*/\1/p')"
  if [ "$_n" -gt 1 ]; then
    log "found $_n Developer ID Application identities; deterministically using the first: $OPENGENI_SIGN_IDENTITY_NAME ($_hash)"
  fi
}

# Code-sign a STAGED bundle (it lives in a temp dir, NOT ~/Applications yet): strip
# quarantine/provenance xattrs, sign with the user's Developer ID when present else
# ad-hoc, then hard-verify. WHY temp-dir + `xattr -cr`: signing in place on a live
# bundle repeatedly failed `codesign --verify --deep --strict` with "invalid
# resource directory" (a sealed leftover *.cstemp / macOS provenance xattrs); a
# clean staged copy scrubbed of xattrs is what actually verifies. A `--verify
# --strict` failure here is FATAL (the caller never swaps a broken bundle in).
# NOTE: POSIX sh has no locals — every var here is global. Use `_bundle` (not the
# caller's `_app`) so this never clobbers the install path the caller swaps in.
macos_sign_bundle() {
  _bundle="$1"

  # Strip quarantine/provenance xattrs the download or copy may have set — the
  # suspected cause of the in-place "invalid resource directory" verify failures.
  macos_clear_xattrs "$_bundle"

  if ! command -v codesign >/dev/null 2>&1; then
    log "warning: codesign not found (unexpected on macOS); skipping signing + verification"
    return 0
  fi

  macos_developer_id_identity
  if [ -n "$OPENGENI_SIGN_IDENTITY_HASH" ]; then
    # Signing with the user's identity may pop a one-time Keychain consent prompt —
    # that is expected and desirable (it is what makes the TCC grants durable).
    _nested_ok=1
    if [ -d "$_bundle/Contents/Helpers" ]; then
      for _nested in "$_bundle/Contents/Helpers/"*; do
        [ -f "$_nested" ] || continue
        codesign --force --sign "$OPENGENI_SIGN_IDENTITY_HASH" "$_nested" >/dev/null 2>&1 \
          || _nested_ok=0
      done
    fi
    if [ "$_nested_ok" = "1" ] && codesign --force --sign "$OPENGENI_SIGN_IDENTITY_HASH" \
        --identifier "$OPENGENI_APP_BUNDLE_ID" "$_bundle" >/dev/null 2>&1; then
      log "signed with Developer ID \"$OPENGENI_SIGN_IDENTITY_NAME\" (approve the Keychain prompt if it appears); grants will survive updates that re-sign with this identity"
    else
      log "warning: Developer ID signing failed; falling back to ad-hoc (grants will NOT survive updates)"
      if [ -d "$_bundle/Contents/Helpers" ]; then
        for _nested in "$_bundle/Contents/Helpers/"*; do
          [ -f "$_nested" ] || continue
          codesign --force --sign - "$_nested" >/dev/null 2>&1 \
            || die 2 "could not ad-hoc sign nested helper $(basename "$_nested")"
        done
      fi
      codesign --force --sign - --identifier "$OPENGENI_APP_BUNDLE_ID" "$_bundle" >/dev/null 2>&1 \
        || log "warning: ad-hoc codesign failed; the app runs but macOS may re-prompt for permissions"
    fi
  else
    if [ -d "$_bundle/Contents/Helpers" ]; then
      for _nested in "$_bundle/Contents/Helpers/"*; do
        [ -f "$_nested" ] || continue
        codesign --force --sign - "$_nested" >/dev/null 2>&1 \
          || die 2 "could not ad-hoc sign nested helper $(basename "$_nested")"
      done
    fi
    codesign --force --sign - --identifier "$OPENGENI_APP_BUNDLE_ID" "$_bundle" >/dev/null 2>&1 \
      || log "warning: ad-hoc codesign failed; the app runs but macOS may re-prompt for permissions"
    log "ad-hoc signed (no Developer ID identity found); grants will not survive updates"
  fi

  # Hard-verify the freshly-signed STAGED bundle before it is swapped into place.
  codesign --verify --strict "$_bundle" >/dev/null 2>&1 \
    || die 2 "codesign --verify --strict FAILED for the freshly-signed bundle; not installing"
}

# Atomically replace the installed bundle at $2 with the staged+verified bundle at
# $1: move any existing bundle aside to a dot-prefixed .bak, move the new one into
# place, drop the .bak on success. On ANY failure restore the .bak and die loudly —
# the user is NEVER left without a working bundle.
macos_swap_bundle_into_place() {
  _new="$1"; _dst="$2"
  _bak=""
  if [ -e "$_dst" ] || [ -L "$_dst" ]; then
    _bak="$(dirname "$_dst")/.$(basename "$_dst").bak.$$"
    rm -rf "$_bak" 2>/dev/null || true
    mv "$_dst" "$_bak" || die 2 "cannot move the existing bundle aside ($_dst)"
  fi
  if mv "$_new" "$_dst" 2>/dev/null; then
    if [ -n "$_bak" ]; then rm -rf "$_bak" 2>/dev/null || true; fi
    return 0
  fi
  # The install failed: put the old bundle back so the user keeps a working app.
  if [ -n "$_bak" ]; then
    if mv "$_bak" "$_dst" 2>/dev/null; then
      die 2 "failed to install the new bundle to $_dst; restored the previous bundle"
    fi
    die 2 "failed to install the new bundle to $_dst AND could not restore the backup at $_bak"
  fi
  die 2 "failed to install the new bundle to $_dst"
}

# Assemble an app bundle around the verified binary and symlink the CLI into it.
# Assembled in a temp dir, signed (Developer ID when available, else ad-hoc) +
# verified there, then atomically swapped into ~/Applications — NEVER signed in
# place (see macos_sign_bundle for why). The caller derives the deterministic CLI
# path from its install directory instead of capturing this function's stdout.
install_macos_local_bundle() {
  _bin="$1"; _install_dir="$2"; _runtime_source="${3:-}"; _icon_source="$4"
  _app="$HOME/Applications/$OPENGENI_APP_NAME.app"
  _existing_bin="$_app/Contents/MacOS/opengeni-agent"

  if should_keep_newer_agent "$_existing_bin" "$_bin"; then
    link_macos_cli "$_app" "$_install_dir"
    return 0
  fi

  # Preserve a real-Apple-signed bundle unless explicitly told to replace it.
  if macos_bundle_is_signed_nonadhoc "$_app"; then
    if [ "${OPENGENI_INSTALL_REPLACE_APP:-0}" != "1" ]; then
      log "kept the existing signed \"$OPENGENI_APP_NAME.app\" (its signature holds your macOS Screen Recording/Accessibility grants). Set OPENGENI_INSTALL_REPLACE_APP=1 to replace it."
      link_macos_cli "$_app" "$_install_dir"
      return 0
    fi
    log "OPENGENI_INSTALL_REPLACE_APP=1 — replacing the existing signed app bundle"
  fi

  # Assemble FRESH in a temp dir. Reached only for an absent bundle, an ad-hoc
  # bundle (safe to replace), or an explicit forced replace.
  _stage="$TMPDIR_OG/local-bundle-stage"
  rm -rf "$_stage"
  _staged_app="$_stage/$OPENGENI_APP_NAME.app"
  mkdir -p "$_staged_app/Contents/MacOS" "$_staged_app/Contents/Resources" \
    || die 2 "cannot create the staging bundle"
  cp "$_bin" "$_staged_app/Contents/MacOS/opengeni-agent" || die 2 "cannot populate the staging bundle"
  cp "$_icon_source" "$_staged_app/Contents/Resources/$OPENGENI_APP_ICON_ASSET" \
    || die 2 "cannot populate the app icon"
  chmod 0755 "$_staged_app/Contents/MacOS/opengeni-agent"
  if [ -n "$_runtime_source" ]; then
    mkdir -p "$_staged_app/Contents/Helpers" || die 2 "cannot create the helper directory"
    install_interaction_companions "$_runtime_source" "$_staged_app/Contents/Helpers"
  fi
  write_info_plist "$_staged_app/Contents/Info.plist" \
    "$(resolve_app_version "$_staged_app/Contents/MacOS/opengeni-agent")"

  macos_sign_bundle "$_staged_app"

  mkdir -p "$HOME/Applications" || die 2 "cannot create $HOME/Applications"
  macos_swap_bundle_into_place "$_staged_app" "$_app"
  log "installed app bundle at $_app"
  link_macos_cli "$_app" "$_install_dir"
}

# Fetch and minimally validate the non-executable app icon before local bundle
# assembly. The completed bundle is then sealed by the local code signature.
stage_macos_app_icon() {
  _icon_url="$(asset_url "$OPENGENI_APP_ICON_ASSET")"
  _icon="$TMPDIR_OG/$OPENGENI_APP_ICON_ASSET"
  fetch "$_icon_url" "$_icon" || die 3 "failed to download $_icon_url"
  _icon_header="$(LC_ALL=C dd if="$_icon" bs=4 count=1 2>/dev/null)"
  [ "$_icon_header" = "icns" ] || die 3 "downloaded macOS app icon is not an icns file"
  printf '%s' "$_icon"
}

# Non-fatal probe: does the release serve the prebuilt bundle asset? A successful
# fetch of its small .sha256 sidecar means yes; any failure (404 / redirect to a
# missing GitHub asset) means no → we assemble locally. NEVER die here.
bundle_asset_available() {
  _url="$(asset_url "$OPENGENI_APP_BUNDLE_ASSET").sha256"
  _probe="$TMPDIR_OG/bundle-probe.sha256"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$_url" -o "$_probe" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$_url" -O "$_probe" 2>/dev/null
  else
    return 1
  fi
}

# Download + verify (BOTH gates) + install the prebuilt Developer-ID/notarized
# bundle. Preferred over local assembly when available because its grants SURVIVE
# updates (a stable Apple identity), which an ad-hoc bundle cannot offer. The
# caller derives the deterministic CLI path without capturing function stdout.
install_macos_prebuilt_bundle() {
  _install_dir="$1"
  _zip_url="$(asset_url "$OPENGENI_APP_BUNDLE_ASSET")"
  _zip="$TMPDIR_OG/$OPENGENI_APP_BUNDLE_ASSET"
  _zip_sha="$_zip.sha256"
  _zip_sig="$_zip.minisig"

  log "downloading prebuilt bundle $OPENGENI_APP_BUNDLE_ASSET + checksum + signature"
  fetch "$_zip_url" "$_zip" || die 3 "failed to download $_zip_url"
  fetch "${_zip_url}.sha256" "$_zip_sha" || die 3 "failed to download ${_zip_url}.sha256"
  fetch "${_zip_url}.minisig" "$_zip_sig" || die 3 "failed to download ${_zip_url}.minisig"

  # SAME two gates as the bare binary: checksum then pinned-key minisign.
  want="$(cut -d' ' -f1 < "$_zip_sha")"
  got="$(sha256_of "$_zip")"
  if [ "$want" != "$got" ]; then
    err "checksum mismatch for the bundle: expected $want got $got"
    exit 4
  fi
  log "sha256 checksum OK (bundle)"
  verify_signature "$_zip" "$_zip_sig"

  _apps="$HOME/Applications"
  _app="$_apps/$OPENGENI_APP_NAME.app"
  # Extract into a temp staging dir, scrub the download's quarantine xattrs, verify
  # the complete Developer-ID bundle (including nested helpers), then atomically
  # replace an older bundle. A same-team/same-bundle-id update preserves the TCC
  # designated requirement; retaining the old app would retain stale helpers.
  _stage="$TMPDIR_OG/prebuilt-bundle-stage"
  rm -rf "$_stage"
  mkdir -p "$_stage" || die 2 "cannot create the staging dir"
  if command -v ditto >/dev/null 2>&1; then
    ditto -x -k "$_zip" "$_stage" || die 3 "failed to extract the app bundle"
  else
    unzip -oq "$_zip" -d "$_stage" || die 3 "failed to extract the app bundle"
  fi
  _staged_app="$_stage/$OPENGENI_APP_NAME.app"
  [ -d "$_staged_app" ] || die 3 "the archive did not contain \"$OPENGENI_APP_NAME.app\""
  for _required in \
    "$_staged_app/Contents/MacOS/opengeni-agent" \
    "$_staged_app/Contents/Helpers/opengeni-browserd" \
    "$_staged_app/Contents/Helpers/opengeni-computer-native"
  do
    [ -x "$_required" ] || die 3 "the app bundle is missing executable $(basename "$_required")"
  done
  macos_clear_xattrs "$_staged_app"
  if command -v codesign >/dev/null 2>&1; then
    codesign --verify --deep --strict "$_staged_app" >/dev/null 2>&1 \
      || die 2 "codesign --verify --deep --strict FAILED for the prebuilt bundle; not installing"
  fi
  assert_agent_starts "$_staged_app/Contents/MacOS/opengeni-agent"
  if should_keep_newer_agent "$_app/Contents/MacOS/opengeni-agent" "$_staged_app/Contents/MacOS/opengeni-agent"; then
    log "kept the newer installed notarized app bundle"
  else
    mkdir -p "$_apps" || die 2 "cannot create $_apps"
    macos_swap_bundle_into_place "$_staged_app" "$_app"
    log "installed the complete notarized runtime bundle at $_app"
  fi
  link_macos_cli "$_app" "$_install_dir"
}

main() {
  asset="$(detect_asset)"
  TMPDIR_OG="$(mktemp -d 2>/dev/null || mktemp -d -t opengeni)"
  os="$(uname -s)"

  # macOS: prefer a prebuilt Developer-ID + notarized bundle when the release serves
  # one — its TCC grants survive updates. When unavailable (for example, Apple
  # secrets unset) → fall
  # through to the bare-binary download + local ad-hoc bundle assembly below.
  if [ "$os" = "Darwin" ] && bundle_asset_available; then
    log "prebuilt macOS bundle available; installing it (version: $VERSION) from $BASE_URL"
    install_dir="$(resolve_install_dir)"
    _old_mac_version="$(agent_release_version "$HOME/Applications/$OPENGENI_APP_NAME.app/Contents/MacOS/opengeni-agent" 2>/dev/null || true)"
    install_macos_prebuilt_bundle "$install_dir"
    dest="$install_dir/opengeni-agent"
    mark_upgrade_if_changed "$_old_mac_version" "$dest"
    path_hint "$install_dir"
    finish "$dest"
    return 0
  fi

  log "installing $asset (version: $VERSION) from $BASE_URL"

  bin_url="$(asset_url "$asset")"
  sha_url="${bin_url}.sha256"
  sig_url="${bin_url}.minisig"

  bin_tmp="$TMPDIR_OG/$asset"
  sha_tmp="$TMPDIR_OG/$asset.sha256"
  sig_tmp="$TMPDIR_OG/$asset.minisig"

  log "downloading binary + checksum + signature"
  fetch "$bin_url" "$bin_tmp" || die 3 "failed to download $bin_url"
  fetch "$sha_url" "$sha_tmp" || die 3 "failed to download $sha_url"
  fetch "$sig_url" "$sig_tmp" || die 3 "failed to download $sig_url"

  # GATE 1: checksum.
  want="$(cut -d' ' -f1 < "$sha_tmp")"
  got="$(sha256_of "$bin_tmp")"
  if [ "$want" != "$got" ]; then
    err "checksum mismatch: expected $want got $got"
    exit 4
  fi
  log "sha256 checksum OK"

  # GATE 2: minisign signature against the pinned key (fail-closed, no skip).
  verify_signature "$bin_tmp" "$sig_tmp"
  chmod 0755 "$bin_tmp"

  interaction_runtime=""
  if interaction_runtime="$(stage_interaction_companions "$asset")"; then
    log "verified the complete version-coherent browser/computer runtime"
  else
    # No separate helpers: a deployment's baked agent embeds them (and writes
    # them out on first use), and releases before the interaction runtime have
    # none. A source that publishes one helper publishes both or fails above.
    interaction_runtime=""
    log "no separate browser/computer runtime to install for this agent"
  fi

  install_dir="$(resolve_install_dir)"
  if [ "$os" = "Darwin" ]; then
    # macOS: install the verified binary INSIDE an ad-hoc-signed app bundle and make
    # the CLI a symlink into it, so CLI + background app share ONE code-signing
    # identity (the anchor TCC grants attach to). See install_macos_local_bundle.
    assert_agent_starts "$bin_tmp"
    _old_mac_version="$(agent_release_version "$HOME/Applications/$OPENGENI_APP_NAME.app/Contents/MacOS/opengeni-agent" 2>/dev/null || true)"
    app_icon="$(stage_macos_app_icon)"
    install_macos_local_bundle "$bin_tmp" "$install_dir" "$interaction_runtime" "$app_icon"
    dest="$install_dir/opengeni-agent"
    mark_upgrade_if_changed "$_old_mac_version" "$dest"
  else
    # Linux: stage the verified binary beside the install path, where it must
    # start (GATE 3), then rename it into place so a re-install never leaves a
    # half-written binary on PATH.
    mkdir -p "$install_dir" 2>/dev/null || die 2 "cannot create install dir $install_dir"
    dest="$install_dir/opengeni-agent"
    OPENGENI_STAGED_AGENT="$install_dir/.opengeni-agent.new.$$"
    mv -f "$bin_tmp" "$OPENGENI_STAGED_AGENT" \
      || die 2 "cannot write to $install_dir (try OPENGENI_SYSTEM=1 with sudo, or set OPENGENI_INSTALL_DIR)"
    assert_agent_starts "$OPENGENI_STAGED_AGENT"
    if should_keep_newer_agent "$dest" "$OPENGENI_STAGED_AGENT"; then
      rm -f "$OPENGENI_STAGED_AGENT"
    else
      mark_upgrade_if_binary_changed "$dest" "$OPENGENI_STAGED_AGENT"
      mv -f "$OPENGENI_STAGED_AGENT" "$dest" || die 2 "cannot install to $dest (try OPENGENI_SYSTEM=1 with sudo, or set OPENGENI_INSTALL_DIR)"
      log "installed verified binary to $dest"
      install_interaction_companions "$interaction_runtime" "$install_dir"
    fi
    OPENGENI_STAGED_AGENT=""
  fi

  path_hint "$install_dir"
  finish "$dest"
}

# PATH hint (the current shell is not refreshed by an install).
path_hint() {
  _install_dir="$1"
  case ":${PATH}:" in
    *":$_install_dir:"*) : ;;
    *) log "NOTE: add $_install_dir to your PATH:  export PATH=\"$_install_dir:\$PATH\"" ;;
  esac
}

# Ensure the ordinary per-user daemon is installed and running. A byte-identical
# additive connection never restarts it; a changed verified binary activates once.
# Minimal/container environments can opt out explicitly or fall back to `run`.
start_background_agent() {
  _service_bin="$1"
  if [ "${OPENGENI_NO_SERVICE:-0}" = "1" ]; then
    log "background service skipped (OPENGENI_NO_SERVICE=1); start with: $_service_bin run"
    return 0
  fi
  _start_status=0
  if [ "$OPENGENI_AGENT_WAS_UPGRADED" = "1" ]; then
    "$_service_bin" start --restart || _start_status=$?
    if [ "$_start_status" -eq 0 ]; then
      log "connected and running in the background (upgraded service activated)"
      return 0
    fi
  else
    "$_service_bin" start || _start_status=$?
    if [ "$_start_status" -eq 0 ]; then
      log "connected and running in the background"
      return 0
    fi
  fi
  log "could not start the background agent (exit status $_start_status); connection is saved"
  log "run Opengeni Runner in the foreground with: $_service_bin run"
}

# A failed connection leaves the background agent as it was: one that was
# running keeps running.
connection_failed() {
  die 9 "machine connection failed (opengeni-agent connect exited with status $1); the background agent was not changed"
}

# A re-install that replaced the binary restarts an agent already running from
# the old one, whether its service manager or a person started it. It never
# starts an agent that was not running. Success means one was restarted.
# Returns 0 when the running agent was restarted, 1 when none runs (or the
# binary did not change), and 2 when an agent runs but could not be restarted.
restart_running_agent() {
  _restart_bin="$1"
  [ "$OPENGENI_AGENT_WAS_UPGRADED" = "1" ] || return 1
  _restart_status=0
  log "restarting opengeni-agent if it is running…"
  _restart_out=$("$_restart_bin" restart 2>&1) || _restart_status=$?
  # 3: no agent is running, which needs no message.
  [ "$_restart_status" -eq 3 ] && return 1
  [ -n "$_restart_out" ] && printf '%s\n' "$_restart_out"
  [ "$_restart_status" -eq 0 ] && return 0
  log "the running agent keeps the earlier version until it is restarted"
  return 2
}

# Connect and leave the machine online in the background.
finish() {
  _bin="$1"
  echo ""
  if [ -n "${OPENGENI_ENROLL_TOKEN:-}" ]; then
    log "non-interactive connection (OPENGENI_ENROLL_TOKEN set)"
    # Forward OPENGENI_API_URL explicitly so the exchange targets THIS deployment
    # even when the agent's env-inherit path is
    # ever bypassed. The agent also reads $OPENGENI_API_URL via clap, so the env
    # alone would suffice — this is belt-and-suspenders. The workspace is encoded
    # in the token, so no --workspace-id is needed on this path. A supplied token
    # is an explicit request for this connection. The multi-connection store
    # upserts only this deployment/workspace and preserves every other link.
    if [ -n "${OPENGENI_API_URL:-}" ]; then
      "$_bin" --api-url "$OPENGENI_API_URL" connect --token "$OPENGENI_ENROLL_TOKEN" --non-interactive \
        || connection_failed $?
    else
      "$_bin" connect --token "$OPENGENI_ENROLL_TOKEN" --non-interactive || connection_failed $?
    fi
    start_background_agent "$_bin"
    return 0
  fi

  # Concise post-install: at most 3 short lines, one clear next command. The
  # always-on service + uninstall hints fold into a single `--help` pointer.
  #
  # The interactive device-flow connection needs the workspace id (and, for a
  # non-default deployment, the api url). When this ran as `curl | sh`, those env
  # vars existed ONLY for this piped process — they do NOT survive into the user's
  # shell, and the pipe has no TTY so we cannot connect here. So a bare `connect`
  # they paste later would fail with "connection requires a workspace id". When we
  # know them, bake them into the printed command so the copy-paste is correct;
  # otherwise the single next step is exactly `opengeni-agent connect`.
  _enroll_env=""
  if [ -n "${OPENGENI_WORKSPACE_ID:-}" ]; then
    _enroll_env="OPENGENI_WORKSPACE_ID=$OPENGENI_WORKSPACE_ID"
  fi
  if [ -n "${OPENGENI_API_URL:-}" ]; then
    if [ -n "$_enroll_env" ]; then
      _enroll_env="$_enroll_env OPENGENI_API_URL=$OPENGENI_API_URL"
    else
      _enroll_env="OPENGENI_API_URL=$OPENGENI_API_URL"
    fi
  fi
  # A workspace-scoped web command can complete the device flow immediately even
  # though the installer itself arrived over a pipe: the agent prints the code
  # and polls while the user approves it in the browser.
  if [ -n "${OPENGENI_WORKSPACE_ID:-}" ]; then
    if [ -n "${OPENGENI_API_URL:-}" ]; then
      "$_bin" --api-url "$OPENGENI_API_URL" connect --workspace-id "$OPENGENI_WORKSPACE_ID" \
        || connection_failed $?
    else
      "$_bin" connect --workspace-id "$OPENGENI_WORKSPACE_ID" || connection_failed $?
    fi
    start_background_agent "$_bin"
    return 0
  fi

  _restarted=0
  restart_running_agent "$_bin" || _restarted=$?
  if [ "$_restarted" -eq 0 ]; then
    printf '%s\n' "Status, foreground mode, uninstall, and more: $_bin --help"
    return 0
  fi

  printf '%s\n' "Opengeni Runner installed."
  if [ "$_restarted" -eq 2 ]; then
    # The running agent is already connected; it only needs a restart, and
    # `restart` printed how for this agent (app, service or by hand).
    printf '%s\n' "Next: restart the running opengeni-agent as described above."
  elif [ -n "$_enroll_env" ]; then
    printf '%s\n' "Next: $_enroll_env $_bin connect && $_bin start"
  else
    printf '%s\n' "Next: $_bin connect && $_bin start"
  fi
  printf '%s\n' "Status, foreground mode, uninstall, and more: $_bin --help"
}

# Run the installer — UNLESS sourced with OPENGENI_INSTALL_LIB=1, which lets the
# darwin bundle-assembly simulation (agent/install/test/macos-bundle-sim.sh) load
# these helper functions and exercise them with mocked codesign/security/xattr,
# without the network download + real install. A normal `curl … | sh` never sets it.
if [ "${OPENGENI_INSTALL_LIB:-0}" != "1" ]; then
  main "$@"
fi
