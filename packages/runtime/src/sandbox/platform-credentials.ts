import { posix as posixPath } from "node:path";

import { SANDBOX_PLATFORM_CREDENTIALS_DIR } from "@opengeni/config";

/**
 * Where a managed sandbox keeps the credential files the platform writes.
 *
 * The platform writes Git provider tokens, each chat's binding tokens and
 * broker passes (with the helpers that read them), and the Codemode bearer as
 * files the tools read when they run. Earlier releases kept them under
 * `$HOME/.opengeni`, and a managed sandbox's HOME is its workspace, which
 * workspace archives and snapshots save and later boxes restore.
 *
 * They now live in SANDBOX_PLATFORM_CREDENTIALS_DIR: on the box's own disk,
 * outside the workspace, private to the user that writes them. A box that
 * replaces this one starts without them, and the next turn's setup writes them
 * again.
 *
 * The manifest names the new paths (`@opengeni/config`,
 * `stableSandboxEnvironmentForRun`), so a box created after this change sees
 * them everywhere. A box that was already running keeps the manifest it was
 * created with, because a live box rejects a changed manifest environment, and
 * that manifest still names the old paths under HOME. So every command
 * Opengeni runs, and every helper the platform installs (askpass, the Git
 * credential helper, the `git`, `gh`, `glab` and `az` wrappers), first
 * selects the new location when its environment names exactly the old default
 * (`platformCredentialSelectionLine`). A path set to anything else is used as
 * given, and where the variables are unset (Connected Machines, the `local`
 * backend, a direct caller) nothing changes. The Codemode bearer needs no such
 * line: every command already exports its exact per-chat file, derived from
 * the worker's current environment (sandbox/codemode-token.ts).
 */
export { SANDBOX_PLATFORM_CREDENTIALS_DIR };

/** The Git variables whose old default was a path under `$HOME/.opengeni`,
 *  with the name each has inside the credential directory. */
const RELOCATED_GIT_VARIABLES: ReadonlyArray<{ name: string; entry: string }> = [
  { name: "OPENGENI_GIT_CREDENTIALS_DIR", entry: "git-credentials" },
  { name: "OPENGENI_GIT_TOKEN_FILE", entry: "git-token" },
];

/** The Codemode bearer's file names, old and new; per-chat files sit in
 *  `codemode-tokens/` beside it (sandbox/codemode-token.ts). */
const CODEMODE_TOKEN_ENTRY = "codemode-token";
const CODEMODE_SESSION_TOKENS_ENTRY = "codemode-tokens";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function credentialsDirectory(value: string): string {
  if (!value || value.includes("\0") || value.includes("\n") || !posixPath.isAbsolute(value)) {
    throw new Error("Platform credential directory must be an absolute path");
  }
  const normalized = posixPath.normalize(value);
  if (normalized === "/") throw new Error("Platform credential directory must not be the root");
  return normalized;
}

/**
 * True when `directory` is usable or can still be created: absent, or a real
 * directory (not a link) owned by the user running the command. The parent
 * (`/tmp`) is world-writable, so a directory someone else placed there, or a
 * link to one, is never used.
 */
function directoryIsOwnOrAbsent(quoted: string): string {
  return `[ ! -L ${quoted} ] && { [ ! -e ${quoted} ] || { [ -d ${quoted} ] && [ -O ${quoted} ]; }; }`;
}

/**
 * One shell line that points the Git credential variables at the private
 * directory for the rest of a command, when they still name their old default
 * under HOME. It acts only on that exact old value; it neither creates the
 * directory nor reads anything in it.
 */
export function platformCredentialSelectionLine(
  directory: string = SANDBOX_PLATFORM_CREDENTIALS_DIR,
): string {
  const root = credentialsDirectory(directory);
  const quoted = shellQuote(root);
  const cases = RELOCATED_GIT_VARIABLES.map(
    ({ name, entry }) =>
      `case "\${${name}:-}" in "\${HOME:-/workspace}/.opengeni/${entry}") export ${name}=${shellQuote(posixPath.join(root, entry))} ;; esac`,
  );
  return `if ${directoryIsOwnOrAbsent(quoted)}; then ${cases.join("; ")}; fi`;
}

/**
 * Lines that create the private directory with mode 0700 and stop the command
 * when the path is a link or a directory another user owns. Used by every
 * command that writes a credential file into it.
 */
export function ensurePlatformCredentialsDirectoryLines(
  directory: string = SANDBOX_PLATFORM_CREDENTIALS_DIR,
): string[] {
  const quoted = shellQuote(credentialsDirectory(directory));
  return [
    `(umask 077 && mkdir -p ${quoted}) || true`,
    `if [ ! -d ${quoted} ] || [ -L ${quoted} ] || [ ! -O ${quoted} ]; then`,
    `  echo "Opengeni credential directory "${quoted}" is not a directory owned by this user" >&2`,
    "  exit 1",
    "fi",
    `chmod 700 ${quoted} || exit 1`,
  ];
}

/**
 * The start of every Git credential setup and renewal command: create the
 * private directory when a credential path points into it or still names the
 * old default (stopping the command when the directory is a link or another
 * user's, rather than writing into the workspace), select it (above), and
 * remove the Git credential files an earlier release left in the workspace
 * (`legacyWorkspaceGitCredentialCleanupLines`).
 */
export function platformGitCredentialSetupLines(
  directory: string = SANDBOX_PLATFORM_CREDENTIALS_DIR,
): string[] {
  const root = credentialsDirectory(directory);
  const quoted = shellQuote(root);
  return [
    'case "${OPENGENI_GIT_CREDENTIALS_DIR:-}|${OPENGENI_GIT_TOKEN_FILE:-}" in',
    `  ${quoted}/*|*\\|${quoted}/*|"\${HOME:-/workspace}/.opengeni/git-credentials|"*|*"|\${HOME:-/workspace}/.opengeni/git-token")`,
    ...ensurePlatformCredentialsDirectoryLines(root).map((line) => `    ${line}`),
    "    ;;",
    "esac",
    platformCredentialSelectionLine(root),
    ...legacyWorkspaceGitCredentialCleanupLines(),
  ];
}

/**
 * Shell condition: the old credential files can be the platform's and are
 * saved with the workspace. HOME is the directory the command runs in (the
 * workspace), and `$HOME/.opengeni` is a real directory, not a link. On the
 * `local` backend HOME is the developer's own home directory and this is
 * false, so nothing there is touched.
 */
const LEGACY_WORKSPACE_STATE_CONDITION =
  '[ "$(cd "$HOME" 2>/dev/null && pwd -P)" = "$(pwd -P)" ] && [ -d "$HOME/.opengeni" ] && [ ! -L "$HOME/.opengeni" ]';

/**
 * `opengeni_rm_legacy <file>...` removes each named file when it is a regular
 * file: a link, a directory or a missing name is left alone, and no link is
 * followed.
 */
const REMOVE_LEGACY_FILES_FUNCTION_LINES: readonly string[] = [
  "opengeni_rm_legacy() {",
  '  for opengeni_legacy_file in "$@"; do',
  '    if [ -f "$opengeni_legacy_file" ] && [ ! -L "$opengeni_legacy_file" ]; then rm -f -- "$opengeni_legacy_file" || echo "Could not remove the earlier credential file $opengeni_legacy_file" >&2; fi',
  "  done",
  "}",
];

/** A `find -name` pattern for a hex digest name of `length` characters. */
function digestPattern(length: number): string {
  return "?".repeat(length);
}

/**
 * Earlier releases wrote the Git credential files under `$HOME/.opengeni`,
 * which on a managed sandbox is the workspace, so every restored workspace
 * brought them back. Once this command's Git variables no longer point there,
 * it removes them.
 *
 * Only the platform's token files are removed, and only regular files:
 * `git-token`, and in `git-credentials` and its chat directories
 * (`sessions/<key>/`) the provider tokens (`github-token`, `gitlab-token`,
 * `azure_devops-token`), the binding tokens and broker passes
 * (`<32 hex>-token`), and their `.tmp.*` leftovers. `find` never follows a
 * link, so a linked directory is not entered. The helpers, broker routes and
 * every other file there hold no credential and stay.
 */
export function legacyWorkspaceGitCredentialCleanupLines(): string[] {
  return [
    `if [ -n "\${OPENGENI_GIT_CREDENTIALS_DIR:-}" ] && [ -n "\${OPENGENI_GIT_TOKEN_FILE:-}" ] && [ "$OPENGENI_GIT_CREDENTIALS_DIR" != "$HOME/.opengeni/git-credentials" ] && [ "$OPENGENI_GIT_TOKEN_FILE" != "$HOME/.opengeni/git-token" ] && ${LEGACY_WORKSPACE_STATE_CONDITION}; then`,
    ...REMOVE_LEGACY_FILES_FUNCTION_LINES.map((line) => `  ${line}`),
    '  opengeni_rm_legacy "$HOME/.opengeni/git-token" "$HOME/.opengeni/git-token".tmp.*',
    '  if [ -d "$HOME/.opengeni/git-credentials" ] && [ ! -L "$HOME/.opengeni/git-credentials" ]; then',
    `    find "$HOME/.opengeni/git-credentials" -maxdepth 3 -type f \\( -name github-token -o -name gitlab-token -o -name azure_devops-token -o -name '${digestPattern(32)}-token' -o -name '*-token.tmp.*' \\) -exec rm -f -- {} + || echo "Could not remove the earlier Git credential files from $HOME/.opengeni/git-credentials" >&2`,
    "  fi",
    "fi",
  ];
}

/**
 * The same for the Codemode bearer: once the command writes the bearer
 * somewhere else, remove the earlier release's `codemode-token` and per-chat
 * `codemode-tokens/<64 hex>` files (and their `.tmp.*` leftovers) from
 * `$HOME/.opengeni`. Other files stay.
 */
export function legacyWorkspaceCodemodeTokenCleanupLines(tokenFileVariable: string): string[] {
  if (!/^[a-z_][a-z0-9_]*$/u.test(tokenFileVariable)) {
    throw new Error("Codemode token file variable name is invalid");
  }
  const token = `"$HOME/.opengeni/${CODEMODE_TOKEN_ENTRY}"`;
  const tokens = `"$HOME/.opengeni/${CODEMODE_SESSION_TOKENS_ENTRY}"`;
  return [
    `case "$${tokenFileVariable}" in`,
    `  ${token}|${tokens}/*) ;;`,
    "  *)",
    `    if ${LEGACY_WORKSPACE_STATE_CONDITION}; then`,
    ...REMOVE_LEGACY_FILES_FUNCTION_LINES.map((line) => `      ${line}`),
    `      opengeni_rm_legacy ${token} ${token}.tmp.*`,
    `      if [ -d ${tokens} ] && [ ! -L ${tokens} ]; then`,
    `        find ${tokens} -maxdepth 1 -type f \\( -name '${digestPattern(64)}' -o -name '${digestPattern(64)}.tmp.*' \\) -exec rm -f -- {} + || echo "Could not remove the earlier Codemode bearer files from "${tokens} >&2`,
    "      fi",
    "    fi",
    "    ;;",
    "esac",
  ];
}
