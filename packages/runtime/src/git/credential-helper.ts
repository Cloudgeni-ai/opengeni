import {
  type GitCredentialProvider,
  type ResourceRef,
  gitRemoteUriAliases,
} from "@opengeni/contracts";
import { repositoryHasExplicitGitConnection } from "../repositories/git-connection";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { platformCredentialSelectionLine } from "../sandbox/platform-credentials";
import { gitCommandWrapperCommandLines } from "./command-wrapper";
import {
  type RuntimeGitHttpBrokerRouteDescriptor,
  brokeredGitCredentialBindingKeys,
  gitCredentialBindingHash,
  gitCredentialBindingInventoryCommandLines,
  gitCredentialBindingKey,
  gitCredentialHelperBindingCaseLines,
  runtimeGitBindingDescriptors,
  runtimeGitHttpBrokerRouteDescriptors,
} from "./credential-bindings";
import type { GitCredentialBindingSeed, StagedGitCredentialBindingSeed } from "./credential-seeds";
import { CLI_WRAPPER_EXEC_REAL_TOOL_LINES, GH_GATEWAY_KIT_FILE_NAME } from "./gh-gateway";
import { gitHttpBrokerConfigCommandLines } from "./global-config";
import { personalGitHubGatewayDescriptor } from "./personal-github";
import {
  GIT_SESSION_DIR_OR_LATEST,
  gitCredentialTokenWriterCommandLines,
  gitShellHelperValue,
} from "./token-writer";

function gitCredentialHelperBrokerCaseLines(
  routes: RuntimeGitHttpBrokerRouteDescriptor[],
): string[] {
  return routes.flatMap((route) => {
    return [
      `  ${shellQuote(`${route.protocol}|${route.host}|${route.path}`)}) username=opengeni; token_file="$credential_dir/${route.bindingHash}-token" ;;`,
    ];
  });
}

function gitAskpassHostProviderCaseLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  brokerRoutes: RuntimeGitHttpBrokerRouteDescriptor[],
): string[] {
  const hosts = new Map<string, { provider: GitCredentialProvider; bindings: Set<string> }>();
  for (const descriptor of runtimeGitBindingDescriptors(resources)) {
    const entry = hosts.get(descriptor.host) ?? {
      provider: descriptor.provider,
      bindings: new Set<string>(),
    };
    entry.bindings.add(`${descriptor.provider}\u0000${descriptor.credentialBindingId}`);
    hosts.set(descriptor.host, entry);
  }
  const brokerHosts = [...new Set(brokerRoutes.map((route) => route.host))]
    .sort((a, b) => a.localeCompare(b))
    .map((hostname) => `    ${shellQuote(hostname)}) printf '\\n'; return 0 ;;`);
  return [
    ...brokerHosts,
    ...[...hosts.entries()]
      .filter(([, entry]) => entry.bindings.size === 1)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([hostname, entry]) =>
          `    ${shellQuote(hostname)}) printf '%s\\n' ${entry.provider}; return 0 ;;`,
      ),
  ];
}

/**
 * The sandbox image's credential helper for github.com requests a chat has no
 * access for (docker/opengeni-git-credential-missing): it says the repository
 * isn't attached and what attaches it, instead of Git's raw prompt failure.
 */
export const SANDBOX_GIT_CREDENTIAL_MISSING_HELPER =
  "/usr/local/bin/opengeni-git-credential-missing";

export function gitCredentialHelperCommandLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[] = [],
  bindings: GitCredentialBindingSeed[] = [],
  stagedSeeds: StagedGitCredentialBindingSeed[] = [],
  ghGatewayKitSeed: string | null = null,
): string[] {
  const brokerRoutes = runtimeGitHttpBrokerRouteDescriptors(resources, bindings);
  const hostProviderCases = gitAskpassHostProviderCaseLines(resources, brokerRoutes);
  const personalGateway = personalGitHubGatewayDescriptor(brokerRoutes, bindings);
  const bindingCases = [
    ...gitCredentialHelperBindingCaseLines(resources, bindings),
    ...gitCredentialHelperBrokerCaseLines(brokerRoutes),
    // Repositories `gh` clones as the person go through the gateway's Git
    // routes with the same pass.
    ...(personalGateway
      ? [
          `  ${shellQuote(`https|${personalGateway.host}|${personalGateway.gitPath}`)}*) username=opengeni; token_file="$credential_dir/${personalGateway.bindingHash}-token" ;;`,
        ]
      : []),
  ];
  const descriptors = runtimeGitBindingDescriptors(resources);
  const brokeredBindings = brokeredGitCredentialBindingKeys(bindings);
  const wrapperDescriptors =
    bindings.length > 0
      ? descriptors.filter(
          (descriptor) =>
            !brokeredBindings.has(
              gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId),
            ),
        )
      : [];
  const bindingProviders = new Map<GitCredentialProvider, Set<string>>();
  for (const descriptor of runtimeGitBindingDescriptors(resources)) {
    const ids = bindingProviders.get(descriptor.provider) ?? new Set<string>();
    ids.add(descriptor.credentialBindingId);
    bindingProviders.set(descriptor.provider, ids);
  }
  const strictAskpass = [...bindingProviders.values()].some((ids) => ids.size > 1);
  const allowedWrapperHashes = [
    ...new Set(wrapperDescriptors.map((item) => `${item.provider}|${item.bindingHash}`)),
  ].map((key) => `    ${shellQuote(key)}) return 0 ;;`);
  const originWrapperHashes = wrapperDescriptors.flatMap((item) => {
    return gitRemoteUriAliases(item.uri, item.remotePathProvider).map(
      (uri) =>
        `    ${shellQuote(`${item.provider}|${uri}`)}) printf '%s\\n' ${shellQuote(item.bindingHash)}; return 0 ;;`,
    );
  });
  const providerStoreOriginHosts = runtimeGitBindingDescriptors(
    resources.filter((resource) => !repositoryHasExplicitGitConnection(resource)),
  ).flatMap((item) =>
    gitRemoteUriAliases(item.uri, item.remotePathProvider).map(
      (uri) =>
        `    ${shellQuote(`${item.provider}|${uri}`)}) printf '%s\\n' ${shellQuote(item.host)}; return 0 ;;`,
    ),
  );
  const soleWrapperHashes = [...bindingProviders.entries()].flatMap(([provider, ids]) => {
    if (ids.size !== 1) return [];
    const descriptor = wrapperDescriptors.find((item) => item.provider === provider);
    return descriptor
      ? [
          `    ${shellQuote(provider)}) printf '%s\\n' ${shellQuote(descriptor.bindingHash)}; return 0 ;;`,
        ]
      : [];
  });
  const multiWrapperProviders =
    bindings.length > 0
      ? [...bindingProviders.entries()]
          .filter(([, ids]) => ids.size > 1)
          .map(([provider]) => provider)
      : [];
  // The CLI wrapper asks whether a binding is brokered; for an unavailable one
  // it stops there with the reason (gitCredentialTokenWriterCommandLines).
  const unavailableStop = (binding: GitCredentialBindingSeed) =>
    `cat "$opengeni_git_session_dir/${gitCredentialBindingHash(binding.credentialBindingId)}-token-missing" >&2; exit 2`;
  const unavailableStops = new Map(
    bindings
      .filter((binding) => binding.unavailable)
      .map((binding) => [
        gitCredentialBindingHash(binding.credentialBindingId),
        unavailableStop(binding),
      ]),
  );
  const brokeredOriginCases = brokerRoutes.flatMap((route) => {
    return gitRemoteUriAliases(route.repositoryUri, route.provider).map(
      (uri) =>
        `    ${shellQuote(`${route.provider}|${uri}`)}) ${unavailableStops.get(route.bindingHash) ?? "return 0"} ;;`,
    );
  });
  const brokeredBindingHashCases = bindings
    .filter((binding) => binding.transport?.kind === "http_broker")
    .map(
      (binding) =>
        `    ${shellQuote(`${binding.provider}|${gitCredentialBindingHash(binding.credentialBindingId)}`)}) ${binding.unavailable ? unavailableStop(binding) : "return 0"} ;;`,
    );
  const providerBindingKinds = new Map<
    GitCredentialProvider,
    { direct: number; brokered: number }
  >();
  for (const binding of bindings) {
    const counts = providerBindingKinds.get(binding.provider) ?? {
      direct: 0,
      brokered: 0,
    };
    if (binding.transport?.kind === "http_broker") counts.brokered += 1;
    else counts.direct += 1;
    providerBindingKinds.set(binding.provider, counts);
  }
  const brokerOnlyProviders = [...providerBindingKinds.entries()]
    .filter(([, counts]) => counts.brokered > 0 && counts.direct === 0)
    .map(([provider]) => provider);
  // The one account behind a broker-only provider is unavailable: outside the
  // attached repositories the tools stop with its reason too.
  const unavailableProviderCases = brokerOnlyProviders.flatMap((provider) => {
    const [binding, ...others] = bindings.filter((candidate) => candidate.provider === provider);
    return binding?.unavailable && others.length === 0
      ? [`    ${shellQuote(provider)}) ${unavailableStop(binding)} ;;`]
      : [];
  });
  return [
    ...gitCredentialTokenWriterCommandLines(bindings, stagedSeeds),
    ...gitCredentialBindingInventoryCommandLines(resources, bindings),
    // Provision git/provider-CLI helpers at SETUP (runtime) before any clone
    // runs. Renewal updates only token files and deliberately leaves these
    // repository-specific host mappings intact.
    'git_askpass="${GIT_ASKPASS:-$HOME/.opengeni/askpass}"',
    'mkdir -p "$(dirname "$git_askpass")"',
    "cat > \"$git_askpass.tmp.$$\" <<'ASKPASS_EOF'",
    "#!/usr/bin/env sh",
    // A box created before the credential files left the workspace still
    // names their old paths in its environment (sandbox/platform-credentials.ts).
    platformCredentialSelectionLine(),
    "prompt_host() {",
    "  prompt_lower=\"$(printf '%s\\n' \"$1\" | tr '[:upper:]' '[:lower:]')\"",
    '  case "$prompt_lower" in',
    "    *://*) ;;",
    "    *) printf '\\n'; return 0 ;;",
    "  esac",
    '  rest="${prompt_lower#*://}"',
    '  rest="${rest#*@}"',
    '  host="${rest%%/*}"',
    '  host="$(printf \'%s\\n\' "$host" | tr -d "\'")"',
    '  host="${host%:}"',
    "  printf '%s\\n' \"$host\"",
    "}",
    "provider_for_prompt() {",
    '  host="$(prompt_host "$1")"',
    '  case "$host" in',
    ...(hostProviderCases.length > 0 ? hostProviderCases : ['    "") : ;;']),
    "  esac",
    "  case \"$(printf '%s\\n' \"$1\" | tr '[:upper:]' '[:lower:]')\" in",
    "    *github.com*|*githubusercontent.com*) printf '%s\\n' github ;;",
    "    *gitlab*) printf '%s\\n' gitlab ;;",
    "    *dev.azure.com*|*.visualstudio.com*) printf '%s\\n' azure_devops ;;",
    strictAskpass ? "    *) printf '\\n' ;;" : "    *) printf '%s\\n' github ;;",
    "  esac",
    "}",
    "token_file_for_provider() {",
    '  case "$1" in',
    "    github) printf '%s\\n' \"${OPENGENI_GIT_TOKEN_FILE:-$HOME/.opengeni/git-token}\" ;;",
    "    *) printf '%s\\n' \"${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/$1-token\" ;;",
    "  esac",
    "}",
    "username_for_provider() {",
    '  case "$1" in',
    "    github) printf '%s\\n' \"x-access-token\" ;;",
    "    gitlab) printf '%s\\n' \"oauth2\" ;;",
    "    azure_devops) printf '%s\\n' \"opengeni\" ;;",
    "    *) printf '\\n' ;;",
    "  esac",
    "}",
    'provider="$(provider_for_prompt "$1")"',
    'case "$1" in',
    '  *Username*) username_for_provider "$provider" ;;',
    '  *Password*) cat "$(token_file_for_provider "$provider")" 2>/dev/null || printf \'\\n\' ;;',
    "  *) printf '\\n' ;;",
    "esac",
    "ASKPASS_EOF",
    'chmod 0755 "$git_askpass.tmp.$$"',
    'mv -f "$git_askpass.tmp.$$" "$git_askpass"',
    // The global config names one box-wide helper. It only hands the request
    // to the helper of the chat the command runs for (see git-session.ts);
    // that one knows the chat's remotes and reads the chat's own tokens.
    'git_credential_helper="$git_credentials_root/helper"',
    'mkdir -p "$(dirname "$git_credential_helper")"',
    "cat > \"$git_credential_helper.tmp.$$\" <<'GIT_CREDENTIAL_HELPER_EOF'",
    "#!/usr/bin/env sh",
    platformCredentialSelectionLine(),
    `session_helper="${GIT_SESSION_DIR_OR_LATEST}/helper"`,
    // Through /bin/sh: the helper may sit on a filesystem mounted noexec.
    '[ -f "$session_helper" ] || exit 0',
    'exec /bin/sh "$session_helper" "$@"',
    "GIT_CREDENTIAL_HELPER_EOF",
    'chmod 0755 "$git_credential_helper.tmp.$$"',
    'mv -f "$git_credential_helper.tmp.$$" "$git_credential_helper"',
    'git_session_helper="$git_session_dir/helper"',
    "cat > \"$git_session_helper.tmp.$$\" <<'GIT_CREDENTIAL_HELPER_EOF'",
    "#!/usr/bin/env sh",
    "set -eu",
    '[ "${1:-get}" = get ] || exit 0',
    "protocol= host= path=",
    "while IFS='=' read -r key value; do",
    '  case "$key" in',
    "    protocol) protocol=\"$(printf '%s' \"$value\" | tr '[:upper:]' '[:lower:]')\" ;;",
    "    host) host=\"$(printf '%s' \"$value\" | tr '[:upper:]' '[:lower:]')\" ;;",
    '    path) path="${value#/}" ;;',
    "  esac",
    "done",
    // This chat's directory: the one holding this helper.
    'credential_dir="${0%/*}"',
    "username= token_file=",
    'case "$protocol|$host|$path" in',
    ...bindingCases,
    // A github.com repository this chat has no binding for: the image's
    // helper says why Git has no access (an older image stays silent).
    `  "https|github.com|"*) [ ! -x ${SANDBOX_GIT_CREDENTIAL_MISSING_HELPER} ] || printf 'path=%s\\n' "$path" | ${SANDBOX_GIT_CREDENTIAL_MISSING_HELPER} get; exit 0 ;;`,
    "  *) exit 0 ;;",
    "esac",
    ...(brokerRoutes.length > 0
      ? [
          // Without a pass, print the reason setup or renewal left; `quit`
          // stops Git before it asks another helper or a prompt.
          'password="$(cat "$token_file" 2>/dev/null || true)"',
          '[ -n "$password" ] || { cat "$token_file-missing" >&2 2>/dev/null && echo quit=1; exit 0; }',
        ]
      : [
          '[ -r "$token_file" ] || exit 0',
          'password="$(cat "$token_file" 2>/dev/null || true)"',
          '[ -n "$password" ] || exit 0',
        ]),
    'printf \'username=%s\\npassword=%s\\n\' "$username" "$password"',
    "GIT_CREDENTIAL_HELPER_EOF",
    'chmod 0755 "$git_session_helper.tmp.$$"',
    'mv -f "$git_session_helper.tmp.$$" "$git_session_helper"',
    // Empty helper resets lower-priority/system helpers; our exact path-aware
    // helper returns no credential for an unbound remote, so multi-binding
    // sessions fail closed instead of falling through to ambient credentials.
    "install_git_credential_helper() {",
    // Earlier releases included one box-wide copy of the broker routes.
    '  git_global_config --unset-all include.path "$git_credentials_root/http-broker.gitconfig" >/dev/null 2>&1 || true',
    // ... and that file where they kept it, in the workspace.
    '  git_global_config --unset-all include.path "$HOME/.opengeni/git-credentials/http-broker.gitconfig" >/dev/null 2>&1 || true',
    "  git_global_config --unset-all credential.helper >/dev/null 2>&1 || true",
    "  git_global_config --add credential.helper ''",
    `  git_global_config --add credential.helper ${gitShellHelperValue('"$git_credential_helper"')}`,
    "  git_global_config credential.useHttpPath true",
    "}",
    "with_git_global_config_lock install_git_credential_helper",
    ...gitHttpBrokerConfigCommandLines(brokerRoutes),
    'wrapper_dir="${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}"',
    'mkdir -p "$wrapper_dir"',
    // The gh gateway kit arrives as a staged private file. Without it (the
    // ingress failed) a kit an earlier turn installed under the same name
    // still serves, and otherwise `gh` keeps its non-gateway behaviour.
    ...(personalGateway && ghGatewayKitSeed
      ? [
          `gh_gateway_kit_seed=${shellQuote(ghGatewayKitSeed)}`,
          `gh_gateway_kit_file="$wrapper_dir/"${shellQuote(GH_GATEWAY_KIT_FILE_NAME)}`,
          'if [ -f "$gh_gateway_kit_seed" ]; then',
          '  if mv -f "$gh_gateway_kit_seed" "$gh_gateway_kit_file.tmp.$$" && chmod 0644 "$gh_gateway_kit_file.tmp.$$" && mv -f "$gh_gateway_kit_file.tmp.$$" "$gh_gateway_kit_file"; then',
          // Kits of earlier releases go once a day old, so a gh command
          // still running from an earlier turn keeps the kit it sourced.
          `    find "$wrapper_dir" -maxdepth 1 -type f -name 'gh-gateway-*.sh' ! -name ${shellQuote(GH_GATEWAY_KIT_FILE_NAME)} -mtime +0 -exec rm -f {} + 2>/dev/null || true`,
          "  else",
          '    rm -f "$gh_gateway_kit_seed" "$gh_gateway_kit_file.tmp.$$"',
          "  fi",
          "fi",
        ]
      : []),
    // The chat's own credential selection for gh, glab and az, sourced by
    // the box-wide wrappers below for commands of this chat.
    'cli_session_wrapper="$git_session_dir/cli-wrapper.sh"',
    "cat > \"$cli_session_wrapper.tmp.$$\" <<'CLI_WRAPPER_EOF'",
    'case "$tool" in',
    "  gh) provider=github; token_env=GH_TOKEN ;;",
    "  glab) provider=gitlab; token_env=GITLAB_TOKEN ;;",
    "  az) provider=azure_devops; token_env=AZURE_DEVOPS_EXT_PAT ;;",
    "  *) provider=; token_env= ;;",
    "esac",
    // A credential profile that delivered this tool's token variable to the
    // command wins over the platform binding (docs/secrets.md, "Credential
    // profiles"): run the real tool with the inherited value.
    'if [ -n "$token_env" ]; then',
    '  case ",${OPENGENI_CREDENTIAL_PROFILE_VARS:-}," in',
    '    *",$token_env,"*) provider= ;;',
    "  esac",
    "fi",
    "hash_binding_id() {",
    "  if command -v sha256sum >/dev/null 2>&1; then printf '%s' \"$1\" | sha256sum | cut -c1-32; return; fi",
    "  if command -v shasum >/dev/null 2>&1; then printf '%s' \"$1\" | shasum -a 256 | cut -c1-32; return; fi",
    "  if command -v openssl >/dev/null 2>&1; then printf '%s' \"$1\" | openssl dgst -sha256 | sed 's/^.*= //' | cut -c1-32; return; fi",
    "  printf '%s\\n' 'No SHA-256 utility is available to select OPENGENI_GIT_BINDING' >&2",
    "  return 127",
    "}",
    "binding_hash_allowed() {",
    '  case "$provider|$1" in',
    ...allowedWrapperHashes,
    "    *) return 1 ;;",
    "  esac",
    "}",
    "binding_hash_is_brokered() {",
    '  case "$provider|$1" in',
    ...brokeredBindingHashCases,
    "    *) return 1 ;;",
    "  esac",
    "}",
    "binding_hash_for_origin() {",
    '  case "$provider|$1" in',
    ...originWrapperHashes,
    "    *) return 1 ;;",
    "  esac",
    "}",
    "origin_is_brokered() {",
    '  case "$provider|$1" in',
    ...brokeredOriginCases,
    "    *) return 1 ;;",
    "  esac",
    "}",
    "sole_binding_hash() {",
    '  case "$provider" in',
    ...soleWrapperHashes,
    "    *) return 1 ;;",
    "  esac",
    "}",
    "provider_store_host_for_origin() {",
    '  case "$provider|$1" in',
    ...providerStoreOriginHosts,
    "    *) return 1 ;;",
    "  esac",
    "}",
    `multi_binding_providers=${shellQuote(multiWrapperProviders.join(" "))}`,
    `broker_only_providers=${shellQuote(brokerOnlyProviders.join(" "))}`,
    // `gh` as the person, only when this session has a personal GitHub gateway.
    ...(personalGateway
      ? [
          `gh_gateway_base=${shellQuote(personalGateway.base)}`,
          `gh_gateway_binding=${shellQuote(personalGateway.bindingHash)}`,
          `gh_gateway_kit="\${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}/"${shellQuote(GH_GATEWAY_KIT_FILE_NAME)}`,
          'if [ "$provider" = github ] && [ -r "$gh_gateway_kit" ]; then . "$gh_gateway_kit"; fi',
        ]
      : []),
    'if [ -n "$provider" ]; then',
    "  binding_hash=",
    '  if [ -n "${OPENGENI_GIT_BINDING:-}" ]; then',
    '    binding_hash="$(hash_binding_id "$OPENGENI_GIT_BINDING")"',
    '    binding_hash_is_brokered "$binding_hash" && { printf \'%s\\n\' "$tool provider API authentication is host-brokered for OPENGENI_GIT_BINDING; use the configured provider MCP tools" >&2; exit 2; }',
    '    binding_hash_allowed "$binding_hash" || { printf \'%s\\n\' "OPENGENI_GIT_BINDING does not select a $provider credential attached to this session" >&2; exit 2; }',
    "  elif command -v git >/dev/null 2>&1; then",
    '    origin="$(git config --get remote.origin.url 2>/dev/null || true)"',
    '    [ -z "$origin" ] || ! origin_is_brokered "$origin" || { printf \'%s\\n\' "$tool provider API authentication is host-brokered for this repository; use the configured provider MCP tools" >&2; exit 2; }',
    '    [ -z "$origin" ] || binding_hash="$(binding_hash_for_origin "$origin" 2>/dev/null || true)"',
    "  fi",
    '  [ -n "$binding_hash" ] || binding_hash="$(sole_binding_hash 2>/dev/null || true)"',
    '  if [ -n "$binding_hash" ]; then',
    '    token_file="$opengeni_git_session_dir/$binding_hash-token"',
    "  else",
    ...(unavailableProviderCases.length > 0
      ? ['    case "$provider" in', ...unavailableProviderCases, "    esac"]
      : []),
    '    case " $broker_only_providers " in',
    '      *" $provider "*) printf \'%s\\n\' "$tool provider API authentication is host-brokered for this session; use the configured provider MCP tools" >&2; exit 2 ;;',
    "    esac",
    '    case " $multi_binding_providers " in',
    '      *" $provider "*) printf \'%s\\n\' "Unable to select one of multiple $provider credentials; run inside an attached repository, or inspect ${OPENGENI_GIT_BINDINGS_FILE:-$HOME/.opengeni/git-bindings.json} and set OPENGENI_GIT_BINDING" >&2; exit 2 ;;',
    "    esac",
    '    case "$provider" in',
    '      github) token_file="${OPENGENI_GIT_TOKEN_FILE:-$HOME/.opengeni/git-token}" ;;',
    '      *) token_file="${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/$provider-token" ;;',
    "    esac",
    "  fi",
    "  token=",
    '  provider_store_host="$(provider_store_host_for_origin "${origin:-}" 2>/dev/null || true)"',
    '  if [ -z "${OPENGENI_GIT_BINDING:-}" ] && [ -n "$provider_store_host" ] && [ -r "${OPENGENI_GIT_CREDENTIALS_FILE:-}" ]; then',
    '    provider_credential="$(printf \'protocol=https\\nhost=%s\\n\\n\' "$provider_store_host" | git credential-store --file="$OPENGENI_GIT_CREDENTIALS_FILE" get)"',
    '    while IFS="=" read -r key value; do',
    '      if [ "$key" = password ]; then token="$value"; fi',
    "    done <<PROVIDER_CREDENTIAL_EOF",
    "$provider_credential",
    "PROVIDER_CREDENTIAL_EOF",
    "    unset provider_credential",
    '  elif [ -f "$token_file" ]; then',
    '    token="$(cat "$token_file" 2>/dev/null || true)"',
    "  fi",
    '    if [ -n "$token" ]; then',
    '      case "$token_env" in',
    '        GH_TOKEN) export GH_TOKEN="$token" ;;',
    "        GITLAB_TOKEN)",
    '          case "$token" in',
    '            glpat-*) unset GITLAB_ACCESS_TOKEN OAUTH_TOKEN GLAB_IS_OAUTH2; export GITLAB_TOKEN="$token" ;;',
    '            *) unset GITLAB_TOKEN GITLAB_ACCESS_TOKEN; export OAUTH_TOKEN="$token"; export GLAB_IS_OAUTH2=true ;;',
    "          esac",
    "          ;;",
    '        AZURE_DEVOPS_EXT_PAT) export AZURE_DEVOPS_EXT_PAT="$token" ;;',
    "      esac",
    "    fi",
    "fi",
    "CLI_WRAPPER_EOF",
    'chmod 0600 "$cli_session_wrapper.tmp.$$"',
    'mv -f "$cli_session_wrapper.tmp.$$" "$cli_session_wrapper"',
    "for opengeni_git_cli_tool in gh glab az; do",
    '  wrapper="$wrapper_dir/$opengeni_git_cli_tool"',
    "  cat > \"$wrapper.tmp.$$\" <<'CLI_WRAPPER_EOF'",
    "#!/usr/bin/env sh",
    "set -eu",
    platformCredentialSelectionLine(),
    `opengeni_git_session_dir="${GIT_SESSION_DIR_OR_LATEST}"`,
    'tool="${0##*/}"',
    // Sets the chat's credentials for the tool (or runs gh as the person and
    // exits), then the real tool runs.
    '[ ! -r "$opengeni_git_session_dir/cli-wrapper.sh" ] || . "$opengeni_git_session_dir/cli-wrapper.sh"',
    ...CLI_WRAPPER_EXEC_REAL_TOOL_LINES,
    "CLI_WRAPPER_EOF",
    '  chmod 0755 "$wrapper.tmp.$$"',
    '  mv -f "$wrapper.tmp.$$" "$wrapper"',
    "done",
    // Box-wide, so the same for every chat: the gh gateway part only acts
    // under a gh that runs as the person.
    ...gitCommandWrapperCommandLines(true),
    // Directories of chats idle for a day go: their passes expired long ago,
    // and a chat's next setup writes its directory again.
    'find "$git_credentials_root/sessions" -mindepth 1 -maxdepth 1 -type d ! -name "${git_session_dir##*/}" -mmin +1440 -exec rm -rf {} + 2>/dev/null || true',
    // So do the box-wide binding files of earlier releases, once just as old.
    'find "$git_credentials_root" -maxdepth 1 -type f \\( -name http-broker.gitconfig -o -name "????????????????????????????????-token" \\) -mmin +1440 -exec rm -f {} + 2>/dev/null || true',
    // A process outside any chat (a person's terminal) uses the chat whose
    // setup ran last.
    'ln -sfn "${git_session_dir##*/}" "$git_credentials_root/sessions/latest" 2>/dev/null || true',
    "if [ -d /etc/profile.d ] && [ -w /etc/profile.d ]; then",
    '  printf \'%s\\n\' \'case ":$PATH:" in *":${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}:"*) ;; *) export PATH="${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}:$PATH" ;; esac\' > /etc/profile.d/opengeni-git-cli.sh',
    "fi",
  ];
}
