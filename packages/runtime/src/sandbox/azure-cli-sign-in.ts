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
 * removed with the credentials. A person's own successful `az login` as
 * another identity, or `az logout`, turns automatic sign-in off until the
 * credentials are cleared. A sign-in that fails never blocks the command:
 * `az` still runs (commands such as `az repos` do not need it), with the
 * reason on stderr, and the same token is not tried again.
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

/** The `az` wrapper. Holds no credential: it reads them from the environment. */
export function azureCliSignInWrapper(root: string): string {
  return [
    "#!/bin/sh",
    "# Opengeni: signs the Azure CLI in with the workspace's federated token.",
    "set -u",
    `opengeni_az_config=${shellQuote(azureCliConfigDirectory(root))}`,
    `opengeni_az_bin=${shellQuote(runCredentialCommandDirectory(root))}`,
    // The next az runs without this directory on PATH: another wrapper that
    // runs "the next az on PATH" (the box's Git CLI wrapper) must not find
    // this one again.
    "opengeni_az_real=",
    "opengeni_az_path=",
    'opengeni_az_ifs="$IFS"',
    "IFS=:",
    "for opengeni_az_dir in $PATH; do",
    '  [ "$opengeni_az_dir" != "$opengeni_az_bin" ] || continue',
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
    // flock where the box has it, otherwise a lock directory.
    "opengeni_az_lock() {",
    "  if command -v flock >/dev/null 2>&1; then",
    '    exec 9>"$opengeni_az_config/.opengeni-sign-in.lock"',
    "    flock -w 120 9 && return 0",
    "  else",
    '    opengeni_az_lock_dir="$opengeni_az_config/.opengeni-sign-in.lockdir"',
    "    opengeni_az_deadline=$(($(date +%s) + 120))",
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
    '      [ "$(date +%s)" -lt "$opengeni_az_deadline" ] || break',
    "      sleep 1",
    "    done",
    "  fi",
    "  printf '%s\\n' 'Opengeni did not sign the Azure CLI in: another az command has been signing in for two minutes.' >&2",
    "  return 1",
    "}",
    "",
    "opengeni_az_sign_in() {",
    '  [ ! -e "$opengeni_az_config/.opengeni-manual-sign-in" ] || return 0',
    '  opengeni_az_identity="$AZURE_TENANT_ID $AZURE_CLIENT_ID"',
    '  opengeni_az_stamp="$(cksum < "$AZURE_FEDERATED_TOKEN_FILE") $opengeni_az_identity ${AZURE_SUBSCRIPTION_ID:-}"',
    "  ! opengeni_az_current || return 0",
    "  ! opengeni_az_failed || return 0",
    "  opengeni_az_lock || return 0",
    // Another command may have signed in while this one waited.
    "  ! opengeni_az_current || return 0",
    "  ! opengeni_az_failed || return 0",
    // Another identity's sign-in (the workspace's identity changed) goes first.
    '  opengeni_az_previous="$(cat "$opengeni_az_config/.opengeni-identity" 2>/dev/null || :)"',
    '  if [ -n "$opengeni_az_previous" ] && [ "$opengeni_az_previous" != "$opengeni_az_identity" ]; then',
    '    "$opengeni_az_real" account clear --only-show-errors >/dev/null 2>&1 || :',
    "  fi",
    // The token is read from the file (@path), so it is never in argv.
    '  if ! opengeni_az_output="$("$opengeni_az_real" login --service-principal --username "$AZURE_CLIENT_ID" --tenant "$AZURE_TENANT_ID" --federated-token "@$AZURE_FEDERATED_TOKEN_FILE" --allow-no-subscriptions --output none --only-show-errors 2>&1)"; then',
    "    opengeni_az_fail 'Opengeni could not sign the Azure CLI in with the workspace identity:' \"$opengeni_az_output\"",
    "    return 0",
    "  fi",
    '  printf \'%s\\n\' "$opengeni_az_identity" > "$opengeni_az_config/.opengeni-identity"',
    '  if [ -n "${AZURE_SUBSCRIPTION_ID:-}" ] && ! opengeni_az_output="$("$opengeni_az_real" account set --subscription "$AZURE_SUBSCRIPTION_ID" --only-show-errors 2>&1)"; then',
    '    opengeni_az_fail "The workspace identity signed in, but it cannot use subscription $AZURE_SUBSCRIPTION_ID:" "$opengeni_az_output"',
    "    return 0",
    "  fi",
    '  printf \'%s\\n\' "$opengeni_az_stamp" > "$opengeni_az_config/.opengeni-sign-in.$$"',
    '  mv -f "$opengeni_az_config/.opengeni-sign-in.$$" "$opengeni_az_config/.opengeni-sign-in"',
    '  rm -f -- "$opengeni_az_config/.opengeni-sign-in-failed"',
    "}",
    "",
    // Only the chat's own configuration: a command that chose another
    // AZURE_CONFIG_DIR keeps its own sign-in.
    'if [ "${AZURE_CONFIG_DIR:-}" = "$opengeni_az_config" ] && [ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_TENANT_ID:-}" ] && [ -r "${AZURE_FEDERATED_TOKEN_FILE:-}" ] &&',
    '  (umask 077 && mkdir -p "$opengeni_az_config" && chmod 0700 "$opengeni_az_config"); then',
    "  opengeni_az_help=",
    '  for opengeni_az_arg in "$@"; do',
    '    case "$opengeni_az_arg" in -h|--help) opengeni_az_help=1 ;; esac',
    "  done",
    '  case "${1:-}" in',
    "    ''|version|--version|help) ;;",
    "    login|logout)",
    '      [ -z "$opengeni_az_help" ] || exec "$opengeni_az_real" "$@"',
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
