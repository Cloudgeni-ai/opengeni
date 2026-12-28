import { posix as posixPath } from "node:path";

import type { ExecCommandArgs, SandboxClient, SandboxSessionLike } from "@openai/agents/sandbox";

import {
  ROUTING_COMMAND_DISPATCH_OPTIONS,
  type RoutingCommandDispatchOptions,
} from "./routing/routing-session/types";
import { runWithSecretCarryForRewrittenCommand } from "./secret-delivery";

/**
 * Where the Azure CLI keeps its sign-in on a managed sandbox.
 *
 * The `azure` preparation profile signs the Azure CLI in with the deployment's
 * service principal. On Linux the CLI stores that sign-in as plain files in
 * its configuration directory: the service principal secret
 * (`service_principal_entries.json`) and the token cache
 * (`msal_token_cache.json`). The directory defaults to `$HOME/.azure`, and a
 * managed sandbox's HOME is its workspace, which workspace archives and
 * snapshots save and later boxes restore.
 *
 * So the sign-in hook points `AZURE_CONFIG_DIR` at this directory instead: on
 * the box's own disk, outside the workspace, private to the user that runs
 * the hook. A box that replaces this one starts without it and the hook signs
 * in again.
 *
 * It is not a manifest variable, because a live box rejects a changed manifest
 * environment. Instead every command Opengeni runs for the agent selects the
 * directory when the hook created it on this box
 * (`azureCliConfigEnvironmentLine`), and the hook installs the same line for
 * login shells such as a person's terminal. An `AZURE_CONFIG_DIR` that is
 * already set always wins.
 */
export const SANDBOX_AZURE_CLI_CONFIG_DIR = "/tmp/opengeni-azure-cli";

/** Where the hook installs the selection for login shells. */
export const SANDBOX_AZURE_CLI_PROFILE_DIR = "/etc/profile.d";

const PROFILE_SCRIPT_NAME = "opengeni-azure-cli.sh";

/** The file inside the directory that records which service principal the
 * hook last signed in with. */
const SIGN_IN_MARKER_NAME = "opengeni-sign-in";

/**
 * The Azure CLI's sign-in files, relative to its configuration directory: the
 * service principal secret store, the token cache, MSAL's HTTP response cache
 * and the list of signed-in accounts, plus `accessTokens.json`, where Azure
 * CLI releases before 2.30 kept the service principal secret. Settings
 * (`config`), extensions and logs are not sign-in state.
 */
/** The stores that name the service principal a sign-in belongs to. */
const AZURE_CLI_SERVICE_PRINCIPAL_STORES: readonly string[] = [
  "service_principal_entries.json",
  "accessTokens.json",
];

/** The sign-in files that do not say whose sign-in it is. */
const AZURE_CLI_SIGN_IN_CACHES: readonly string[] = [
  "msal_token_cache.json",
  "msal_http_cache.bin",
  "azureProfile.json",
];

const AZURE_CLI_SIGN_IN_FILES: readonly string[] = [
  ...AZURE_CLI_SERVICE_PRINCIPAL_STORES,
  ...AZURE_CLI_SIGN_IN_CACHES,
];

/**
 * The hook's exit codes when it refuses to sign in because the sign-in would
 * be saved with the workspace. After one of these the agent's own `az login`
 * would write the service principal secret into the workspace, so the setup
 * notice for each says not to run it (sandbox-setup-soft-failure.ts).
 */
export const AZURE_CLI_SIGN_IN_REFUSAL = {
  /** `AZURE_CONFIG_DIR` in the box's environment is inside the workspace, is
   * not an absolute path, or cannot be checked. */
  directoryInsideWorkspace: 81,
  /** The hook's directory is a link, or not a directory this user owns. */
  directoryNotOwned: 82,
  /** The sign-in an earlier release left in the workspace could not be removed. */
  earlierSignInNotRemoved: 83,
} as const;

/**
 * An earlier release's sign-in in the workspace is removed only once nothing
 * has written its files for this long. During a rolling upgrade a worker of
 * that release can still be serving a chat on the same box with that sign-in.
 * Unlike the Git and Codemode files, nothing renews these on a schedule: the
 * Azure CLI rewrites its token cache when it gets a new access token, and
 * Microsoft Entra ID issues those for 60 to 90 minutes. So this is a best
 * effort, set just above the longest token.
 */
const LEGACY_SIGN_IN_MINIMUM_AGE_MINUTES = 95;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function absoluteDirectory(value: string, label: string): string {
  if (!value || value.includes("\0") || value.includes("\n") || !posixPath.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path`);
  }
  const normalized = posixPath.normalize(value);
  if (normalized === "/") throw new Error(`${label} must not be the root directory`);
  return normalized;
}

/**
 * One shell line that selects the hook's directory for the rest of a command.
 *
 * It acts only where the hook created the directory: a directory (not a
 * link) owned by the user running the command. A box the hook never ran on,
 * above all a Connected Machine, keeps the Azure CLI's own default, and so
 * does a command whose environment already names a directory.
 */
export function azureCliConfigEnvironmentLine(directory = SANDBOX_AZURE_CLI_CONFIG_DIR): string {
  const quoted = shellQuote(absoluteDirectory(directory, "Azure CLI configuration directory"));
  return `if [ -z "\${AZURE_CONFIG_DIR:-}" ] && [ -d ${quoted} ] && [ ! -L ${quoted} ] && [ -O ${quoted} ]; then export AZURE_CONFIG_DIR=${quoted}; fi`;
}

export function withAzureCliConfigEnvironment(
  cmd: string,
  directory = SANDBOX_AZURE_CLI_CONFIG_DIR,
): string {
  return [azureCliConfigEnvironmentLine(directory), cmd].join("\n");
}

export type AzureCliConfigSessionOptions = {
  /**
   * Whether to select the directory on a session that cannot say where each
   * command lands (anything but the routing session). True for a managed box;
   * false when the turn's session is a Connected Machine's. Default true.
   */
  direct?: boolean;
};

/**
 * Decorate command creation without changing identity, capabilities or
 * trailing options.
 *
 * A routing session, which can move a turn between a managed box and a
 * Connected Machine, is asked to add the line only to commands it dispatches
 * to a managed box: the hook runs there, and a Connected Machine's own Azure
 * CLI sign-in is never redirected. Any other session gets the line when
 * `direct` allows it.
 */
export function withAzureCliConfigSession<T extends object>(
  session: T,
  options: AzureCliConfigSessionOptions = {},
): T {
  const direct = options.direct ?? true;
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "exec" || property === "execCommand") {
        const command = Reflect.get(target, property, target) as
          | ((args: ExecCommandArgs, ...callArgs: unknown[]) => Promise<unknown>)
          | undefined;
        if (!command) return undefined;
        if (Reflect.get(target, ROUTING_COMMAND_DISPATCH_OPTIONS, target) === true) {
          return async (args: ExecCommandArgs, ...callArgs: unknown[]) => {
            const [dispatch, ...rest] = callArgs as [
              RoutingCommandDispatchOptions | undefined,
              ...unknown[],
            ];
            return await command.call(
              target,
              args,
              {
                ...dispatch,
                managedBackendCommandPrefix: [
                  azureCliConfigEnvironmentLine(),
                  ...(dispatch?.managedBackendCommandPrefix ?? []),
                ],
              },
              ...rest,
            );
          };
        }
        if (!direct) return command.bind(target);
        return async (args: ExecCommandArgs, ...callArgs: unknown[]) => {
          const cmd = withAzureCliConfigEnvironment(args.cmd);
          // A credential profile bound to exactly this command follows it.
          return await runWithSecretCarryForRewrittenCommand(args.cmd, cmd, () =>
            command.call(target, { ...args, cmd }, ...callArgs),
          );
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Decorate every client-created/resumed session the same way. */
export function withAzureCliConfigClient(client: SandboxClient): SandboxClient {
  const decorated = new WeakMap<object, SandboxSessionLike>();
  const wrap = <T extends SandboxSessionLike>(session: T): T => {
    const existing = decorated.get(session);
    if (existing) return existing as T;
    const wrapped = withAzureCliConfigSession(session);
    decorated.set(session, wrapped);
    return wrapped;
  };
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === "create" || property === "resume") {
        const method = Reflect.get(target, property, target) as
          | ((...args: any[]) => Promise<SandboxSessionLike>)
          | undefined;
        if (!method) return undefined;
        return async (...args: any[]) => wrap(await method.apply(target, args));
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export type AzureCliLoginCommandOptions = {
  /** Tests only: the configuration directory instead of the fixed one. */
  configDirectory?: string;
  /** Tests only: the login-shell profile directory instead of /etc/profile.d. */
  profileDirectory?: string;
};

/**
 * The `azure-cli-login` hook: sign the Azure CLI in with the deployment's
 * service principal, keeping the sign-in out of the workspace.
 *
 * In order:
 *
 * 1. Remove the sign-in an earlier release left in the workspace (see
 *    `legacyWorkspaceSignInCleanupLines`).
 * 2. Create the private configuration directory and select it, unless the
 *    box's environment already names one.
 * 3. Sign in when the directory holds no sign-in, or holds one for a
 *    different service principal or secret than the box's environment has.
 *    A running box keeps the environment it was created with, so this is not
 *    how a rotated secret reaches it (a new box is); it covers a directory
 *    that outlived its environment, such as a box created from a
 *    whole-machine snapshot.
 */
export function azureCliLoginCommand(options: AzureCliLoginCommandOptions = {}): string {
  const directory = absoluteDirectory(
    options.configDirectory ?? SANDBOX_AZURE_CLI_CONFIG_DIR,
    "Azure CLI configuration directory",
  );
  const profileDirectory = absoluteDirectory(
    options.profileDirectory ?? SANDBOX_AZURE_CLI_PROFILE_DIR,
    "Azure CLI profile directory",
  );
  const profileScript = posixPath.join(profileDirectory, PROFILE_SCRIPT_NAME);
  const ownDirectoryFiles = [...AZURE_CLI_SIGN_IN_FILES, SIGN_IN_MARKER_NAME]
    .map(shellQuote)
    .join(" ");
  return [
    "set +x",
    // The path checks below read what `cd ... && pwd -P` prints. With CDPATH
    // set, `cd` to a relative path can go elsewhere and prints where it went.
    "unset CDPATH",
    'export HOME="${HOME:-/workspace}"',
    'CLIENT_ID="${AZURE_CLIENT_ID:-${ARM_CLIENT_ID:-}}"',
    'CLIENT_SECRET="${AZURE_CLIENT_SECRET:-${ARM_CLIENT_SECRET:-}}"',
    'TENANT_ID="${AZURE_TENANT_ID:-${ARM_TENANT_ID:-}}"',
    'SUBSCRIPTION_ID="${AZURE_SUBSCRIPTION_ID:-${ARM_SUBSCRIPTION_ID:-}}"',
    'if [ -n "$CLIENT_ID" ] && [ -n "$CLIENT_SECRET" ] && [ -n "$TENANT_ID" ]; then',
    ...legacyWorkspaceSignInCleanupLines().map((line) => `  ${line}`),
    `  azure_config_dir=${shellQuote(directory)}`,
    "  azure_own_dir=0",
    // An explicit AZURE_CONFIG_DIR in the box's environment is the operator's
    // choice and is used as given, unless it is inside the saved workspace:
    // the sign-in would then go back into workspace archives. The hook's own
    // directory is not such a choice: the hook's command can carry the
    // selection line itself, and the directory is then prepared as usual.
    '  if [ -n "${AZURE_CONFIG_DIR:-}" ] && [ "$AZURE_CONFIG_DIR" != "$azure_config_dir" ]; then',
    ...selectedDirectoryOutsideWorkspaceLines().map((line) => `    ${line}`),
    "  else",
    "    azure_own_dir=1",
    '    (umask 077 && mkdir -p "$azure_config_dir") || true',
    // The parent is world-writable: use the directory only when this user
    // owns it and it is not a link someone else placed there.
    '    if [ ! -d "$azure_config_dir" ] || [ -L "$azure_config_dir" ] || [ ! -O "$azure_config_dir" ]; then',
    '      echo "Azure CLI sign-in directory $azure_config_dir is not a directory owned by this user" >&2',
    `      exit ${AZURE_CLI_SIGN_IN_REFUSAL.directoryNotOwned}`,
    "    fi",
    // Also when the directory was already there, with any mode.
    '    chmod 700 "$azure_config_dir" || exit 1',
    '    export AZURE_CONFIG_DIR="$azure_config_dir"',
    // Login shells outside the agent's commands (a person's terminal) select
    // the same directory. Only on a sandbox whose home is the workspace: on the
    // `local` backend this would change the developer's own machine.
    `    if [ "$azure_home_is_workspace" = 1 ] && [ -d ${shellQuote(profileDirectory)} ] && [ -w ${shellQuote(profileDirectory)} ]; then`,
    `      printf '%s\\n' ${shellQuote(azureCliConfigEnvironmentLine(directory))} > ${shellQuote(profileScript)} 2>/dev/null || true`,
    "    fi",
    "  fi",
    '  command -v az >/dev/null 2>&1 || { echo "Azure CLI is not installed in the sandbox" >&2; exit 127; }',
    // Which service principal and secret the directory is signed in with. It
    // sits beside the CLI's own plain-text copy of the secret, in the same
    // private directory, and never leaves the box.
    `  azure_sign_in_marker="$AZURE_CONFIG_DIR/${SIGN_IN_MARKER_NAME}"`,
    "  azure_sign_in=",
    "  if command -v sha256sum >/dev/null 2>&1; then",
    '    azure_sign_in="$(printf \'%s\\n%s\\n%s\\n\' "$CLIENT_ID" "$TENANT_ID" "$CLIENT_SECRET" | sha256sum | cut -c1-64)"',
    "  elif command -v shasum >/dev/null 2>&1; then",
    '    azure_sign_in="$(printf \'%s\\n%s\\n%s\\n\' "$CLIENT_ID" "$TENANT_ID" "$CLIENT_SECRET" | shasum -a 256 | cut -c1-64)"',
    "  fi",
    "  azure_signed_in=0",
    // A sign-in file that is a link (left in a directory someone prepared
    // before the hook first ran) would send the CLI's writes to wherever it
    // points, for example into the workspace. Such a directory is signed in
    // again from scratch.
    "  azure_sign_in_linked=0",
    '  if [ "$azure_own_dir" = 1 ]; then',
    `    for azure_sign_in_file in ${ownDirectoryFiles}; do`,
    '      if [ -L "$AZURE_CONFIG_DIR/$azure_sign_in_file" ]; then azure_sign_in_linked=1; fi',
    "    done",
    "  fi",
    '  if [ "$azure_sign_in_linked" != 1 ] && { [ -z "$azure_sign_in" ] || [ "$(cat "$azure_sign_in_marker" 2>/dev/null || true)" = "$azure_sign_in" ]; }; then',
    "    if az account show --only-show-errors >/dev/null 2>&1; then azure_signed_in=1; fi",
    "  fi",
    '  if [ "$azure_signed_in" != 1 ]; then',
    // Before a new sign-in in the hook's own directory, remove the links, so
    // the CLI never writes through one. `rm` removes the name, never what the
    // link points to. Ordinary files stay: chats that share this box can run
    // the hook at the same time, and another turn's sign-in that finished a
    // moment ago is already in use. The CLI then updates those files in place.
    '    if [ "$azure_own_dir" = 1 ]; then',
    `      for azure_sign_in_file in ${ownDirectoryFiles}; do`,
    '        if [ -L "$AZURE_CONFIG_DIR/$azure_sign_in_file" ]; then rm -f -- "$AZURE_CONFIG_DIR/$azure_sign_in_file" || exit 1; fi',
    "      done",
    "    fi",
    '    if az login --service-principal --username "$CLIENT_ID" --password "$CLIENT_SECRET" --tenant "$TENANT_ID" --allow-no-subscriptions --only-show-errors --output none; then',
    '      if [ -n "$azure_sign_in" ]; then (umask 077 && printf \'%s\\n\' "$azure_sign_in" > "$azure_sign_in_marker") || true; fi',
    // A refused sign-in fails the hook with the CLI's own exit code. Without
    // this the `if` hides it, and with no subscription to select the hook
    // would report success.
    "    else",
    '      exit "$?"',
    "    fi",
    "  fi",
    // if/fi, NOT `[ -n ] && az`: this line ends the credentialed if-body, so with a
    // no-subscription SP (an explicitly supported config — the login above passes
    // --allow-no-subscriptions) the bare `[ -n ]` would exit the whole script 1 and
    // fail the turn.
    '  if [ -n "$SUBSCRIPTION_ID" ]; then az account set --subscription "$SUBSCRIPTION_ID" --only-show-errors; fi',
    "fi",
  ].join("\n");
}

/**
 * Earlier releases signed in with the Azure CLI's default directory, which on
 * a managed sandbox is `.azure` in the workspace. That copy came back with
 * every restored workspace, so the hook removes it.
 *
 * It acts only when all of these hold:
 *
 * - HOME is the directory the hook runs in. The hook runs in the workspace,
 *   so this is true exactly where the home directory is what gets saved. On
 *   the `local` backend HOME is the developer's own home directory, and their
 *   own Azure CLI sign-in there is never touched.
 * - `$HOME/.azure` is a real directory, and not the directory the box's
 *   environment selected on purpose.
 * - Its service principal store has an entry with both the service principal
 *   and the tenant this hook signs in with, which is how the platform's own
 *   sign-in is recognized. The same application signed in to another tenant
 *   is someone else's sign-in and stays.
 * - None of its sign-in files was written in the last
 *   LEGACY_SIGN_IN_MINIMUM_AGE_MINUTES, so a worker of the earlier release
 *   that is still using the sign-in keeps it; a later turn removes it.
 *
 * It then deletes the CLI's sign-in files in that directory and nothing else:
 * settings, extensions, logs and any other file stay. Another account signed
 * in under the same directory shares the same token cache and has to sign in
 * again.
 */
function legacyWorkspaceSignInCleanupLines(): string[] {
  const paths = (names: readonly string[]) =>
    names.map((name) => `"$azure_legacy_dir/${name}"`).join(" ");
  const notRemoved = `{ echo "Could not remove the earlier Azure CLI sign-in from $azure_legacy_dir; it is still in the workspace" >&2; exit ${AZURE_CLI_SIGN_IN_REFUSAL.earlierSignInNotRemoved}; }`;
  const names = AZURE_CLI_SIGN_IN_FILES.map((name) => `-name ${shellQuote(name)}`).join(" -o ");
  // One JSON object (the stores hold flat ones) with both fields, in either
  // order. `$2` and `$3` are the store's names for the two fields.
  const field = (key: string, value: string) =>
    String.raw`\"${key}\"[[:space:]]*:[[:space:]]*\"${value}\"`;
  const object = (first: string, second: string) =>
    String.raw`\{[^{}]*${first}[^{}]*${second}[^{}]*\}`;
  const servicePrincipal = field("$2", "$azure_client_literal");
  const tenant = field("$3", "$azure_tenant_literal");
  const entry = `${object(servicePrincipal, tenant)}|${object(tenant, servicePrincipal)}`;
  return [
    // Whether a store ($1) has an entry for this service principal in this
    // tenant. IDs with characters that would change the pattern match nothing.
    // A dot is the one allowed character the pattern reads specially (a tenant
    // can be a domain name), so each dot is matched as a dot and nothing else.
    "azure_literal_dots() {",
    '  azure_literal_rest="$1"',
    '  azure_literal=""',
    "  while :; do",
    '    case "$azure_literal_rest" in',
    '      *.*) azure_literal="$azure_literal${azure_literal_rest%%.*}[.]"; azure_literal_rest="${azure_literal_rest#*.}" ;;',
    '      *) azure_literal="$azure_literal$azure_literal_rest"; break ;;',
    "    esac",
    "  done",
    "}",
    "azure_store_names_sign_in() {",
    '  case "$CLIENT_ID$TENANT_ID" in *[!A-Za-z0-9._-]*) return 1 ;; esac',
    '  azure_literal_dots "$CLIENT_ID"; azure_client_literal="$azure_literal"',
    '  azure_literal_dots "$TENANT_ID"; azure_tenant_literal="$azure_literal"',
    '  [ -f "$1" ] || return 1',
    `  tr -d '\\n\\r' < "$1" 2>/dev/null | grep -Eqi -- "${entry}"`,
    "}",
    "azure_home_is_workspace=0",
    'if [ "$(cd -P "$HOME" >/dev/null 2>&1 && pwd -P)" = "$(pwd -P)" ]; then azure_home_is_workspace=1; fi',
    'azure_legacy_dir="$HOME/.azure"',
    // Whether the box's environment selected that same directory, however it
    // writes the path (a trailing slash, a relative path, a link).
    "azure_selected_legacy=0",
    'if [ -n "${AZURE_CONFIG_DIR:-}" ] && [ -d "$AZURE_CONFIG_DIR" ] && [ "$(cd -P "$AZURE_CONFIG_DIR" >/dev/null 2>&1 && pwd -P)" = "$(cd -P "$azure_legacy_dir" >/dev/null 2>&1 && pwd -P)" ]; then azure_selected_legacy=1; fi',
    'if [ "$azure_home_is_workspace" = 1 ] && [ "$azure_selected_legacy" != 1 ] && [ -d "$azure_legacy_dir" ] && [ ! -L "$azure_legacy_dir" ] && { azure_store_names_sign_in "$azure_legacy_dir/service_principal_entries.json" client_id tenant || azure_store_names_sign_in "$azure_legacy_dir/accessTokens.json" servicePrincipalId servicePrincipalTenant; }; then',
    // A `find` that fails prints nothing, and the files are then removed.
    `  if [ -z "$(find "$azure_legacy_dir" -maxdepth 1 -type f \\( ${names} \\) -mmin -${LEGACY_SIGN_IN_MINIMUM_AGE_MINUTES} 2>/dev/null)" ]; then`,
    // A failure here leaves the secret in the workspace and its archives, so
    // it fails the hook visibly instead of only writing to stderr. The
    // service principal stores go last: they are how this sign-in is
    // recognized, so a cleanup that stopped part-way is found and finished
    // at a later turn.
    `    rm -f -- ${paths(AZURE_CLI_SIGN_IN_CACHES)} || ${notRemoved}`,
    `    rm -f -- ${paths(AZURE_CLI_SERVICE_PRINCIPAL_STORES)} || ${notRemoved}`,
    "  fi",
    "fi",
  ];
}

/**
 * Refuse an `AZURE_CONFIG_DIR` from the box's environment that would put the
 * sign-in into the workspace. The hook runs in the workspace, so the
 * workspace is the current directory, whatever HOME is.
 *
 * The path is compared after resolving links and `..` in the part of it that
 * exists. A path that is not absolute is refused, because the Azure CLI would
 * resolve it against each command's directory, which is in the workspace. So
 * is a path with `..` after its last existing directory, which cannot be
 * resolved before the CLI creates it.
 */
function selectedDirectoryOutsideWorkspaceLines(): string[] {
  const refuse = (reason: string) =>
    `echo "AZURE_CONFIG_DIR $AZURE_CONFIG_DIR ${reason}; leave it unset or choose a directory outside the workspace" >&2; exit ${AZURE_CLI_SIGN_IN_REFUSAL.directoryInsideWorkspace}`;
  return [
    'azure_workspace="$(pwd -P)"',
    'azure_selected="$AZURE_CONFIG_DIR"',
    "azure_selected_rest=",
    'case "$azure_selected" in',
    "  /*) ;;",
    `  *) ${refuse("is not an absolute path, so it would follow each command into the workspace, which is saved")} ;;`,
    "esac",
    // Walk up to the last directory that exists; the rest does not exist yet.
    // A link on the way that leads nowhere yet could lead into the workspace
    // once its target exists, so it cannot be checked either.
    "azure_selected_unresolved=0",
    'while [ -n "$azure_selected" ] && [ ! -d "$azure_selected" ]; do',
    '  if [ -L "$azure_selected" ]; then azure_selected_unresolved=1; fi',
    '  azure_selected_rest="/${azure_selected##*/}$azure_selected_rest"',
    '  azure_selected="${azure_selected%/*}"',
    "done",
    // `cd -P`: a plain `cd` resolves `..` in the text before following links,
    // which is not how the file system, and so the Azure CLI, reads the path.
    'azure_selected="$(cd -P "${azure_selected:-/}" >/dev/null 2>&1 && pwd -P)"',
    'case "$azure_selected_rest/" in */../*) azure_selected_unresolved=1 ;; esac',
    'if [ -z "$azure_selected" ] || [ "$azure_selected_unresolved" = 1 ]; then',
    `  ${refuse("cannot be checked against the workspace, which is saved")}`,
    "fi",
    'if [ "$azure_selected" = / ]; then azure_selected=; fi',
    'case "$azure_selected$azure_selected_rest/" in',
    `  "$azure_workspace"/*) ${refuse("is inside the workspace, which is saved")} ;;`,
    "esac",
  ];
}
