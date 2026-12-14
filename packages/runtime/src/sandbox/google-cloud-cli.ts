/**
 * The Google Cloud CLI on first use.
 *
 * gcloud signs in by itself from the workspace's GCP identity: run
 * credentials point CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE at the workload
 * identity federation configuration, so it needs no `gcloud auth login`.
 * A box whose image has no gcloud gets it on the first `gcloud` command: when
 * run credentials carry a GCP identity, the runtime puts this `gcloud` first
 * on the command PATH (beside its `az`, see azure-cli-sign-in.ts). With a
 * gcloud already on PATH it only runs that one. Otherwise it downloads the
 * pinned release archive from Google, checks its SHA-256, and unpacks only
 * the core CLI (no gsutil, bq or anthoscli, and no bundled Python when the
 * box's own python3 is one gcloud supports) into a per-box cache outside the
 * workspace (`/var/cache/opengeni`, or a private directory under `/var/tmp`
 * for a non-root user), so it never reaches archives or snapshots, and every
 * later command and chat in the box reuses it. The install, lock wait
 * included, gives up after 180 seconds with the reason on stderr; a failure
 * is reported again without retrying for a minute. Boxes without a GCP
 * identity never run it.
 */

import { AZURE_CLI_WRAPPER_PROBE } from "./azure-cli-sign-in";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export const GOOGLE_CLOUD_CLI_CREDENTIAL_VARIABLE = "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE";

/**
 * The release a box without gcloud installs on first use, with the SHA-256
 * of each Linux archive. The cache directory carries the version, so a new
 * release installs beside, never over, a running one.
 */
export const GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION = "595.0.0";
export const GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES = {
  x86_64: "74261a128caf8741c2b6aefff463cc452d2d39c0ece612b8d105a50526853134",
  arm: "3b18e6179c79ec5b29b8adc4b8b4084f80c2d59cdd2d438bcc3cd0f960808895",
} as const;

/** Where boxes keep the CLI they install: the first private one that works. */
export const GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES =
  '/var/cache/opengeni/google-cloud-cli "/var/tmp/opengeni-google-cloud-cli-$(id -u)"';

/** The `gcloud` wrapper. Holds no credential: gcloud reads them from the environment. */
export function googleCloudCliWrapper(): string {
  return [
    "#!/bin/sh",
    "# Opengeni: installs the Google Cloud CLI on first use.",
    `[ "\${1:-}" != ${AZURE_CLI_WRAPPER_PROBE} ] || exit 0`,
    "set -u",
    'opengeni_gc_bin="$(dirname -- "$0")"',
    'opengeni_gc_bin_real="$(cd "$opengeni_gc_bin" && pwd -P)"',
    // The next gcloud runs without this directory on PATH, so nothing it
    // starts finds this wrapper again.
    "opengeni_gc_real=",
    "opengeni_gc_path=",
    'opengeni_gc_ifs="$IFS"',
    "IFS=:",
    "for opengeni_gc_dir in $PATH; do",
    '  [ "$opengeni_gc_dir" != "$opengeni_gc_bin" ] && [ "$opengeni_gc_dir" != "$opengeni_gc_bin_real" ] || continue',
    '  [ "$(cd "${opengeni_gc_dir:-.}" 2>/dev/null && pwd -P)" != "$opengeni_gc_bin_real" ] || continue',
    '  opengeni_gc_path="${opengeni_gc_path:+$opengeni_gc_path:}$opengeni_gc_dir"',
    '  [ -z "$opengeni_gc_real" ] || continue',
    '  if [ -x "${opengeni_gc_dir:-.}/gcloud" ] && [ ! -d "${opengeni_gc_dir:-.}/gcloud" ] && ! grep -qsF -- \'real command not found on PATH\' "${opengeni_gc_dir:-.}/gcloud"; then opengeni_gc_real="${opengeni_gc_dir:-.}/gcloud"; fi',
    "done",
    'IFS="$opengeni_gc_ifs"',
    'PATH="$opengeni_gc_path"',
    "export PATH",
    '[ -z "$opengeni_gc_real" ] || exec "$opengeni_gc_real" "$@"',
    "",
    `opengeni_gc_version=${shellQuote(GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION)}`,
    "opengeni_gc_caches() {",
    // OPENGENI_GOOGLE_CLOUD_CLI_CACHE replaces them (tests): one path, no spaces.
    `  printf '%s\\n' \${OPENGENI_GOOGLE_CLOUD_CLI_CACHE:-${GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES}}`,
    "}",
    "",
    // The CLI this box installed earlier, in a directory only this user owns.
    "opengeni_gc_installed() {",
    "  for opengeni_gc_found in $(opengeni_gc_caches); do",
    '    if [ -d "$opengeni_gc_found" ] && [ ! -L "$opengeni_gc_found" ] && [ -O "$opengeni_gc_found" ] && [ -x "$opengeni_gc_found/$opengeni_gc_version/bin/gcloud" ]; then',
    '      opengeni_gc_installed_bin="$opengeni_gc_found/$opengeni_gc_version/bin"',
    "      return 0",
    "    fi",
    "  done",
    "  return 1",
    "}",
    "",
    "opengeni_gc_left() {",
    "  opengeni_gc_left=$((opengeni_gc_deadline - $(date +%s)))",
    '  [ "$opengeni_gc_left" -gt 0 ]',
    "}",
    "",
    // timeout ends the command at the deadline, with KILL 2 seconds after
    // TERM; what is left of its process group then goes too, and past the
    // deadline it reports a timeout. The command writes to a file, so a caller
    // reading its output never waits on a process it started.
    "opengeni_gc_bounded() {",
    "  opengeni_gc_left || return 124",
    // Installs refuse to start without timeout, so this always has it.
    "  if command -v timeout >/dev/null 2>&1; then",
    '    opengeni_gc_log="$(mktemp 2>/dev/null)" || opengeni_gc_log=/dev/null',
    '    timeout -k 2 "$opengeni_gc_left" "$@" >"$opengeni_gc_log" 2>&1 9>&- &',
    "    opengeni_gc_timeout=$!",
    '    wait "$opengeni_gc_timeout"',
    "    opengeni_gc_ran=$?",
    '    if [ "$opengeni_gc_ran" -ne 0 ] && ! opengeni_gc_left; then',
    '      kill -s KILL -- "-$opengeni_gc_timeout" 2>/dev/null || :',
    "      opengeni_gc_ran=124",
    "    fi",
    '    [ "$opengeni_gc_log" = /dev/null ] || { cat "$opengeni_gc_log"; rm -f -- "$opengeni_gc_log"; }',
    '    return "$opengeni_gc_ran"',
    "  fi",
    "  return 127",
    "}",
    "",
    // flock where the box has it, otherwise a lock directory, so two first
    // commands install it once. A command that has to wait says so once ($1).
    "opengeni_gc_lock() {",
    "  if command -v flock >/dev/null 2>&1; then",
    '    exec 9>"$opengeni_gc_cache/.install.lock"',
    "    flock -n 9 && return 0",
    "    printf '%s\\n' \"$1\" >&2",
    '    opengeni_gc_left && flock -w "$opengeni_gc_left" 9 && return 0',
    "  else",
    '    opengeni_gc_lock_dir="$opengeni_gc_cache/.install.lockdir"',
    "    opengeni_gc_lock_said=",
    "    while :; do",
    '      if mkdir "$opengeni_gc_lock_dir" 2>/dev/null; then',
    "        trap 'rmdir \"$opengeni_gc_lock_dir\" 2>/dev/null || :' EXIT",
    "        return 0",
    "      fi",
    '      if find "$opengeni_gc_lock_dir" -prune -mmin +5 -print 2>/dev/null | grep -q . &&',
    '        mv "$opengeni_gc_lock_dir" "$opengeni_gc_lock_dir.stale.$$" 2>/dev/null; then',
    '        rm -rf -- "$opengeni_gc_lock_dir.stale.$$"',
    "        continue",
    "      fi",
    '      [ -n "$opengeni_gc_lock_said" ] || { opengeni_gc_lock_said=1; printf \'%s\\n\' "$1" >&2; }',
    "      opengeni_gc_left || break",
    "      sleep 1",
    "    done",
    "  fi",
    "  return 1",
    "}",
    "",
    // Single-quotes a value for a shell script this one writes.
    "opengeni_gc_quote() {",
    String.raw`  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"`,
    "}",
    "",
    // It failed within the last minute: repeat why instead of trying again.
    "opengeni_gc_failed_recently() {",
    '  [ -n "$(find "$opengeni_gc_cache/.install-failed-$opengeni_gc_version" -mmin -1 2>/dev/null)" ] || return 1',
    '  cat "$opengeni_gc_cache/.install-failed-$opengeni_gc_version" >&2',
    "}",
    "",
    "opengeni_gc_install_fail() {",
    '  printf \'gcloud: Opengeni could not install the Google Cloud CLI: %s\\nInstall it from https://cloud.google.com/sdk/docs/install\\n\' "$1" > "$opengeni_gc_cache/.install-failed.$$"',
    '  mv -f "$opengeni_gc_cache/.install-failed.$$" "$opengeni_gc_cache/.install-failed-$opengeni_gc_version"',
    '  cat "$opengeni_gc_cache/.install-failed-$opengeni_gc_version" >&2',
    '  rm -rf -- "$opengeni_gc_stage"',
    "  return 1",
    "}",
    "",
    // Downloads and unpacks it apart and moves it in complete, so a command
    // never runs a partial one.
    "opengeni_gc_install() {",
    // OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS shortens it (tests); 180 by default.
    '  opengeni_gc_seconds="${OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS:-180}"',
    '  case "$opengeni_gc_seconds" in ""|*[!0-9]*) opengeni_gc_seconds=180 ;; esac',
    "  opengeni_gc_deadline=$(($(date +%s) + opengeni_gc_seconds))",
    // Its deadline needs timeout (with -k), to end a step and what it started.
    "  if ! timeout -k 1 5 sh -c : 2>/dev/null; then",
    "    printf '%s\\n' 'gcloud: The Google Cloud CLI is not installed, and Opengeni needs the timeout command (coreutils) to install it.' 'Install it from https://cloud.google.com/sdk/docs/install' >&2",
    "    return 1",
    "  fi",
    "  opengeni_gc_cache=",
    "  for opengeni_gc_candidate in $(opengeni_gc_caches); do",
    '    if mkdir -p -- "$opengeni_gc_candidate" 2>/dev/null && [ ! -L "$opengeni_gc_candidate" ] && [ -O "$opengeni_gc_candidate" ] && chmod 0700 "$opengeni_gc_candidate" 2>/dev/null; then',
    '      opengeni_gc_cache="$opengeni_gc_candidate"',
    "      break",
    "    fi",
    "  done",
    '  if [ -z "$opengeni_gc_cache" ]; then',
    "    printf '%s\\n' 'gcloud: The Google Cloud CLI is not installed, and Opengeni found no private directory to install it in.' >&2",
    "    return 1",
    "  fi",
    "  opengeni_gc_stage=",
    "  ! opengeni_gc_failed_recently || return 1",
    '  case "$(uname -m)" in',
    `    x86_64|amd64) opengeni_gc_arch=x86_64; opengeni_gc_sha=${shellQuote(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.x86_64)} ;;`,
    `    aarch64|arm64) opengeni_gc_arch=arm; opengeni_gc_sha=${shellQuote(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.arm)} ;;`,
    "    *) printf 'gcloud: The Google Cloud CLI is not installed, and Opengeni has no release for this machine (%s).\\n' \"$(uname -m)\" >&2; return 1 ;;",
    "  esac",
    "  if ! opengeni_gc_lock 'gcloud: Another command is installing the Google Cloud CLI for this box. Waiting for it to finish.'; then",
    "    printf '%s\\n' 'gcloud: Another command is still installing the Google Cloud CLI. Run this one again shortly.' >&2",
    "    return 1",
    "  fi",
    // A command that waited takes what the other one left: the CLI, or why
    // it failed.
    "  ! opengeni_gc_installed || return 0",
    "  ! opengeni_gc_failed_recently || return 1",
    '  printf \'gcloud: The Google Cloud CLI is not installed in this box. Opengeni is installing gcloud %s from Google, once for this box (up to %s seconds).\\n\' "$opengeni_gc_version" "$opengeni_gc_seconds" >&2',
    // No other install runs while this one holds the lock: what an
    // interrupted one left goes.
    '  rm -rf -- "$opengeni_gc_cache/$opengeni_gc_version" "$opengeni_gc_cache"/.stage-*',
    '  opengeni_gc_stage="$opengeni_gc_cache/.stage-$$"',
    '  mkdir -p -- "$opengeni_gc_stage/bin" || { opengeni_gc_install_fail "could not create $opengeni_gc_stage"; return 1; }',
    '  opengeni_gc_archive="$opengeni_gc_stage/gcloud.tar.gz"',
    '  opengeni_gc_url="https://dl.google.com/dl/cloudsdk/channels/rapid/downloads/google-cloud-cli-$opengeni_gc_version-linux-$opengeni_gc_arch.tar.gz"',
    "  if command -v curl >/dev/null 2>&1; then",
    '    opengeni_gc_output="$(opengeni_gc_bounded curl -fsSL --proto =https -o "$opengeni_gc_archive" "$opengeni_gc_url" 2>&1)"',
    "  elif command -v wget >/dev/null 2>&1; then",
    '    opengeni_gc_output="$(opengeni_gc_bounded wget -q -O "$opengeni_gc_archive" "$opengeni_gc_url" 2>&1)"',
    "  else",
    '    opengeni_gc_install_fail "the box has neither curl nor wget to download it."',
    "    return 1",
    "  fi",
    "  opengeni_gc_status=$?",
    '  [ "$opengeni_gc_status" -ne 124 ] || { opengeni_gc_install_fail "it did not finish within $opengeni_gc_seconds seconds."; return 1; }',
    '  [ "$opengeni_gc_status" -eq 0 ] || { opengeni_gc_install_fail "the download failed: $opengeni_gc_output"; return 1; }',
    '  opengeni_gc_sum="$({ sha256sum "$opengeni_gc_archive" 2>/dev/null || shasum -a 256 "$opengeni_gc_archive" 2>/dev/null; } | cut -d \' \' -f 1)"',
    '  [ "$opengeni_gc_sum" = "$opengeni_gc_sha" ] || { opengeni_gc_install_fail "the download does not match its pinned SHA-256."; return 1; }',
    // gcloud runs on the box's own python3 when it is one gcloud supports,
    // so the bundled Python stays out; otherwise it uses the bundled one.
    "  opengeni_gc_python=",
    "  opengeni_gc_skip_python=",
    "  opengeni_gc_status=1",
    "  if command -v python3 >/dev/null 2>&1; then",
    "    opengeni_gc_bounded python3 -c 'import sys; sys.exit(0 if (3, 10) <= sys.version_info[:2] <= (3, 14) else 1)' >/dev/null 2>&1",
    "    opengeni_gc_status=$?",
    "  fi",
    '  [ "$opengeni_gc_status" -ne 124 ] || { opengeni_gc_install_fail "it did not finish within $opengeni_gc_seconds seconds."; return 1; }',
    '  if [ "$opengeni_gc_status" -eq 0 ]; then',
    '    opengeni_gc_python="$(opengeni_gc_quote "$(readlink -f "$(command -v python3)" 2>/dev/null || command -v python3)")"',
    "    opengeni_gc_skip_python=--exclude=google-cloud-sdk/platform/bundledpythonunix",
    "  fi",
    '  opengeni_gc_output="$(opengeni_gc_bounded tar -xzf "$opengeni_gc_archive" -C "$opengeni_gc_stage" --no-same-owner --exclude=google-cloud-sdk/platform/gsutil --exclude=google-cloud-sdk/platform/bq --exclude=google-cloud-sdk/bin/gsutil --exclude=google-cloud-sdk/bin/bq --exclude=google-cloud-sdk/bin/anthoscli $opengeni_gc_skip_python 2>&1)"',
    "  opengeni_gc_status=$?",
    '  [ "$opengeni_gc_status" -ne 124 ] || { opengeni_gc_install_fail "it did not finish within $opengeni_gc_seconds seconds."; return 1; }',
    '  if [ "$opengeni_gc_status" -ne 0 ]; then',
    '    opengeni_gc_install_fail "it could not be unpacked: $(printf \'%s\\n\' "$opengeni_gc_output" | tail -n 20)"',
    "    return 1",
    "  fi",
    '  rm -f -- "$opengeni_gc_archive"',
    // Runs the unpacked CLI wherever the directory is, so it works once moved.
    "  {",
    "    printf '%s\\n' '#!/bin/sh' '# Opengeni: the Google Cloud CLI, installed on first use.'",
    '    [ -z "$opengeni_gc_python" ] || printf \'[ -n "${CLOUDSDK_PYTHON:-}" ] || ! [ -x %s ] || { CLOUDSDK_PYTHON=%s; export CLOUDSDK_PYTHON; }\\n\' "$opengeni_gc_python" "$opengeni_gc_python"',
    "    printf '%s\\n' 'CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK=1' 'export CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK' 'exec \"$(dirname -- \"$0\")/../google-cloud-sdk/bin/gcloud\" \"$@\"'",
    '  } > "$opengeni_gc_stage/bin/gcloud" && chmod 0700 "$opengeni_gc_stage/bin/gcloud" || { opengeni_gc_install_fail "could not write $opengeni_gc_stage/bin/gcloud"; return 1; }',
    // Proves it runs, with a throwaway configuration.
    '  opengeni_gc_output="$(opengeni_gc_bounded env CLOUDSDK_CONFIG="$opengeni_gc_stage/.config" "$opengeni_gc_stage/bin/gcloud" version 2>&1)"',
    "  opengeni_gc_status=$?",
    '  [ "$opengeni_gc_status" -ne 124 ] || { opengeni_gc_install_fail "it did not finish within $opengeni_gc_seconds seconds."; return 1; }',
    '  if [ "$opengeni_gc_status" -ne 0 ]; then',
    '    opengeni_gc_install_fail "it was installed but does not run: $(printf \'%s\\n\' "$opengeni_gc_output" | tail -n 20)"',
    "    return 1",
    "  fi",
    '  rm -rf -- "$opengeni_gc_stage/.config"',
    '  mv -- "$opengeni_gc_stage" "$opengeni_gc_cache/$opengeni_gc_version" || { opengeni_gc_install_fail "could not move it to $opengeni_gc_cache/$opengeni_gc_version"; return 1; }',
    '  rm -f -- "$opengeni_gc_cache/.install-failed-$opengeni_gc_version"',
    "}",
    "",
    // Only with the workspace's GCP identity is the CLI installed on first
    // use (in a subshell, so its lock is released before gcloud runs).
    `if opengeni_gc_installed || { [ -n "\${${GOOGLE_CLOUD_CLI_CREDENTIAL_VARIABLE}:-}" ] && (umask 077 && opengeni_gc_install) && opengeni_gc_installed; }; then`,
    '  exec "$opengeni_gc_installed_bin/gcloud" "$@"',
    "fi",
    `[ -n "\${${GOOGLE_CLOUD_CLI_CREDENTIAL_VARIABLE}:-}" ] || printf '%s\\n' 'gcloud: real command not found on PATH' >&2`,
    "exit 127",
    "",
  ].join("\n");
}
