import {
  type ResourceRef,
  assertUniqueResourceMountPaths,
  normalizeRepositorySubpath,
  resourceMountPath,
} from "@opengeni/contracts";
import { posix as posixPath } from "node:path";
import { unavailableRepositories } from "../git/credential-bindings";
import { gitCredentialHelperCommandLines } from "../git/credential-helper";
import type {
  GitCredentialBindingSeed,
  StagedGitCredentialBindingSeed,
} from "../git/credential-seeds";
import { GIT_GLOBAL_CONFIG_FUNCTION_LINES } from "../git/global-config";
import { sandboxGitProvisioningGuardLines } from "../git/provisioning-guard";
import { repositoryIdentityCommandLines } from "../git/repository-identity";
import { gitShellHelperValue } from "../git/token-writer";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { platformGitCredentialSetupLines } from "../sandbox/platform-credentials";
import { repositoryHasExplicitGitConnection } from "./git-connection";
import {
  RECOVERED_REPOSITORY_PREFIX,
  SKIPPED_OPTIONAL_REPOSITORY_PREFIX,
} from "./recovered-folders";

/**
 * Wall-clock bound for one automatically attached (optional) repository clone,
 * and the share of the repository-clone lifecycle command all optional clones
 * may use. Both stay below SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS so a hung
 * optional fetch is skipped with a warning instead of failing sandbox setup.
 * Explicitly attached repositories are not bounded here.
 */
export const OPTIONAL_REPOSITORY_CLONE_TIMEOUT_SECONDS = 60;

const OPTIONAL_REPOSITORY_CLONE_BUDGET_SECONDS = 90;

const cloneRepositoryFunctionLines: readonly string[] = [
  "clone_repository() {",
  '  target="$1"',
  '  uri="$2"',
  '  ref="$3"',
  '  subpath="$4"',
  '  expected_commit="${5:-}"',
  // Command-only helper selection: neither the credential nor its helper is
  // persisted in .git/config. The run-credential wrapper supplies the current
  // provider store path before this command starts; Git performs exact-host
  // matching in that store. No matching entry means an anonymous fetch.
  '  repository_credential_source="${6:-connection}"',
  "  repository_git() {",
  '    if [ "$repository_credential_source" = provider ]; then',
  // Only the worker-stamped provider configuration is eligible after the reset.
  // Prepend in reverse order so Git sees the original helper chain, including
  // empty entries that reset it. Values remain single argv elements, never eval.
  '      if [ -n "${OPENGENI_PROVIDER_GIT_CONFIG_COUNT:-}" ]; then',
  '        provider_config_count="${OPENGENI_PROVIDER_GIT_CONFIG_COUNT:-0}"',
  '        case "$provider_config_count" in ""|*[!0-9]*) return 1 ;; esac',
  '        [ "$provider_config_count" -le 129 ] || return 1',
  '        while [ "$provider_config_count" -gt 0 ]; do',
  "          provider_config_count=$((provider_config_count - 1))",
  '          provider_config_key="$(printenv "GIT_CONFIG_KEY_$provider_config_count")" || return 1',
  '          provider_config_key="$(printf "%s" "$provider_config_key" | tr "[:upper:]" "[:lower:]")"',
  '          if [ "$provider_config_key" = credential.helper ]; then',
  '            provider_config_value="$(printenv "GIT_CONFIG_VALUE_$provider_config_count" && printf .)" || return 1',
  // printenv adds one newline; strip it plus the sentinel, not value newlines.
  '            provider_config_value="${provider_config_value%?}"',
  '            provider_config_value="${provider_config_value%?}"',
  '            set -- -c "credential.helper=$provider_config_value" "$@"',
  "          fi",
  "        done",
  '        GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS= command git -c credential.helper= "$@"',
  "        return $?",
  "      fi",
  '      GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS= command git -c credential.helper= -c \'credential.helper=!f() { test "$1" = get && test -n "$OPENGENI_GIT_CREDENTIALS_FILE" && sed "/^path=/d" | git credential-store --file="$OPENGENI_GIT_CREDENTIALS_FILE" get; }; f\' "$@"',
  '    elif [ -n "${OPENGENI_GIT_CREDENTIALS_FILE:-}" ] || [ -n "${OPENGENI_PROVIDER_GIT_CONFIG_COUNT:-}" ]; then',
  // Reset the provider's GIT_CONFIG_* helper for this explicit connection,
  // leaving its platform binding, broker route and askpass behavior intact.
  `      command git -c credential.helper= -c credential.helper=${gitShellHelperValue('"${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/helper"')} "$@"`,
  "    else",
  '      command git "$@"',
  "    fi",
  "  }",
  // A folder another user owns (for example after `chown -R` on the workspace machine) is
  // not a broken repository: Git only refuses to read it. Trust exactly that
  // path (and its resolved form) in the global Git config and keep the work
  // tree as it is. The message is matched in the C locale, in both wordings.
  "  repository_trust_owner() {",
  '    trust_output="$(export LC_ALL=C; repository_git -C "$target" rev-parse --is-inside-work-tree 2>&1 >/dev/null)" && return 0',
  '    case "$trust_output" in *"dubious ownership"*|*"unsafe repository"*) ;; *) return 0 ;; esac',
  '    trust_resolved="$(cd "$target" 2>/dev/null && pwd -P)" || trust_resolved="$target"',
  '    for trust_path in "$target" "$trust_resolved"; do',
  // Parallel clones share one global config file: check and add as one unit.
  '      with_git_global_config_lock repository_trust_path "$trust_path" || true',
  "    done",
  '    if repository_git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
  '      echo "Repository resource at $target is owned by another user; added it to safe.directory"',
  "    else",
  '      echo "Repository resource at $target is owned by another user and could not be trusted with safe.directory" >&2',
  "    fi",
  "  }",
  "  repository_trust_path() {",
  '    if command git config --global --get-all safe.directory 2>/dev/null | grep -Fqx -- "$1"; then return 0; fi',
  '    git_global_config --add safe.directory "$1" >/dev/null 2>&1',
  "  }",
  // Whether a readable work tree still serves the pinned commit. The clone
  // records the commit it materialized, so the agent's own commits, branches
  // and rebases keep the folder while the pin is unchanged, and a changed pin
  // (in either direction) does not. Folders cloned before the record existed
  // count when HEAD is the pin or built on it, and get the record.
  "  repository_pin_kept() {",
  '    if [ -z "$expected_commit" ]; then return 0; fi',
  '    pin_recorded="$(repository_git -C "$target" config --get opengeni.materializedCommit 2>/dev/null || true)"',
  '    if [ -n "$pin_recorded" ]; then',
  '      if [ "$pin_recorded" = "$expected_commit" ]; then return 0; fi',
  "      return 1",
  "    fi",
  '    pin_head="$(repository_git -C "$target" rev-parse --verify --quiet HEAD 2>/dev/null || true)"',
  '    if [ -z "$pin_head" ]; then return 1; fi',
  '    if [ "$pin_head" != "$expected_commit" ] && ! repository_git -C "$target" merge-base --is-ancestor "$expected_commit" "$pin_head" >/dev/null 2>&1; then return 1; fi',
  '    repository_git -C "$target" config opengeni.materializedCommit "$expected_commit" >/dev/null 2>&1 || true',
  "    return 0",
  "  }",
  // Never delete a folder that may hold work. Rename it to a sibling (a mount
  // point cannot be renamed, so its entries are moved, which copies them across
  // the mount), report where it went, and let the caller clone fresh into the
  // empty target. The argument is the reason code the hook turns into text.
  "  repository_move_aside() {",
  '    move_base="${target}.opengeni-recovered-$(date -u +%Y%m%dT%H%M%SZ)"',
  '    move_path="$move_base"',
  "    move_index=1",
  '    while [ -e "$move_path" ] || [ -L "$move_path" ]; do',
  "      move_index=$((move_index + 1))",
  '      move_path="${move_base}-${move_index}"',
  "    done",
  '    if ! mv "$target" "$move_path" 2>/dev/null; then',
  // A concurrent setup already moved it.
  '      if [ ! -e "$target" ] && [ ! -L "$target" ]; then return 0; fi',
  "      move_failed=1",
  '      if [ -d "$target" ] && [ ! -L "$target" ] && mkdir "$move_path" 2>/dev/null; then',
  '        find "$target" -mindepth 1 -maxdepth 1 -exec mv -- {} "$move_path/" \\; 2>/dev/null || true',
  '        if [ -z "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then',
  "          move_failed=0",
  "        else",
  // Keep the folder whole: put back what was moved.
  '          find "$move_path" -mindepth 1 -maxdepth 1 -exec mv -- {} "$target/" \\; 2>/dev/null || true',
  '          rmdir "$move_path" 2>/dev/null || true',
  "        fi",
  "      fi",
  '      if [ "$move_failed" -ne 0 ]; then',
  '        if [ -e "$move_path" ]; then',
  '          echo "Could not move the repository folder $target aside, so it was not re-cloned. Nothing was deleted; some entries are in $move_path." >&2',
  "        else",
  '          echo "Could not move the repository folder $target aside, so it was not re-cloned. Nothing was deleted." >&2',
  "        fi",
  "        exit 1",
  "      fi",
  "    fi",
  // One write per line, tagged with this run's token so no other output
  // (a remote's fetch messages) can pass for it.
  `    printf '%s [%s]: %s\\t%s\\t%s\\n' ${shellQuote(RECOVERED_REPOSITORY_PREFIX)} "\${OPENGENI_REPOSITORY_NOTICE_TOKEN:-}" "$target" "$move_path" "$1" >&2`,
  "  }",
  '  if [ -e "$target" ] && { [ -f "$target" ] || [ -n "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; }; then',
  // This hook re-runs every turn on a long-lived box, so \"non-empty\" alone is not
  // proof of a completed materialization: an interrupted clone (worker crash /
  // lifecycle timeout mid-mv/cp) leaves a partial tree that would otherwise pass
  // this check forever. A full-repo target must actually BE a work tree to be
  // skipped; anything else is moved aside, never deleted, and rebuilt. Subpath
  // extracts are not git repos: for those the plain non-empty check stands (no
  // stronger signal is available, pinned or not).
  '    if [ -n "$subpath" ]; then',
  '      echo "Repository resource already present at $target"',
  "      return 0",
  "    fi",
  "    repository_trust_owner",
  '    if repository_git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
  '      present_head="$(repository_git -C "$target" rev-parse --verify --quiet HEAD 2>/dev/null || true)"',
  '      if [ -n "$expected_commit" ]; then',
  "        if repository_pin_kept; then",
  '          echo "Repository resource already present at $target"',
  "          return 0",
  "        fi",
  '        echo "Repository resource at $target does not match expected commit; rematerializing" >&2',
  "        repository_move_aside pin",
  // An empty remote materializes as an unborn branch (below). If the remote now
  // has that branch and the mount still holds nothing but `.git` (no agent work,
  // committed or not), clone it properly instead of keeping the stub. Commits
  // on any other branch keep the stub: re-fetching the requested ref would fail.
  '      elif [ -z "$present_head" ] && [ -z "$(find "$target" -mindepth 1 -maxdepth 1 ! -name .git -print -quit 2>/dev/null)" ] && unborn_ref="$(repository_git -C "$target" symbolic-ref --quiet HEAD 2>/dev/null)" && present_refs="$(repository_git -C "$target" ls-remote origin "$unborn_ref" 2>/dev/null)" && [ -n "$present_refs" ]; then',
  '        echo "Repository resource remote for $target now has commits; rematerializing" >&2',
  // The stub Opengeni created holds no work while it has no refs and nothing
  // staged, as Git itself confirms; anything more is moved aside like any
  // other work.
  '        if stub_refs="$(repository_git -C "$target" for-each-ref 2>/dev/null)" && [ -z "$stub_refs" ] && stub_files="$(repository_git -C "$target" ls-files 2>/dev/null)" && [ -z "$stub_files" ]; then',
  '          rm -rf "$target/.git"',
  "        else",
  "          repository_move_aside remote-commits",
  "        fi",
  "      else",
  '        echo "Repository resource already present at $target"',
  "        return 0",
  "      fi",
  // Only Opengeni's own temporary clones, nested by a lost install race.
  '    elif [ -d "$target" ] && [ ! -L "$target" ] && [ -z "$(find "$target" -mindepth 1 -maxdepth 1 ! -name "${target##*/}.tmp.*" -print -quit 2>/dev/null)" ]; then',
  '      echo "Re-materializing partial repository resource at $target" >&2',
  '      find "$target" -mindepth 1 -maxdepth 1 -name "${target##*/}.tmp.*" -exec rm -rf {} +',
  "    else",
  '      echo "Re-materializing partial repository resource at $target" >&2',
  "      repository_move_aside unreadable",
  "    fi",
  "  fi",
  '  mkdir -p "$(dirname "$target")"',
  '  tmp="${target}.tmp.$$"',
  '  rm -rf "$tmp"',
  "  fetch_output=''",
  "  remote_refs=''",
  "  remote_empty=0",
  "  repository_empty=0",
  // Fetch failures must not leak the pid-suffixed tmp clone beside the mount
  // (set -eu would exit before any cleanup). Fetch diagnostics are held back so
  // an empty remote (below) does not print a misleading "couldn't find remote
  // ref"; every other outcome replays them unchanged.
  // A plain depth-1 fetch, not a blob-less partial clone: the checkout below
  // needs every blob of that one commit anyway, and fetching them lazily in a
  // second promisor round made a 10k-file repository take ~16 s instead of ~5 s.
  '  if ! { repository_git -c init.defaultBranch=main init "$tmp" >/dev/null && repository_git -C "$tmp" remote add origin "$uri" && fetch_output="$(repository_git -C "$tmp" fetch --depth 1 --no-tags origin "$ref" 2>&1)"; }; then',
  // A freshly created repository has no refs at all, so no ref can be fetched.
  // `ls-remote` succeeding with no output (it fails on auth or access errors)
  // proves that. Attaching such a repository is valid: leave an initialized
  // repository with origin configured on the requested branch, unborn, so the
  // agent can commit and `git push origin <branch>`. A pinned commit, a subpath,
  // or a non-branch ref cannot exist on an empty remote and stays fatal.
  '    if [ -d "$tmp/.git" ] && remote_refs="$(repository_git -C "$tmp" ls-remote origin 2>/dev/null)" && [ -z "$remote_refs" ]; then',
  "      remote_empty=1",
  '      empty_branch="${ref#refs/heads/}"',
  '      if [ "$empty_branch" = HEAD ]; then empty_branch=main; fi',
  '      case "$empty_branch" in',
  "        refs/*|pull/*/head|pull/*/merge) empty_branch='' ;;",
  "        *[!0-9a-f]*) ;;",
  // All-hex refs of commit-SHA length (abbreviated or full) are commits, which
  // an empty remote cannot have.
  '        *) if [ "${#empty_branch}" -ge 7 ] && [ "${#empty_branch}" -le 64 ]; then empty_branch=\'\'; fi ;;',
  "      esac",
  // Track origin like `git clone` of an empty repository does, so a plain
  // `git push` works after the first commit.
  '      if [ -z "$expected_commit" ] && [ -z "$subpath" ] && [ -n "$empty_branch" ] && command git check-ref-format "refs/heads/$empty_branch" >/dev/null 2>&1 && repository_git -C "$tmp" symbolic-ref HEAD "refs/heads/$empty_branch" && repository_git -C "$tmp" config "branch.$empty_branch.remote" origin && repository_git -C "$tmp" config "branch.$empty_branch.merge" "refs/heads/$empty_branch"; then',
  "        repository_empty=1",
  '        echo "Repository resource remote is empty; $target starts on unborn branch $empty_branch"',
  "      fi",
  "    fi",
  '    if [ "$repository_empty" -eq 0 ]; then',
  '      if [ -n "$fetch_output" ]; then printf \'%s\\n\' "$fetch_output" >&2; fi',
  '      rm -rf "$tmp"',
  '      echo "Repository resource fetch failed for $target" >&2',
  '      if [ "$remote_empty" -eq 1 ]; then',
  '        echo "The remote repository is empty; attach it by branch name, without a pinned commit or subpath, until it has commits." >&2',
  "      else",
  '        echo "Check repository access and the requested ref. Use a full commit SHA or an existing branch, tag, or PR ref; an abbreviated commit SHA is not a fetchable remote ref." >&2',
  "      fi",
  "      exit 1",
  "    fi",
  '  elif [ -n "$fetch_output" ]; then',
  "    printf '%s\\n' \"$fetch_output\" >&2",
  "  fi",
  // origin/HEAD is best-effort: workspace capture diffs the branch against it
  // when present and already treats a missing origin/HEAD as additive. `git
  // remote set-head` only accepts a branch that the fetch materialized under
  // refs/remotes/origin/, so a PR ref (pull/N/head), a tag, or a commit SHA
  // must not turn a successful fetch into a failed clone.
  '  if repository_git -C "$tmp" rev-parse --verify --quiet "refs/remotes/origin/$ref" >/dev/null; then',
  '    repository_git -C "$tmp" remote set-head origin "$ref" >/dev/null || true',
  "  fi",
  '  if [ "$repository_empty" -eq 0 ] && ! repository_git -C "$tmp" checkout --detach FETCH_HEAD >/dev/null; then',
  '    rm -rf "$tmp"',
  '    echo "Repository resource fetch failed for $target" >&2',
  "    exit 1",
  "  fi",
  '  if [ -n "$expected_commit" ] && [ "$(repository_git -C "$tmp" rev-parse HEAD)" != "$expected_commit" ]; then',
  '    echo "Repository resource resolved to an unexpected commit for $target" >&2',
  '    rm -rf "$tmp"',
  "    exit 1",
  "  fi",
  '  if [ -n "$expected_commit" ] && [ -z "$subpath" ]; then',
  '    repository_git -C "$tmp" config opengeni.materializedCommit "$expected_commit"',
  "  fi",
  '  if [ -n "$subpath" ]; then',
  '    if [ ! -e "$tmp/$subpath" ]; then',
  '      echo "Repository subpath not found: $subpath" >&2',
  '      rm -rf "$tmp"',
  "      exit 1",
  "    fi",
  '    if [ -d "$tmp/$subpath" ]; then',
  '      mkdir -p "$target"',
  '      cp -a "$tmp/$subpath/." "$target/"',
  "    else",
  '      rmdir "$target" 2>/dev/null || true',
  '      cp -a "$tmp/$subpath" "$target"',
  "    fi",
  '    rm -rf "$tmp"',
  "  else",
  '    rmdir "$target" 2>/dev/null || true',
  // Two concurrent turn holders can race this install: without the existence
  // re-check the loser's un-flagged `mv` would nest its tmp clone INSIDE the
  // winner's tree as <name>.tmp.<pid>. If the winner produced a valid work tree,
  // accept it. Anything else that appeared there is moved aside, never
  // overwritten; an empty survivor is a mount point, so install into it by
  // content copy instead of rename.
  '    if [ -e "$target" ]; then',
  '      if repository_git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
  "        if repository_pin_kept; then",
  '          rm -rf "$tmp"',
  '          echo "Repository resource already present at $target"',
  "          return 0",
  "        fi",
  "        repository_move_aside pin",
  '      elif [ -f "$target" ] || [ -L "$target" ] || [ -n "$(find "$target" -mindepth 1 -maxdepth 1 -print -quit 2>/dev/null)" ]; then',
  "        repository_move_aside unreadable",
  "      fi",
  "    fi",
  '    if [ -e "$target" ]; then',
  '      cp -a "$tmp/." "$target/"',
  '      rm -rf "$tmp"',
  "    else",
  '      mv "$tmp" "$target"',
  "    fi",
  '    repository_git -C "$target" rev-parse --is-inside-work-tree >/dev/null',
  "  fi",
  '  if [ ! -e "$target" ]; then',
  '    echo "Repository resource was not materialized at $target" >&2',
  "    exit 1",
  "  fi",
  '  echo "Repository resource ready at $target"',
  "}",
];

/**
 * The optional-clone runner, emitted only when a repository is optional. Each
 * optional clone runs `clone_repository` in its own `sh` under `timeout`, which
 * signals the whole process group, so a hung `git fetch` cannot outlive its
 * bound and hold the lifecycle command open. The trap removes the temporary
 * clone of a timed-out fetch. All optional clones share one deadline so they
 * never push the command past OPTIONAL_REPOSITORY_CLONE_BUDGET_SECONDS. Without
 * a usable `timeout` binary an optional clone runs unbounded, as before.
 */
function optionalRepositoryCloneRunnerLines(timeoutSeconds: number): string[] {
  const script = [
    "set -eu",
    ...GIT_GLOBAL_CONFIG_FUNCTION_LINES,
    ...cloneRepositoryFunctionLines,
    `trap 'rm -rf "\${tmp:-/nonexistent-opengeni-optional-clone}"; exit 143' TERM INT`,
    'clone_repository "$@"',
  ].join("\n");
  return [
    `optional_clone_script=${shellQuote(script)}`,
    `optional_clone_deadline=$(( $(date +%s) + ${Math.max(OPTIONAL_REPOSITORY_CLONE_BUDGET_SECONDS, timeoutSeconds)} ))`,
    "optional_clone_timeout=''",
    "if command -v timeout >/dev/null 2>&1 && timeout -k 1 5 true >/dev/null 2>&1; then",
    "  optional_clone_timeout=timeout",
    "fi",
    "run_optional_repository_clone() {",
    `  limit=${timeoutSeconds}`,
    "  remaining=$(( optional_clone_deadline - $(date +%s) ))",
    '  if [ "$remaining" -lt "$limit" ]; then limit=$remaining; fi',
    '  if [ "$limit" -le 0 ]; then',
    "    return 124",
    "  fi",
    '  if [ -n "$optional_clone_timeout" ]; then',
    '    "$optional_clone_timeout" -k 5 "$limit" sh -c "$optional_clone_script" optional-repository-clone "$@"',
    "  else",
    '    ( set -e; clone_repository "$@" )',
    "  fi",
    "}",
  ];
}

export function repositoryCloneCommand(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[] = [],
  stagedSeeds: StagedGitCredentialBindingSeed[] = [],
  options: {
    optionalCloneTimeoutSeconds?: number;
    /** Staged private file holding GH_GATEWAY_KIT_SCRIPT, if any, or the variable naming it. */
    ghGatewayKitSeed?: string | { env: string } | null;
  } = {},
): string {
  // Shallow clones are network- and filesystem-bound, not CPU-bound: nine
  // repositories in one sandbox finished in ~11 s all at once versus ~28 s in
  // batches of four (each batch waits for its slowest clone). Keep a bound for
  // unusually large resource lists.
  const cloneConcurrency = 16;
  assertUniqueResourceMountPaths(resources);
  const optionalCloneTimeoutSeconds = Math.max(
    1,
    Math.floor(options.optionalCloneTimeoutSeconds ?? OPTIONAL_REPOSITORY_CLONE_TIMEOUT_SECONDS),
  );
  const commands = [
    "set +x",
    "set -eu",
    ...sandboxGitProvisioningGuardLines(),
    'export HOME="${HOME:-/workspace}"',
    // Credential files go to the private directory outside the workspace, and
    // the ones an earlier release left in the workspace go.
    ...platformGitCredentialSetupLines(),
    'export GIT_TERMINAL_PROMPT="${GIT_TERMINAL_PROMPT:-0}"',
    "ensure_git() {",
    // The per-turn `git` wrapper lives on PATH too; only a real git counts.
    '  ensure_git_wrapper_dir="${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}"',
    '  ensure_git_ifs="$IFS"',
    "  IFS=:",
    "  for ensure_git_dir in $PATH; do",
    '    if [ -n "$ensure_git_dir" ] && [ -f "$ensure_git_dir/git" ] && [ -x "$ensure_git_dir/git" ] && ! [ "$ensure_git_dir/git" -ef "$ensure_git_wrapper_dir/git" ]; then',
    '      IFS="$ensure_git_ifs"',
    "      return 0",
    "    fi",
    "  done",
    '  IFS="$ensure_git_ifs"',
    "  if command -v apt-get >/dev/null 2>&1; then",
    "    export DEBIAN_FRONTEND=noninteractive",
    "    apt-get update >/dev/null",
    "    apt-get install -y --no-install-recommends ca-certificates git >/dev/null",
    "    rm -rf /var/lib/apt/lists/*",
    "    command -v git >/dev/null 2>&1 && return 0",
    "  fi",
    '  echo "git is not installed in the sandbox and could not be bootstrapped" >&2',
    "  exit 127",
    "}",
    "ensure_git",
    ...GIT_GLOBAL_CONFIG_FUNCTION_LINES,
    ...gitCredentialHelperCommandLines(
      resources,
      bindings,
      stagedSeeds,
      options.ghGatewayKitSeed ?? null,
    ),
    ...cloneRepositoryFunctionLines,
    ...(resources.some((resource) => resource.optional === true)
      ? optionalRepositoryCloneRunnerLines(optionalCloneTimeoutSeconds)
      : []),
    "clone_pids=''",
    "clone_failed=0",
    "start_repository_clone() {",
    '  clone_repository "$@" &',
    '  clone_pids="$clone_pids $!"',
    "}",
    // A repository Opengeni attached on the person's behalf is best effort: its
    // clone runs in its own errexit subshell exactly like a required one, and a
    // failure is reported as a warning while the job itself succeeds, so one
    // empty, deleted or unreachable repository never fails the whole setup.
    // The sixth argument is the workspace-relative mount path, for the report.
    // A clone that does not finish within its bound (timeout's 124, or 137
    // after the follow-up KILL) is skipped the same way.
    "start_optional_repository_clone() {",
    "  (",
    "    set +e",
    '    run_optional_repository_clone "$1" "$2" "$3" "$4" "$5" "$7"',
    "    clone_status=$?",
    '    if [ "$clone_status" -eq 124 ] || [ "$clone_status" -eq 137 ]; then',
    `      echo "${SKIPPED_OPTIONAL_REPOSITORY_PREFIX}$6 (clone did not finish in time); the session continues without it" >&2`,
    '    elif [ "$clone_status" -ne 0 ]; then',
    `      echo "${SKIPPED_OPTIONAL_REPOSITORY_PREFIX}$6 (clone exited with status $clone_status); the session continues without it" >&2`,
    "    fi",
    "    exit 0",
    "  ) &",
    '  clone_pids="$clone_pids $!"',
    "}",
    "wait_repository_clone_batch() {",
    "  for clone_pid in $clone_pids; do",
    '    if ! wait "$clone_pid"; then',
    "      clone_failed=1",
    "    fi",
    "  done",
    "  clone_pids=''",
    '  if [ "$clone_failed" -ne 0 ]; then',
    "    return 1",
    "  fi",
    "}",
  ];
  const unavailable = unavailableRepositories(resources, bindings);
  for (const [index, resource] of resources.entries()) {
    // Without access there is nothing to clone or update; a folder an earlier
    // turn cloned stays as it is.
    if (!unavailable.has(resource)) {
      const mountPath = resourceMountPath(resource);
      const optional = resource.optional === true;
      commands.push(
        [
          optional ? "start_optional_repository_clone" : "start_repository_clone",
          shellQuote(posixPath.join("/workspace", mountPath)),
          shellQuote(resource.uri),
          shellQuote(resource.ref),
          shellQuote(resource.subpath ? normalizeRepositorySubpath(resource.subpath) : ""),
          shellQuote(resource.expectedCommitSha ?? ""),
          ...(optional ? [shellQuote(mountPath)] : []),
          shellQuote(repositoryHasExplicitGitConnection(resource) ? "connection" : "provider"),
        ].join(" "),
      );
    }
    if ((index + 1) % cloneConcurrency === 0 || index === resources.length - 1) {
      commands.push("wait_repository_clone_batch");
    }
  }
  // Present repositories are skipped above, so this runs every turn and also
  // converges repositories cloned before per-repository identity existed.
  commands.push(...repositoryIdentityCommandLines(resources, bindings));
  return commands.join("\n");
}
