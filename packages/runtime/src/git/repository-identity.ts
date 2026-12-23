import {
  type ResourceRef,
  gitCredentialBindingIdForRepository,
  gitCredentialProviderForRepository,
  resourceMountPath,
} from "@opengeni/contracts";
import { posix as posixPath } from "node:path";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { gitCredentialBindingKey } from "./credential-bindings";
import type { GitCredentialBindingSeed, GitRepositoryIdentity } from "./credential-seeds";

/**
 * Writes each cloned repository's commit identity into its local Git config
 * from its own credential binding, and a box-wide default into the global
 * config for repositories the agent creates itself. A repository whose
 * identity was set by someone else (no `opengeni.managedIdentity` marker) is
 * left alone; a managed identity whose binding no longer carries one is
 * cleared so the box-wide default applies again. A repository whose binding is
 * unavailable in this turn keeps the identity it has, so commits there don't
 * switch to the box-wide default's author. A folder that never got one still
 * uses that default.
 */
export function repositoryIdentityCommandLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): string[] {
  const identityByBinding = new Map<string, GitRepositoryIdentity>();
  const unavailableBindings = new Set<string>();
  for (const binding of bindings) {
    if (binding.unavailable) {
      unavailableBindings.add(
        gitCredentialBindingKey(binding.provider, binding.credentialBindingId),
      );
      continue;
    }
    if (binding.identity?.name && binding.identity.email) {
      identityByBinding.set(
        gitCredentialBindingKey(binding.provider, binding.credentialBindingId),
        binding.identity,
      );
    }
  }
  const calls: string[] = [];
  let defaultIdentity: GitRepositoryIdentity | undefined;
  // A repository always gets an explicit committer (the author unless one is
  // configured); the global default only a differing one. See
  // apply_managed_identity.
  const identityArguments = (identity: GitRepositoryIdentity, scope: "repository" | "default") => {
    const committer =
      identity.committer?.name && identity.committer.email
        ? identity.committer
        : scope === "repository"
          ? identity
          : null;
    return [identity.name, identity.email, ...(committer ? [committer.name, committer.email] : [])]
      .map(shellQuote)
      .join(" ");
  };
  let defaultIsPersonal = true;
  let keepsIdentity = false;
  for (const resource of resources) {
    if (resource.subpath) continue;
    const provider = gitCredentialProviderForRepository(resource);
    const bindingId = provider ? gitCredentialBindingIdForRepository(resource, provider) : null;
    const bindingKey =
      provider && bindingId ? gitCredentialBindingKey(provider, bindingId) : undefined;
    if (bindingKey && unavailableBindings.has(bindingKey)) {
      keepsIdentity = true;
      continue;
    }
    const identity = bindingKey ? identityByBinding.get(bindingKey) : undefined;
    const target = shellQuote(posixPath.join("/workspace", resourceMountPath(resource)));
    if (identity) {
      calls.push(
        `configure_repository_identity ${target} ${identityArguments(identity, "repository")} || true`,
      );
      // Repositories the agent creates itself default to the App identity
      // when one is attached (the established behavior), else the person's.
      const personal = resource.connectionType === "github_personal";
      if (!defaultIdentity || (defaultIsPersonal && !personal)) {
        defaultIdentity = identity;
        defaultIsPersonal = personal;
      }
    } else {
      calls.push(`clear_repository_identity ${target} || true`);
    }
  }
  if (calls.length === 0 && !keepsIdentity) return [];
  return [
    "repository_identity_root() {",
    '  [ -d "$1" ] || return 1',
    '  identity_top="$(command git -C "$1" rev-parse --show-toplevel 2>/dev/null)" || return 1',
    '  [ "$identity_top" = "$(cd "$1" && pwd -P)" ]',
    "}",
    // Managed means Opengeni wrote the current values and recorded them.
    // A value someone changed since (the person or the agent, on purpose) is
    // theirs: the marker is dropped and the repository is left alone.
    // identity_config <repository dir, or empty for global> <config args...>
    "identity_config() {",
    '  identity_dir="$1"',
    "  shift",
    '  if [ -n "$identity_dir" ]; then',
    '    command git -C "$identity_dir" config --local "$@"',
    "  else",
    '    git_global_config "$@"',
    "  fi",
    "}",
    "identity_value() {",
    '  identity_config "$1" --get "$2" 2>/dev/null || true',
    "}",
    "managed_identity_current() {",
    '  [ "$(identity_value "$1" opengeni.managedidentity)" = true ] &&',
    '    [ "$(identity_value "$1" user.name)" = "$(identity_value "$1" opengeni.managedname)" ] &&',
    '    [ "$(identity_value "$1" user.email)" = "$(identity_value "$1" opengeni.managedemail)" ] &&',
    '    [ "$(identity_value "$1" committer.name)" = "$(identity_value "$1" opengeni.managedcommittername)" ] &&',
    '    [ "$(identity_value "$1" committer.email)" = "$(identity_value "$1" opengeni.managedcommitteremail)" ]',
    "}",
    // Removes a committer Opengeni wrote (still unchanged), so user.* covers
    // the committer again.
    "release_managed_committer() {",
    '  if [ -n "$(identity_value "$1" opengeni.managedcommitteremail)" ] &&',
    '    [ "$(identity_value "$1" committer.name)" = "$(identity_value "$1" opengeni.managedcommittername)" ] &&',
    '    [ "$(identity_value "$1" committer.email)" = "$(identity_value "$1" opengeni.managedcommitteremail)" ]; then',
    '    identity_config "$1" --unset-all committer.name >/dev/null 2>&1 || true',
    '    identity_config "$1" --unset-all committer.email >/dev/null 2>&1 || true',
    "  fi",
    "  for managed_key in opengeni.managedcommittername opengeni.managedcommitteremail; do",
    '    identity_config "$1" --unset-all "$managed_key" >/dev/null 2>&1 || true',
    "  done",
    "}",
    "forget_managed_identity() {",
    '  release_managed_committer "$1"',
    "  for managed_key in opengeni.managedidentity opengeni.managedname opengeni.managedemail opengeni.managedcommittername opengeni.managedcommitteremail; do",
    '    identity_config "$1" --unset-all "$managed_key" >/dev/null 2>&1 || true',
    "  done",
    "}",
    // apply_managed_identity <repository dir, or empty for global> <name> <email>
    //   [<committer name> <committer email>]; the committer defaults to the author.
    "apply_managed_identity() {",
    '  if [ "$(identity_value "$1" opengeni.managedidentity)" = true ]; then',
    '    if ! managed_identity_current "$1"; then',
    '      forget_managed_identity "$1"',
    "      return 0",
    "    fi",
    '  elif [ -n "$(identity_value "$1" user.email)" ]; then',
    "    return 0",
    "  fi",
    '  identity_config "$1" user.name "$2"',
    '  identity_config "$1" user.email "$3"',
    '  identity_config "$1" opengeni.managedName "$2"',
    '  identity_config "$1" opengeni.managedEmail "$3"',
    // committer.* wins over user.* at every config level, so it is written
    // only when asked: always for a repository (a global default committer
    // must never leak into it), and for the global default only when the
    // committer differs from the author.
    '  if [ -n "${4:-}" ] && [ -n "${5:-}" ]; then',
    '    identity_config "$1" committer.name "$4"',
    '    identity_config "$1" committer.email "$5"',
    '    identity_config "$1" opengeni.managedCommitterName "$4"',
    '    identity_config "$1" opengeni.managedCommitterEmail "$5"',
    "  else",
    '    release_managed_committer "$1"',
    "  fi",
    '  identity_config "$1" opengeni.managedIdentity true',
    "}",
    "remove_managed_identity() {",
    '  [ "$(identity_value "$1" opengeni.managedidentity)" = true ] || return 0',
    '  if managed_identity_current "$1"; then',
    "    for managed_key in user.name user.email committer.name committer.email; do",
    '      identity_config "$1" --unset-all "$managed_key" >/dev/null 2>&1 || true',
    "    done",
    "  fi",
    '  forget_managed_identity "$1"',
    "}",
    "configure_repository_identity() {",
    '  repository_identity_root "$1" || return 0',
    '  apply_managed_identity "$@"',
    "}",
    "clear_repository_identity() {",
    '  repository_identity_root "$1" || return 0',
    '  remove_managed_identity "$1"',
    "}",
    ...calls,
    // The box-wide default goes to the shared global config: one locked unit.
    defaultIdentity
      ? `with_git_global_config_lock apply_managed_identity '' ${identityArguments(defaultIdentity, "default")} || true`
      : "with_git_global_config_lock remove_managed_identity '' || true",
  ];
}
