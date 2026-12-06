import { posix as posixPath } from "node:path";

import {
  SANDBOX_CODEMODE_TOKEN_FILE,
  SANDBOX_PLATFORM_CREDENTIALS_DIR,
  type Settings,
} from "@opengeni/config";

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
 * the worker's current environment (sandbox/codemode-token.ts), and a caller
 * whose environment names no file gets this directory on a managed backend
 * (`defaultCodemodeManifestTokenFile`).
 *
 * The directory sits under /tmp, which a box may mount noexec, so the Git
 * credential helpers kept there run through /bin/sh, never directly.
 */
export { SANDBOX_CODEMODE_TOKEN_FILE, SANDBOX_PLATFORM_CREDENTIALS_DIR };

/**
 * True for the backends whose boxes the platform provisions and whose HOME is
 * the saved workspace: every backend except `local` (the operator's own host),
 * Connected Machines (`selfhosted`, the user's own machine) and `none`. An
 * unknown backend counts as not provisioned.
 */
export function platformCredentialsBackend(
  backend: Settings["sandboxBackend"] | undefined,
): boolean {
  return (
    backend !== undefined && backend !== "local" && backend !== "selfhosted" && backend !== "none"
  );
}

/**
 * The Codemode bearer file for a caller whose environment names none
 * (OPENGENI_CODEMODE_TOKEN_FILE unset): the private directory on a managed
 * backend, never the saved workspace; HOME on `local`, Connected Machines and
 * an unknown backend, as before.
 */
export function defaultCodemodeManifestTokenFile(
  environment: Readonly<Record<string, string>>,
  backend: Settings["sandboxBackend"] | undefined,
): string {
  return platformCredentialsBackend(backend)
    ? SANDBOX_CODEMODE_TOKEN_FILE
    : `${environment.HOME ?? "/workspace"}/.opengeni/codemode-token`;
}

/**
 * Old credential files are removed only once nothing has written them for
 * this long. During a rolling upgrade a worker of the earlier release can
 * still be serving a chat on the same box and renewing its files in the
 * workspace (Codemode every 30 minutes, Git tokens before they expire within
 * the hour); its files stay until it stops, and a later setup removes them.
 */
const LEGACY_CREDENTIAL_MINIMUM_AGE_MINUTES = 65;
const LEGACY_AGE_TEST = `-mmin +${LEGACY_CREDENTIAL_MINIMUM_AGE_MINUTES}`;

/**
 * Where the worker stages a personal GitHub broker pass and the gh gateway kit
 * before the setup command moves them into the credential directory. Setup
 * removes each one after use; a worker that stopped in between leaves it.
 */
export const GIT_BROKER_SEED_ROOT = "/workspace/.opengeni/git-broker-seeds";

/** Staged seeds older than this are left over; the current turn's are new. */
const STALE_GIT_BROKER_SEED_MINUTES = 10;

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
    ...staleGitBrokerSeedSweepLines(),
  ];
}

/**
 * The same cleanup for a command that runs every turn (the Codemode bearer
 * seed): select the private directory as above, then remove the Git credential
 * files an earlier release left in the workspace and any staged broker pass a
 * stopped worker left there, so a restored workspace without repositories is
 * cleaned too. Everything it sets stays inside the command; it writes nothing.
 */
export function legacyWorkspaceCredentialSweepLines(
  directory: string = SANDBOX_PLATFORM_CREDENTIALS_DIR,
): string[] {
  return [
    platformCredentialSelectionLine(directory),
    ...legacyWorkspaceGitCredentialCleanupLines(),
    ...staleGitBrokerSeedSweepLines(),
  ];
}

/**
 * Removes broker passes and gh gateway kits staged in the workspace
 * (GIT_BROKER_SEED_ROOT) more than ten minutes ago: a worker that stopped
 * between staging and setup leaves them, and workspace archives would save
 * them. Regular files only; a linked directory is not entered.
 */
export function staleGitBrokerSeedSweepLines(): string[] {
  const root = shellQuote(GIT_BROKER_SEED_ROOT);
  const parent = shellQuote(posixPath.dirname(GIT_BROKER_SEED_ROOT));
  return [
    `if [ -d ${root} ] && [ ! -L ${root} ] && [ ! -L ${parent} ]; then`,
    `  find ${root} -mindepth 1 -maxdepth 1 -type f -mmin +${STALE_GIT_BROKER_SEED_MINUTES} -exec rm -f -- {} + 2>/dev/null || true`,
    "fi",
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
 * Only the platform's token files are removed, and only regular files that
 * nothing wrote for LEGACY_CREDENTIAL_MINIMUM_AGE_MINUTES: `git-token`, and
 * in `git-credentials` and its chat directories (`sessions/<key>/`) the
 * provider tokens (`github-token`, `gitlab-token`, `azure_devops-token`), the
 * binding tokens and broker passes (`<32 hex>-token`), and their `.tmp.*`
 * leftovers. `find` never follows a link, so a linked directory is not
 * entered. The helpers, broker routes and every other file there hold no
 * credential and stay.
 */
export function legacyWorkspaceGitCredentialCleanupLines(): string[] {
  return [
    `if [ -n "\${OPENGENI_GIT_CREDENTIALS_DIR:-}" ] && [ -n "\${OPENGENI_GIT_TOKEN_FILE:-}" ] && [ "$OPENGENI_GIT_CREDENTIALS_DIR" != "$HOME/.opengeni/git-credentials" ] && [ "$OPENGENI_GIT_TOKEN_FILE" != "$HOME/.opengeni/git-token" ] && ${LEGACY_WORKSPACE_STATE_CONDITION}; then`,
    `  find "$HOME/.opengeni" -maxdepth 1 -type f \\( -name git-token -o -name 'git-token.tmp.*' \\) ${LEGACY_AGE_TEST} -exec rm -f -- {} + || echo "Could not remove the earlier Git token file from $HOME/.opengeni" >&2`,
    '  if [ -d "$HOME/.opengeni/git-credentials" ] && [ ! -L "$HOME/.opengeni/git-credentials" ]; then',
    `    find "$HOME/.opengeni/git-credentials" -maxdepth 3 -type f \\( -name github-token -o -name gitlab-token -o -name azure_devops-token -o -name '${digestPattern(32)}-token' -o -name '*-token.tmp.*' \\) ${LEGACY_AGE_TEST} -exec rm -f -- {} + || echo "Could not remove the earlier Git credential files from $HOME/.opengeni/git-credentials" >&2`,
    "  fi",
    "fi",
  ];
}

/**
 * The same for the Codemode bearer: once the command writes the bearer
 * somewhere else, remove the earlier release's `codemode-token` and per-chat
 * `codemode-tokens/<64 hex>` files (and their `.tmp.*` leftovers) from
 * `$HOME/.opengeni`, again only regular files nothing wrote for
 * LEGACY_CREDENTIAL_MINIMUM_AGE_MINUTES. Other files stay.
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
    `      find "$HOME/.opengeni" -maxdepth 1 -type f \\( -name ${CODEMODE_TOKEN_ENTRY} -o -name '${CODEMODE_TOKEN_ENTRY}.tmp.*' \\) ${LEGACY_AGE_TEST} -exec rm -f -- {} + || echo "Could not remove the earlier Codemode bearer file from $HOME/.opengeni" >&2`,
    `      if [ -d ${tokens} ] && [ ! -L ${tokens} ]; then`,
    `        find ${tokens} -maxdepth 1 -type f \\( -name '${digestPattern(64)}' -o -name '${digestPattern(64)}.tmp.*' \\) ${LEGACY_AGE_TEST} -exec rm -f -- {} + || echo "Could not remove the earlier Codemode bearer files from "${tokens} >&2`,
    "      fi",
    "    fi",
    "    ;;",
    "esac",
  ];
}
