/**
 * Automatic Azure CLI sign-in from a federated token file.
 *
 * The Azure CLI cannot redeem a federated token file by itself: it needs an
 * explicit `az login --federated-token`, and it keeps redeeming the assertion
 * it was given, which fails once that assertion expires (azure-cli#28708).
 * When run credentials deliver AZURE_FEDERATED_TOKEN_FILE, the runtime puts
 * this `az` first on the command PATH. Before running the real `az`, it signs
 * in again whenever the file holds a token it has not signed in with, so a
 * renewed token keeps `az` working for as long as the chat runs.
 *
 * The sign-in state lives in the chat's run-credential directory under /tmp,
 * outside the workspace, so it never reaches archives or snapshots, and it is
 * removed with the credentials. Each identity (tenant, client, subscription)
 * gets its own CLI directory below it, so a command never reads a sign-in
 * for another identity, even one that a command started before the settings
 * changed is still making, and none is removed while a command may use it:
 * all of them go with the credentials.
 * A person's own successful `az login` as another identity, or `az logout`,
 * turns automatic sign-in off for that identity. A sign-in that fails never
 * blocks the command: `az` still runs (commands such as `az repos` do not
 * need it), with the reason on stderr, and the same token is tried again
 * after a minute. The sign-in happens in a separate directory and replaces
 * the CLI's files only once it holds the workspace's subscription, so a
 * refused or partial sign-in never does. The whole optional sign-in, lock
 * wait included, gives up after 45 seconds, and the command runs then.
 *
 * A box whose image has no Azure CLI (the desktop image leaves it out) gets
 * it on the first `az` command: the wrapper installs a pinned azure-cli from
 * PyPI into a per-box cache outside the workspace (`/var/cache/opengeni`, or
 * a private directory under `/var/tmp` for a non-root user), so it never
 * reaches archives or snapshots, and every later command and chat in the box
 * reuses it. It runs only from this wrapper, so only when the workspace has
 * an Azure identity. The install, lock wait included, gives up after 180
 * seconds with the reason on stderr; a failure is reported again without
 * retrying for a minute.
 */

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export const AZURE_CLI_FEDERATED_TOKEN_VARIABLE = "AZURE_FEDERATED_TOKEN_FILE";

/**
 * The azure-cli release a box without the CLI installs on first use, and the
 * PyPI upload instant that freezes its dependencies (uv's --exclude-newer),
 * so every box resolves the same closure. The cache directory carries the
 * version, so a new release installs beside, never over, a running one.
 */
export const AZURE_CLI_ON_DEMAND_VERSION = "2.94.1";
export const AZURE_CLI_ON_DEMAND_EXCLUDE_NEWER = "2026-12-12T00:00:00Z";

/** Where boxes keep the CLI they install: the first private one that works. */
export const AZURE_CLI_ON_DEMAND_CACHE_DIRECTORIES =
  '/var/cache/opengeni/azure-cli "/var/tmp/opengeni-azure-cli-$(id -u)"';

export function azureCliConfigDirectory(root: string): string {
  return `${root}/azure-cli`;
}

export function runCredentialCommandDirectory(root: string): string {
  return `${root}/bin`;
}

/**
 * Where the `az` wrapper goes when the box mounts /tmp noexec: under HOME,
 * beside the box's other secret-free CLI wrappers. Shell-expanded, so it is
 * never quoted.
 */
export function runCredentialHomeCommandDirectory(sessionId: string): string {
  return `"\${HOME:-/workspace}"/.opengeni/run-credential-bin/${sessionId}`;
}

/** Makes the wrapper exit at once, to check the box can execute it. */
export const AZURE_CLI_WRAPPER_PROBE = "--opengeni-wrapper-probe";

/** The `az` wrapper. Holds no credential: it reads them from the environment. */
export function azureCliSignInWrapper(root: string): string {
  return [
    "#!/bin/sh",
    "# Opengeni: signs the Azure CLI in with the workspace's federated token.",
    `[ "\${1:-}" != ${AZURE_CLI_WRAPPER_PROBE} ] || exit 0`,
    "set -u",
    `opengeni_az_config=${shellQuote(azureCliConfigDirectory(root))}`,
    // Wherever this copy runs from (under /tmp, or under HOME on a box that
    // mounts /tmp noexec).
    'opengeni_az_bin="$(dirname -- "$0")"',
    'opengeni_az_bin_real="$(cd "$opengeni_az_bin" && pwd -P)"',
    // The next az runs without this directory on PATH: another wrapper that
    // runs "the next az on PATH" (the box's Git CLI wrapper) must not find
    // this one again.
    "opengeni_az_real=",
    "opengeni_az_path=",
    'opengeni_az_ifs="$IFS"',
    "IFS=:",
    "for opengeni_az_dir in $PATH; do",
    '  [ "$opengeni_az_dir" != "$opengeni_az_bin" ] && [ "$opengeni_az_dir" != "$opengeni_az_bin_real" ] || continue',
    '  [ "$(cd "${opengeni_az_dir:-.}" 2>/dev/null && pwd -P)" != "$opengeni_az_bin_real" ] || continue',
    '  opengeni_az_path="${opengeni_az_path:+$opengeni_az_path:}$opengeni_az_dir"',
    '  [ -z "$opengeni_az_real" ] || continue',
    '  if [ -x "${opengeni_az_dir:-.}/az" ] && [ ! -d "${opengeni_az_dir:-.}/az" ]; then opengeni_az_real="${opengeni_az_dir:-.}/az"; fi',
    "done",
    'IFS="$opengeni_az_ifs"',
    'PATH="$opengeni_az_path"',
    "export PATH",
    "",
    // Signed in with this token, and the CLI still holds that sign-in (not
    // after `az account clear`).
    "opengeni_az_current() {",
    '  [ "$(cat "$opengeni_az_config/.opengeni-sign-in" 2>/dev/null || :)" = "$opengeni_az_stamp" ] &&',
    '    grep -qF -- "$AZURE_CLIENT_ID" "$opengeni_az_config/azureProfile.json" 2>/dev/null',
    "}",
    "",
    // This token failed within the last minute: repeat why instead of trying
    // again on every command. After that it is tried again (a role assignment
    // may have taken effect).
    "opengeni_az_failed() {",
    '  [ "$(head -n 1 "$opengeni_az_config/.opengeni-sign-in-failed" 2>/dev/null || :)" = "$opengeni_az_stamp" ] || return 1',
    '  [ -n "$(find "$opengeni_az_config/.opengeni-sign-in-failed" -mmin -1 2>/dev/null)" ] || return 1',
    '  tail -n +2 "$opengeni_az_config/.opengeni-sign-in-failed" >&2',
    "}",
    "",
    "opengeni_az_fail() {",
    '  printf \'%s\\n\' "$opengeni_az_stamp" "$1" "$2" > "$opengeni_az_config/.opengeni-sign-in-failed.$$"',
    '  mv -f "$opengeni_az_config/.opengeni-sign-in-failed.$$" "$opengeni_az_config/.opengeni-sign-in-failed"',
    '  printf \'%s\\n\' "$1" "$2" >&2',
    "}",
    "",
    // One deadline for the whole optional sign-in (or install), lock wait
    // included, so a stalled one cannot use up the command's own time.
    "opengeni_az_left() {",
    "  opengeni_az_left=$((opengeni_az_deadline - $(date +%s)))",
    '  [ "$opengeni_az_left" -gt 0 ]',
    "}",
    "",
    // timeout ends the command at the deadline, with KILL 2 seconds after
    // TERM; what is left of its process group then goes too, and past the
    // deadline it reports a timeout. The command writes to a file, so a caller
    // reading its output never waits on a process it started.
    "opengeni_az_bounded() {",
    "  opengeni_az_left || return 124",
    // Without timeout (installs refuse to start then) it runs unbounded.
    "  if command -v timeout >/dev/null 2>&1; then",
    '    opengeni_az_log="$(mktemp 2>/dev/null)" || opengeni_az_log=/dev/null',
    '    timeout -k 2 "$opengeni_az_left" "$@" >"$opengeni_az_log" 2>&1 9>&- &',
    "    opengeni_az_timeout=$!",
    '    wait "$opengeni_az_timeout"',
    "    opengeni_az_ran=$?",
    '    if [ "$opengeni_az_ran" -ne 0 ] && ! opengeni_az_left; then',
    '      kill -s KILL -- "-$opengeni_az_timeout" 2>/dev/null || :',
    "      opengeni_az_ran=124",
    "    fi",
    '    [ "$opengeni_az_log" = /dev/null ] || { cat "$opengeni_az_log"; rm -f -- "$opengeni_az_log"; }',
    '    return "$opengeni_az_ran"',
    "  fi",
    '  "$@" 9>&-',
    "}",
    "",
    // flock where the box has it, otherwise a lock directory. Automatic and
    // manual sign-ins take it alike, so neither overwrites the other. $1 is
    // the lock's path without its .lock or .lockdir suffix.
    "opengeni_az_lock() {",
    "  if command -v flock >/dev/null 2>&1; then",
    '    exec 9>"$1.lock"',
    "    flock -n 9 && return 0",
    '    [ -z "${2:-}" ] || printf \'%s\\n\' "$2" >&2',
    '    opengeni_az_left && flock -w "$opengeni_az_left" 9 && return 0',
    "  else",
    '    opengeni_az_lock_dir="$1.lockdir"',
    "    opengeni_az_lock_said=",
    "    while :; do",
    '      if mkdir "$opengeni_az_lock_dir" 2>/dev/null; then',
    "        trap 'rmdir \"$opengeni_az_lock_dir\" 2>/dev/null || :' EXIT",
    "        return 0",
    "      fi",
    '      if find "$opengeni_az_lock_dir" -prune -mmin +5 -print 2>/dev/null | grep -q . &&',
    '        mv "$opengeni_az_lock_dir" "$opengeni_az_lock_dir.stale.$$" 2>/dev/null; then',
    '        rm -rf -- "$opengeni_az_lock_dir.stale.$$"',
    "        continue",
    "      fi",
    '      [ -n "$opengeni_az_lock_said" ] || [ -z "${2:-}" ] || { opengeni_az_lock_said=1; printf \'%s\\n\' "$2" >&2; }',
    "      opengeni_az_left || break",
    "      sleep 1",
    "    done",
    "  fi",
    "  return 1",
    "}",
    "",
    // The CLI this box installed earlier, in a directory only this user owns.
    `opengeni_az_version=${shellQuote(AZURE_CLI_ON_DEMAND_VERSION)}`,
    "opengeni_az_caches() {",
    // OPENGENI_AZURE_CLI_CACHE replaces them (tests): one path, no spaces.
    `  printf '%s\\n' \${OPENGENI_AZURE_CLI_CACHE:-${AZURE_CLI_ON_DEMAND_CACHE_DIRECTORIES}}`,
    "}",
    "",
    "opengeni_az_installed() {",
    "  for opengeni_az_found in $(opengeni_az_caches); do",
    '    if [ -d "$opengeni_az_found" ] && [ ! -L "$opengeni_az_found" ] && [ -O "$opengeni_az_found" ] && [ -x "$opengeni_az_found/$opengeni_az_version/bin/az" ]; then',
    '      opengeni_az_installed_bin="$opengeni_az_found/$opengeni_az_version/bin"',
    "      return 0",
    "    fi",
    "  done",
    "  return 1",
    "}",
    "",
    // The box's own CLI wrapper (the Git CLI wrapper) only runs the next az
    // on PATH, so the CLI is missing when nothing else is there.
    "opengeni_az_missing() {",
    "  IFS=:",
    "  for opengeni_az_dir in $opengeni_az_path; do",
    '    opengeni_az_candidate="${opengeni_az_dir:-.}/az"',
    '    if [ -x "$opengeni_az_candidate" ] && [ ! -d "$opengeni_az_candidate" ] && ! grep -qsF -- \'real command not found on PATH\' "$opengeni_az_candidate"; then',
    '      IFS="$opengeni_az_ifs"',
    "      return 1",
    "    fi",
    "  done",
    '  IFS="$opengeni_az_ifs"',
    "}",
    "",
    // It failed within the last minute: repeat why instead of trying again
    // on every command.
    "opengeni_az_failed_recently() {",
    '  [ -n "$(find "$opengeni_az_cache/.install-failed-$opengeni_az_version" -mmin -1 2>/dev/null)" ] || return 1',
    '  cat "$opengeni_az_cache/.install-failed-$opengeni_az_version" >&2',
    "}",
    "",
    "opengeni_az_install_fail() {",
    '  printf \'az: Opengeni could not install the Azure CLI: %s\\nInstall it with: python3 -m pip install azure-cli\\n\' "$1" > "$opengeni_az_cache/.install-failed.$$"',
    '  mv -f "$opengeni_az_cache/.install-failed.$$" "$opengeni_az_cache/.install-failed-$opengeni_az_version"',
    '  cat "$opengeni_az_cache/.install-failed-$opengeni_az_version" >&2',
    '  rm -rf -- "$opengeni_az_stage"',
    "  return 1",
    "}",
    "",
    // From PyPI only, into a virtual environment of the box's own Python. uv
    // reads no project or user config and none of its settings from the
    // environment (UV_*), so the project the command runs in can't change
    // where it installs from or which Python it uses. The download trusts the
    // box's own certificate store, as the images' uv config does (older uv
    // reads UV_NATIVE_TLS). The body is a subshell: the settings stay for the
    // az command itself.
    "opengeni_az_venv() (",
    "  if command -v uv >/dev/null 2>&1; then",
    "    for opengeni_az_uv_setting in $(env | grep '^UV_[A-Za-z0-9_]*=' | cut -d= -f1); do",
    '      unset "$opengeni_az_uv_setting"',
    "    done",
    '    opengeni_az_bounded env UV_PYTHON_DOWNLOADS=never uv venv --no-config --no-managed-python --quiet --python python3 "$opengeni_az_stage/venv" &&',
    `      opengeni_az_bounded env UV_PYTHON_DOWNLOADS=never UV_SYSTEM_CERTS=true UV_NATIVE_TLS=true uv pip install --no-config --quiet --no-cache --python "$opengeni_az_stage/venv/bin/python" --index-url https://pypi.org/simple --exclude-newer ${shellQuote(AZURE_CLI_ON_DEMAND_EXCLUDE_NEWER)} "azure-cli==$opengeni_az_version"`,
    "  else",
    '    opengeni_az_bounded python3 -m venv "$opengeni_az_stage/venv" &&',
    '      opengeni_az_bounded "$opengeni_az_stage/venv/bin/python" -m pip --isolated install --quiet --no-cache-dir --disable-pip-version-check --no-compile --index-url https://pypi.org/simple "azure-cli==$opengeni_az_version"',
    "  fi",
    ")",
    "",
    // Installs the CLI apart and moves it in complete, so a command never
    // runs a partial one, and two first commands install it once.
    "opengeni_az_install() {",
    // OPENGENI_AZURE_CLI_INSTALL_SECONDS shortens it (tests); 180 by default.
    '  opengeni_az_seconds="${OPENGENI_AZURE_CLI_INSTALL_SECONDS:-180}"',
    '  case "$opengeni_az_seconds" in ""|*[!0-9]*) opengeni_az_seconds=180 ;; esac',
    "  opengeni_az_deadline=$(($(date +%s) + opengeni_az_seconds))",
    // Its deadline needs timeout (with -k), to end a step and what it started.
    "  if ! timeout -k 1 5 sh -c : 2>/dev/null; then",
    "    printf '%s\\n' 'az: The Azure CLI is not installed, and Opengeni needs the timeout command (coreutils) to install it.' 'Install it with: python3 -m pip install azure-cli' >&2",
    "    return 1",
    "  fi",
    "  opengeni_az_cache=",
    "  for opengeni_az_candidate in $(opengeni_az_caches); do",
    '    if mkdir -p -- "$opengeni_az_candidate" 2>/dev/null && [ ! -L "$opengeni_az_candidate" ] && [ -O "$opengeni_az_candidate" ] && chmod 0700 "$opengeni_az_candidate" 2>/dev/null; then',
    '      opengeni_az_cache="$opengeni_az_candidate"',
    "      break",
    "    fi",
    "  done",
    '  if [ -z "$opengeni_az_cache" ]; then',
    "    printf '%s\\n' 'az: The Azure CLI is not installed, and Opengeni found no private directory to install it in.' 'Install it with: python3 -m pip install azure-cli' >&2",
    "    return 1",
    "  fi",
    "  opengeni_az_stage=",
    "  ! opengeni_az_failed_recently || return 1",
    "  if ! opengeni_az_lock \"$opengeni_az_cache/.install\" 'az: Another command is installing the Azure CLI for this box. Waiting for it to finish.'; then",
    "    printf '%s\\n' 'az: Another command is still installing the Azure CLI. Run this one again shortly.' >&2",
    "    return 1",
    "  fi",
    // A command that waited takes what the other one left: the CLI, or why
    // it failed.
    "  ! opengeni_az_installed || return 0",
    "  ! opengeni_az_failed_recently || return 1",
    '  printf \'az: The Azure CLI is not installed in this box. Opengeni is installing azure-cli %s from PyPI, once for this box (up to %s seconds).\\n\' "$opengeni_az_version" "$opengeni_az_seconds" >&2',
    // No other install runs while this one holds the lock: what an
    // interrupted one left goes.
    '  rm -rf -- "$opengeni_az_cache/$opengeni_az_version" "$opengeni_az_cache"/.stage-*',
    '  opengeni_az_stage="$opengeni_az_cache/.stage-$$"',
    '  mkdir -p -- "$opengeni_az_stage/bin" || { opengeni_az_install_fail "could not create $opengeni_az_stage"; return 1; }',
    '  opengeni_az_output="$(opengeni_az_venv 2>&1)"',
    "  opengeni_az_status=$?",
    '  if [ "$opengeni_az_status" -eq 124 ]; then',
    '    opengeni_az_install_fail "it did not finish within $opengeni_az_seconds seconds."',
    "    return 1",
    "  fi",
    '  if [ "$opengeni_az_status" -ne 0 ]; then',
    '    opengeni_az_install_fail "$(printf \'%s\\n\' "$opengeni_az_output" | tail -n 20)"',
    "    return 1",
    "  fi",
    // Runs the environment's Python wherever the directory is, so it works
    // once moved, never reading the box's PYTHONPATH or user packages. The
    // libraries' own syntax warnings, shown once as Python compiles them,
    // stay quiet.
    "  printf '%s\\n' '#!/bin/sh' '# Opengeni: the Azure CLI, installed on first use.' 'exec \"$(dirname -- \"$0\")/../venv/bin/python\" -W ignore::SyntaxWarning -Im azure.cli \"$@\"' > \"$opengeni_az_stage/bin/az\" &&",
    '    chmod 0700 "$opengeni_az_stage/bin/az" || { opengeni_az_install_fail "could not write $opengeni_az_stage/bin/az"; return 1; }',
    // Proves it runs (and compiles what a first command imports), with a
    // throwaway configuration.
    '  opengeni_az_output="$(opengeni_az_bounded env AZURE_CONFIG_DIR="$opengeni_az_stage/.config" AZURE_CORE_COLLECT_TELEMETRY=false "$opengeni_az_stage/bin/az" version --output none --only-show-errors 2>&1)"',
    "  opengeni_az_status=$?",
    '  [ "$opengeni_az_status" -ne 124 ] || { opengeni_az_install_fail "it did not finish within $opengeni_az_seconds seconds."; return 1; }',
    '  if [ "$opengeni_az_status" -ne 0 ]; then',
    '    opengeni_az_install_fail "it was installed but does not run: $(printf \'%s\\n\' "$opengeni_az_output" | tail -n 20)"',
    "    return 1",
    "  fi",
    '  rm -rf -- "$opengeni_az_stage/.config"',
    '  mv -- "$opengeni_az_stage" "$opengeni_az_cache/$opengeni_az_version" || { opengeni_az_install_fail "could not move it to $opengeni_az_cache/$opengeni_az_version"; return 1; }',
    '  rm -f -- "$opengeni_az_cache/.install-failed-$opengeni_az_version"',
    "}",
    "",
    // Only with the workspace's Azure identity is the CLI installed on first
    // use (in a subshell, so its lock is released before az runs). It goes
    // last on PATH, so the box's CLI wrapper still runs first and finds it.
    "if opengeni_az_missing; then",
    '  if opengeni_az_installed || { [ -n "${AZURE_FEDERATED_TOKEN_FILE:-}" ] && (umask 077 && opengeni_az_install) && opengeni_az_installed; }; then',
    '    PATH="${PATH:+$PATH:}$opengeni_az_installed_bin"',
    "    export PATH",
    '    [ -n "$opengeni_az_real" ] || opengeni_az_real="$opengeni_az_installed_bin/az"',
    '  elif [ -n "${AZURE_FEDERATED_TOKEN_FILE:-}" ]; then',
    "    exit 127",
    "  fi",
    "fi",
    'if [ -z "$opengeni_az_real" ]; then',
    "  printf '%s\\n' 'az: real command not found on PATH' >&2",
    "  exit 127",
    "fi",
    "",
    // Removes the automatic sign-in: the CLI's credentials and what they
    // were for.
    "opengeni_az_forget() {",
    '  rm -f -- "$opengeni_az_config/azureProfile.json" "$opengeni_az_config"/msal_token_cache.* "$opengeni_az_config"/service_principal_entries.* "$opengeni_az_config/msal_http_cache.bin" "$opengeni_az_config/.opengeni-sign-in"',
    "}",
    "",
    "opengeni_az_sign_in() {",
    '  [ ! -e "$opengeni_az_config/.opengeni-manual-sign-in" ] || return 0',
    // OPENGENI_AZURE_CLI_SIGN_IN_SECONDS shortens it (tests); 45 by default.
    '  opengeni_az_seconds="${OPENGENI_AZURE_CLI_SIGN_IN_SECONDS:-45}"',
    '  case "$opengeni_az_seconds" in ""|*[!0-9]*) opengeni_az_seconds=45 ;; esac',
    "  opengeni_az_deadline=$(($(date +%s) + opengeni_az_seconds))",
    '  opengeni_az_stamp="$(cksum < "$AZURE_FEDERATED_TOKEN_FILE") $opengeni_az_identity"',
    "  ! opengeni_az_current || return 0",
    "  ! opengeni_az_failed || return 0",
    // Another sign-in for this identity is still running: the command runs
    // with whatever sign-in the CLI holds.
    '  if ! opengeni_az_lock "$opengeni_az_config/.opengeni-sign-in"; then',
    "    printf '%s\\n' 'az: Opengeni is still signing the Azure CLI in, so this command runs without waiting for it.' >&2",
    "    return 0",
    "  fi",
    // Another command may have signed in, or someone signed in by hand,
    // while this one waited.
    '  [ ! -e "$opengeni_az_config/.opengeni-manual-sign-in" ] || return 0',
    "  ! opengeni_az_current || return 0",
    "  ! opengeni_az_failed || return 0",
    // Signs in apart, with the CLI's own settings (its cloud), and replaces
    // the CLI's sign-in only once it holds the workspace's subscription.
    '  opengeni_az_staging="$opengeni_az_config/.opengeni-staging"',
    '  if ! { rm -rf -- "$opengeni_az_staging" && mkdir "$opengeni_az_staging"; }; then',
    "    opengeni_az_fail 'Opengeni could not sign the Azure CLI in:' \"could not create $opengeni_az_staging\"",
    "    return 0",
    "  fi",
    '  cp -p "$opengeni_az_config/config" "$opengeni_az_config/clouds.config" "$opengeni_az_staging/" 2>/dev/null || :',
    // The token is read from the file (@path), so it is never in argv.
    '  if ! opengeni_az_output="$(opengeni_az_bounded env AZURE_CONFIG_DIR="$opengeni_az_staging" "$opengeni_az_real" login --service-principal --username "$AZURE_CLIENT_ID" --tenant "$AZURE_TENANT_ID" --federated-token "@$AZURE_FEDERATED_TOKEN_FILE" --allow-no-subscriptions --output none --only-show-errors 2>&1)"; then',
    '    rm -rf -- "$opengeni_az_staging"',
    "    opengeni_az_fail 'Opengeni could not sign the Azure CLI in with the workspace identity:' \"$opengeni_az_output\"",
    "    return 0",
    "  fi",
    '  if [ -n "${AZURE_SUBSCRIPTION_ID:-}" ] && ! opengeni_az_output="$(opengeni_az_bounded env AZURE_CONFIG_DIR="$opengeni_az_staging" "$opengeni_az_real" account set --subscription "$AZURE_SUBSCRIPTION_ID" --only-show-errors 2>&1)"; then',
    '    rm -rf -- "$opengeni_az_staging"',
    '    opengeni_az_fail "The workspace identity signed in, but it cannot use subscription $AZURE_SUBSCRIPTION_ID, so the Azure CLI stays signed out:" "$opengeni_az_output"',
    "    return 0",
    "  fi",
    // Each file is replaced in one rename, so a command reading the CLI's
    // files meanwhile sees the previous sign-in or this one.
    '  for opengeni_az_file in "$opengeni_az_config"/msal_token_cache.* "$opengeni_az_config"/service_principal_entries.* "$opengeni_az_config/msal_http_cache.bin" "$opengeni_az_config/azureProfile.json"; do',
    '    [ ! -e "$opengeni_az_file" ] || [ -e "$opengeni_az_staging/${opengeni_az_file##*/}" ] || rm -f -- "$opengeni_az_file"',
    "  done",
    '  for opengeni_az_file in "$opengeni_az_staging"/msal_token_cache.* "$opengeni_az_staging"/service_principal_entries.* "$opengeni_az_staging/msal_http_cache.bin" "$opengeni_az_staging/azureProfile.json"; do',
    '    [ ! -e "$opengeni_az_file" ] || mv -f -- "$opengeni_az_file" "$opengeni_az_config/" || {',
    "      opengeni_az_forget",
    '      rm -rf -- "$opengeni_az_staging"',
    "      opengeni_az_fail 'Opengeni could not sign the Azure CLI in:' \"could not move $opengeni_az_file\"",
    "      return 0",
    "    }",
    "  done",
    '  rm -rf -- "$opengeni_az_staging"',
    '  printf \'%s\\n\' "$opengeni_az_stamp" > "$opengeni_az_config/.opengeni-sign-in.$$"',
    '  mv -f "$opengeni_az_config/.opengeni-sign-in.$$" "$opengeni_az_config/.opengeni-sign-in"',
    '  rm -f -- "$opengeni_az_config/.opengeni-sign-in-failed"',
    "}",
    "",
    // Only the chat's own configuration: a command that chose another
    // AZURE_CONFIG_DIR keeps its own sign-in.
    'if [ "${AZURE_CONFIG_DIR:-}" = "$opengeni_az_config" ] && [ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_TENANT_ID:-}" ] && [ -r "${AZURE_FEDERATED_TOKEN_FILE:-}" ]; then',
    // Each identity (tenant, client and subscription) has its own CLI
    // directory, so a command never reads a sign-in for another one, even
    // one that a command started before the settings changed is still making.
    '  opengeni_az_identity="$AZURE_TENANT_ID $AZURE_CLIENT_ID ${AZURE_SUBSCRIPTION_ID:-}"',
    "  opengeni_az_key=\"$(printf '%s' \"$opengeni_az_identity\" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null || cksum; } | cut -d ' ' -f 1)\"",
    '  opengeni_az_profiles="$opengeni_az_config/profiles"',
    '  opengeni_az_config="$opengeni_az_profiles/$opengeni_az_key"',
    '  if ! (umask 077 && mkdir -p "$opengeni_az_config" && chmod 0700 "$opengeni_az_profiles/.." "$opengeni_az_profiles" "$opengeni_az_config"); then',
    "    printf '%s\\n' 'az: Opengeni could not prepare the Azure CLI directory, so the CLI is not signed in with the workspace identity.' >&2",
    '    exec "$opengeni_az_real" "$@"',
    "  fi",
    '  AZURE_CONFIG_DIR="$opengeni_az_config"',
    "  export AZURE_CONFIG_DIR",
    "  opengeni_az_help=",
    '  for opengeni_az_arg in "$@"; do',
    '    case "$opengeni_az_arg" in -h|--help) opengeni_az_help=1 ;; esac',
    "  done",
    '  case "${1:-}" in',
    "    ''|version|--version|help) ;;",
    // Commands that never use the Azure sign-in: Azure DevOps (its own
    // token), extensions, Bicep, local configuration.
    "    repos|devops|pipelines|boards|artifacts|extension|bicep|config|cloud|upgrade|find|init|interactive) ;;",
    "    login|logout)",
    '      [ -z "$opengeni_az_help" ] || exec "$opengeni_az_real" "$@"',
    // Longer than an automatic sign-in can hold the lock.
    "      opengeni_az_deadline=$(($(date +%s) + 60))",
    '      if ! opengeni_az_lock "$opengeni_az_config/.opengeni-sign-in"; then',
    "        printf 'az %s: Opengeni is still signing the Azure CLI in. Run it again.\\n' \"$1\" >&2",
    "        exit 1",
    "      fi",
    '      "$opengeni_az_real" "$@"',
    "      opengeni_az_status=$?",
    '      if [ "$opengeni_az_status" -eq 0 ]; then',
    "        opengeni_az_own=",
    '        if [ "$1" = login ]; then',
    '          for opengeni_az_arg in "$@"; do',
    '            case "$opengeni_az_arg" in *"$AZURE_CLIENT_ID"*) opengeni_az_own=1 ;; esac',
    "          done",
    "        fi",
    // A sign-in as the workspace's own identity keeps automatic sign-in on;
    // the next command signs in again from the renewed token file.
    '        if [ -n "$opengeni_az_own" ]; then',
    '          rm -f -- "$opengeni_az_config/.opengeni-sign-in" "$opengeni_az_config/.opengeni-sign-in-failed" "$opengeni_az_config/.opengeni-manual-sign-in"',
    "        else",
    '          : > "$opengeni_az_config/.opengeni-manual-sign-in"',
    "        fi",
    "      fi",
    '      exit "$opengeni_az_status"',
    "      ;;",
    "    *)",
    // In a subshell, so the lock is released before the real command runs.
    '      [ -n "$opengeni_az_help" ] || (umask 077 && opengeni_az_sign_in) || :',
    "      ;;",
    "  esac",
    "fi",
    'exec "$opengeni_az_real" "$@"',
    "",
  ].join("\n");
}
