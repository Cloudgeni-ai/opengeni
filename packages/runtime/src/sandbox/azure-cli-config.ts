import { posix as posixPath } from "node:path";

import type { ExecCommandArgs, SandboxClient, SandboxSessionLike } from "@openai/agents/sandbox";

import {
  ROUTING_COMMAND_DISPATCH_OPTIONS,
  type RoutingCommandDispatchOptions,
} from "./routing/routing-session";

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
const AZURE_CLI_SIGN_IN_FILES: readonly string[] = [
  "service_principal_entries.json",
  "accessTokens.json",
  "msal_token_cache.json",
  "msal_http_cache.bin",
  "azureProfile.json",
];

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
        return async (args: ExecCommandArgs, ...callArgs: unknown[]) =>
          await command.call(
            target,
            { ...args, cmd: withAzureCliConfigEnvironment(args.cmd) },
            ...callArgs,
          );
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
 *    different service principal or secret, so a rotated secret takes effect
 *    on a box that was already signed in.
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
  return [
    "set +x",
    'export HOME="${HOME:-/workspace}"',
    'CLIENT_ID="${AZURE_CLIENT_ID:-${ARM_CLIENT_ID:-}}"',
    'CLIENT_SECRET="${AZURE_CLIENT_SECRET:-${ARM_CLIENT_SECRET:-}}"',
    'TENANT_ID="${AZURE_TENANT_ID:-${ARM_TENANT_ID:-}}"',
    'SUBSCRIPTION_ID="${AZURE_SUBSCRIPTION_ID:-${ARM_SUBSCRIPTION_ID:-}}"',
    'if [ -n "$CLIENT_ID" ] && [ -n "$CLIENT_SECRET" ] && [ -n "$TENANT_ID" ]; then',
    ...legacyWorkspaceSignInCleanupLines().map((line) => `  ${line}`),
    // An explicit AZURE_CONFIG_DIR in the box's environment is the operator's
    // choice and is used as given, unless it is inside the saved workspace:
    // the sign-in would then go back into workspace archives.
    '  if [ -n "${AZURE_CONFIG_DIR:-}" ] && [ "$azure_home_is_workspace" = 1 ]; then',
    '    case "$AZURE_CONFIG_DIR" in',
    '      "$HOME"|"$HOME"/*|"$(pwd -P)"|"$(pwd -P)"/*)',
    '        echo "AZURE_CONFIG_DIR $AZURE_CONFIG_DIR is inside the workspace, which is saved; leave it unset or choose a directory outside the workspace" >&2',
    "        exit 1 ;;",
    "    esac",
    "  fi",
    '  if [ -z "${AZURE_CONFIG_DIR:-}" ]; then',
    `    azure_config_dir=${shellQuote(directory)}`,
    '    (umask 077 && mkdir -p "$azure_config_dir") || true',
    // The parent is world-writable: use the directory only when this user
    // owns it and it is not a link someone else placed there.
    '    if [ ! -d "$azure_config_dir" ] || [ -L "$azure_config_dir" ] || [ ! -O "$azure_config_dir" ]; then',
    '      echo "Azure CLI sign-in directory $azure_config_dir is not a directory owned by this user" >&2',
    "      exit 1",
    "    fi",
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
    '  if [ -z "$azure_sign_in" ] || [ "$(cat "$azure_sign_in_marker" 2>/dev/null || true)" = "$azure_sign_in" ]; then',
    "    if az account show --only-show-errors >/dev/null 2>&1; then azure_signed_in=1; fi",
    "  fi",
    '  if [ "$azure_signed_in" != 1 ]; then',
    '    if az login --service-principal --username "$CLIENT_ID" --password "$CLIENT_SECRET" --tenant "$TENANT_ID" --allow-no-subscriptions --only-show-errors --output none; then',
    '      if [ -n "$azure_sign_in" ]; then (umask 077 && printf \'%s\\n\' "$azure_sign_in" > "$azure_sign_in_marker") || true; fi',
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
 * - Its service principal store names the service principal this hook signs
 *   in with, which is how the platform's own sign-in is recognized.
 *
 * It then deletes the CLI's sign-in files in that directory and nothing else:
 * settings, extensions, logs and any other file stay. Another account signed
 * in under the same directory shares the same token cache and has to sign in
 * again.
 */
function legacyWorkspaceSignInCleanupLines(): string[] {
  const files = AZURE_CLI_SIGN_IN_FILES.map((name) => `"$azure_legacy_dir/${name}"`).join(" ");
  return [
    "azure_home_is_workspace=0",
    'if [ "$(cd "$HOME" 2>/dev/null && pwd -P)" = "$(pwd -P)" ]; then azure_home_is_workspace=1; fi',
    'azure_legacy_dir="$HOME/.azure"',
    'if [ "$azure_home_is_workspace" = 1 ] && [ "${AZURE_CONFIG_DIR:-}" != "$azure_legacy_dir" ] && [ -d "$azure_legacy_dir" ] && [ ! -L "$azure_legacy_dir" ] && { grep -qF -- "$CLIENT_ID" "$azure_legacy_dir/service_principal_entries.json" 2>/dev/null || grep -qF -- "$CLIENT_ID" "$azure_legacy_dir/accessTokens.json" 2>/dev/null; }; then',
    // A failure here leaves the secret in the workspace and its archives, so
    // it fails the hook visibly instead of only writing to stderr.
    `  rm -f -- ${files} || { echo "Could not remove the earlier Azure CLI sign-in from $azure_legacy_dir; it is still in the workspace" >&2; exit 1; }`,
    "fi",
  ];
}
