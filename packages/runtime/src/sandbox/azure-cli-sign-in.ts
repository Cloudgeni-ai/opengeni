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
 * changed is still making; directories of identities no longer used are
 * removed once idle for ten minutes, and all of them with the credentials.
 * A person's own successful `az login` as another identity, or `az logout`,
 * turns automatic sign-in off for that identity. A sign-in that fails never
 * blocks the command: `az` still runs (commands such as `az repos` do not
 * need it), with the reason on stderr, and the same token is tried again
 * after a minute. The sign-in happens in a separate directory and replaces
 * the CLI's files only once it holds the workspace's subscription, so a
 * refused or partial sign-in never does. The whole optional sign-in, lock
 * wait included, gives up after 45 seconds, and the command runs then.
 */

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export const AZURE_CLI_FEDERATED_TOKEN_VARIABLE = "AZURE_FEDERATED_TOKEN_FILE";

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
    'if [ -z "$opengeni_az_real" ]; then',
    "  printf '%s\\n' 'az: real command not found on PATH' >&2",
    "  exit 127",
    "fi",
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
    // One deadline for the whole optional sign-in, lock wait included, so a
    // stalled sign-in cannot use up the command's own time.
    "opengeni_az_left() {",
    "  opengeni_az_left=$((opengeni_az_deadline - $(date +%s)))",
    '  [ "$opengeni_az_left" -gt 0 ]',
    "}",
    "",
    "opengeni_az_bounded() {",
    "  opengeni_az_left || return 124",
    "  if command -v timeout >/dev/null 2>&1; then",
    '    timeout "$opengeni_az_left" "$@"',
    "  else",
    '    "$@"',
    "  fi",
    "}",
    "",
    // flock where the box has it, otherwise a lock directory. Automatic and
    // manual sign-ins take it alike, so neither overwrites the other.
    "opengeni_az_lock() {",
    "  if command -v flock >/dev/null 2>&1; then",
    '    exec 9>"$opengeni_az_config/.opengeni-sign-in.lock"',
    '    opengeni_az_left && flock -w "$opengeni_az_left" 9 && return 0',
    "  else",
    '    opengeni_az_lock_dir="$opengeni_az_config/.opengeni-sign-in.lockdir"',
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
    "      opengeni_az_left || break",
    "      sleep 1",
    "    done",
    "  fi",
    "  return 1",
    "}",
    "",
    // Removes the automatic sign-in: the CLI's credentials and what they
    // were for.
    "opengeni_az_forget() {",
    '  rm -f -- "$opengeni_az_config/azureProfile.json" "$opengeni_az_config"/msal_token_cache.* "$opengeni_az_config"/service_principal_entries.* "$opengeni_az_config/msal_http_cache.bin" "$opengeni_az_config/.opengeni-sign-in"',
    "}",
    "",
    // Removes the sign-ins of identities the workspace no longer uses (its
    // settings changed) once idle, so a command still running as one keeps
    // it meanwhile. Commands with the current settings never read them.
    "opengeni_az_other() {",
    '  find "$opengeni_az_profiles" -mindepth 1 -maxdepth 1 -type d ! -name "$opengeni_az_key" -mmin +10 -exec rm -rf -- {} \\; 2>/dev/null || :',
    "}",
    "",
    "opengeni_az_sign_in() {",
    '  [ ! -e "$opengeni_az_config/.opengeni-manual-sign-in" ] || return 0',
    // OPENGENI_AZURE_CLI_SIGN_IN_SECONDS shortens it (tests); 45 by default.
    '  opengeni_az_seconds="${OPENGENI_AZURE_CLI_SIGN_IN_SECONDS:-45}"',
    '  case "$opengeni_az_seconds" in ""|*[!0-9]*) opengeni_az_seconds=45 ;; esac',
    "  opengeni_az_deadline=$(($(date +%s) + opengeni_az_seconds))",
    '  opengeni_az_stamp="$(cksum < "$AZURE_FEDERATED_TOKEN_FILE") $opengeni_az_identity"',
    "  opengeni_az_other",
    "  ! opengeni_az_current || return 0",
    "  ! opengeni_az_failed || return 0",
    // Another sign-in for this identity is still running: the command runs
    // with whatever sign-in the CLI holds.
    "  if ! opengeni_az_lock; then",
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
    "      if ! opengeni_az_lock; then",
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
