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
 * removed with the credentials. A person's own `az login` or `az logout`
 * turns automatic sign-in off until the credentials are cleared.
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
    "opengeni_az_sign_in() {",
    '  [ ! -e "$opengeni_az_config/.opengeni-manual-sign-in" ] || return 0',
    '  opengeni_az_stamp="$(cksum < "$AZURE_FEDERATED_TOKEN_FILE") $AZURE_TENANT_ID $AZURE_CLIENT_ID ${AZURE_SUBSCRIPTION_ID:-}"',
    '  [ "$(cat "$opengeni_az_config/.opengeni-sign-in" 2>/dev/null || :)" != "$opengeni_az_stamp" ] || return 0',
    "  if command -v flock >/dev/null 2>&1; then",
    '    exec 9>"$opengeni_az_config/.opengeni-sign-in.lock"',
    "    flock -w 120 9 || return 1",
    // Another command may have signed in while this one waited.
    '    [ "$(cat "$opengeni_az_config/.opengeni-sign-in" 2>/dev/null || :)" != "$opengeni_az_stamp" ] || return 0',
    "  fi",
    // The token is read from the file (@path), so it is never in argv.
    '  if ! opengeni_az_output="$("$opengeni_az_real" login --service-principal --username "$AZURE_CLIENT_ID" --tenant "$AZURE_TENANT_ID" --federated-token "@$AZURE_FEDERATED_TOKEN_FILE" --allow-no-subscriptions --output none --only-show-errors 2>&1)"; then',
    "    printf '%s\\n%s\\n' 'Opengeni could not sign the Azure CLI in with the workspace identity:' \"$opengeni_az_output\" >&2",
    "    return 1",
    "  fi",
    '  if [ -n "${AZURE_SUBSCRIPTION_ID:-}" ] && ! opengeni_az_output="$("$opengeni_az_real" account set --subscription "$AZURE_SUBSCRIPTION_ID" --only-show-errors 2>&1)"; then',
    "    printf '%s\\n%s\\n' 'The workspace identity signed in, but it cannot use subscription '\"$AZURE_SUBSCRIPTION_ID\"':' \"$opengeni_az_output\" >&2",
    "    return 1",
    "  fi",
    '  printf \'%s\\n\' "$opengeni_az_stamp" > "$opengeni_az_config/.opengeni-sign-in.$$"',
    '  mv -f "$opengeni_az_config/.opengeni-sign-in.$$" "$opengeni_az_config/.opengeni-sign-in"',
    "}",
    "",
    // Only the chat's own configuration: a command that chose another
    // AZURE_CONFIG_DIR keeps its own sign-in.
    'if [ "${AZURE_CONFIG_DIR:-}" = "$opengeni_az_config" ] && [ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_TENANT_ID:-}" ] && [ -r "${AZURE_FEDERATED_TOKEN_FILE:-}" ]; then',
    '  (umask 077 && mkdir -p "$opengeni_az_config") && chmod 0700 "$opengeni_az_config" || exit 1',
    '  case "${1:-}" in',
    "    login|logout)",
    '      : > "$opengeni_az_config/.opengeni-manual-sign-in"',
    "      ;;",
    "    ''|version|--version|-h|--help|help) ;;",
    "    *)",
    // In a subshell, so the lock is released before the real command runs.
    "      (umask 077 && opengeni_az_sign_in) || exit 1",
    "      ;;",
    "  esac",
    "fi",
    'exec "$opengeni_az_real" "$@"',
    "",
  ].join("\n");
}
