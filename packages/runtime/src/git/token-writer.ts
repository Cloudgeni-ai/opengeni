import { shellQuote } from "../sandbox-setup/shell-quote";
import {
  closedGitCredentialBindingHash,
  gitBindingSeedEnv,
  gitCredentialBindingHash,
} from "./credential-bindings";
import type { GitCredentialBindingSeed, StagedGitCredentialBindingSeed } from "./credential-seeds";

/**
 * A shell word for Git's `credential.helper` value that runs the helper script
 * at `pathExpression` (a double-quoted shell expression) through /bin/sh. The
 * credential helpers live in the platform credential directory
 * (sandbox/platform-credentials.ts), under /tmp, which a box may mount noexec;
 * Git runs a `!` value through the shell, so the script needs no exec bit.
 */
export function gitShellHelperValue(pathExpression: string): string {
  return String.raw`"!/bin/sh '$(printf '%s' ${pathExpression} | sed "s/'/'\\\\''/g")'"`;
}

/**
 * In the box-wide dispatchers: the chat directory a command names, or for a
 * process outside any chat (a person's terminal) the chat set up last.
 */
export const GIT_SESSION_DIR_OR_LATEST =
  "${OPENGENI_GIT_SESSION_DIR:-${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/sessions/latest}";

/**
 * The directory of the chat a setup or renewal command runs for (see
 * sandbox/git-session.ts): named by OPENGENI_GIT_SESSION_DIR, which Opengeni
 * exports for each chat's commands. A command without it (a direct caller)
 * uses `sessions/default`.
 */
const GIT_SESSION_DIRECTORY_LINES: readonly string[] = [
  'git_credentials_root="${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}"',
  'git_session_dir="${OPENGENI_GIT_SESSION_DIR:-$git_credentials_root/sessions/default}"',
  'export OPENGENI_GIT_SESSION_DIR="$git_session_dir"',
  // Touched on every use, so another chat's stale-directory cleanup never
  // removes a directory this chat is writing again.
  '(umask 077 && mkdir -p "$git_session_dir" && touch "$git_session_dir")',
];

export function gitCredentialTokenWriterCommandLines(
  bindings: GitCredentialBindingSeed[] = [],
  stagedSeeds: StagedGitCredentialBindingSeed[] = [],
): string[] {
  const stagedByBindingHash = new Map(
    stagedSeeds.map((seed) => [seed.bindingHash, seed.path] as const),
  );
  const bindingWrites = bindings.flatMap((binding) => {
    const hash = gitCredentialBindingHash(binding.credentialBindingId);
    const seedEnv = gitBindingSeedEnv(binding);
    const count = Math.max(1, binding.providerBindingCount ?? 1);
    const provider = binding.provider;
    const stagedPath = stagedByBindingHash.get(hash);
    const lines = [
      binding.unavailable
        ? // No credential in this turn: leave the reason for the credential
          // helper and the CLI wrappers, after dropping an earlier turn's
          // pass: a reason that can't be written fails the step without one.
          // They read the reason only without a pass, so a later pass wins.
          `token_file="$git_session_dir/${hash}-token"; rm -f "$token_file"; printf '%s\\n' ${shellQuote(binding.unavailable)} > "$token_file.tmp.$$"; mv -f "$token_file.tmp.$$" "$token_file-missing"`
        : stagedPath
          ? `write_git_binding_token_file ${shellQuote(hash)} ${shellQuote(stagedPath)}`
          : `write_git_binding_token ${shellQuote(hash)} "\${${seedEnv}:-}"`,
    ];
    if (binding.closed) {
      const closedHash = closedGitCredentialBindingHash(binding.credentialBindingId);
      lines.push(
        `token_file="$git_session_dir/${closedHash}-token-missing"; printf '%s\\n' ${shellQuote(binding.closed.message)} > "$token_file.tmp.$$"; mv -f "$token_file.tmp.$$" "$token_file"`,
      );
    }
    if (count === 1 && binding.transport?.kind !== "http_broker") {
      lines.push(`write_git_provider_token ${shellQuote(provider)} "\${${seedEnv}:-}"`);
    } else {
      lines.push(`remove_git_provider_token ${shellQuote(provider)}`);
    }
    return lines;
  });
  return [
    // TOKEN-BROKER (B1/B2): seed run-scoped provider tokens into stable files and
    // atomically replace each provider file. Token VALUES are supplied only by
    // the per-exec command prefix
    // (OPENGENI_GIT_*_TOKEN_SEED), never by the box/agent manifest. Helper paths
    // are stable manifest values from @opengeni/config.
    "git_provider_token_file() {",
    '  provider="$1"',
    '  case "$provider" in',
    "    github) printf '%s\\n' \"${OPENGENI_GIT_TOKEN_FILE:-$HOME/.opengeni/git-token}\" ;;",
    "    *) printf '%s\\n' \"${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/$provider-token\" ;;",
    "  esac",
    "}",
    // Binding tokens (and broker passes) belong to one chat: they go to the
    // chat's own directory, so chats sharing the box never overwrite them.
    ...GIT_SESSION_DIRECTORY_LINES,
    // Only when a token comes by environment: the setup program has to stay
    // small enough for one command (REPOSITORY_SETUP_SELF_INSTALL_MAX_BYTES).
    ...(bindingWrites.some((line) => line.startsWith("write_git_binding_token "))
      ? [
          "write_git_binding_token() {",
          '  binding_hash="$1"',
          '  token="$2"',
          '  [ -n "$token" ] || return 0',
          '  credential_dir="$git_session_dir"',
          '  mkdir -p "$credential_dir"',
          '  token_file="$credential_dir/$binding_hash-token"',
          '  printf \'%s\' "$token" > "$token_file.tmp.$$"',
          '  mv -f "$token_file.tmp.$$" "$token_file"',
          "}",
        ]
      : []),
    "write_git_binding_token_file() {",
    '  binding_hash="$1"',
    '  seed_file="$2"',
    '  [ -f "$seed_file" ] && [ ! -L "$seed_file" ] || return 73',
    '  credential_dir="$git_session_dir"',
    '  mkdir -p "$credential_dir"',
    '  token_file="$credential_dir/$binding_hash-token"',
    '  command cat -- "$seed_file" > "$token_file.tmp.$$"',
    '  rm -f -- "$seed_file"',
    '  mv -f "$token_file.tmp.$$" "$token_file"',
    "}",
    "remove_git_provider_token() {",
    '  provider="$1"',
    '  rm -f "$(git_provider_token_file "$provider")"',
    '  if [ "$provider" = github ]; then',
    '    rm -f "${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/github-token"',
    "  fi",
    "}",
    "write_git_provider_token() {",
    '  provider="$1"',
    '  token="$2"',
    '  [ -n "$token" ] || return 0',
    '  token_file="$(git_provider_token_file "$provider")"',
    '  mkdir -p "$(dirname "$token_file")"',
    '  printf \'%s\' "$token" > "$token_file.tmp.$$"',
    '  mv -f "$token_file.tmp.$$" "$token_file"',
    '  if [ "$provider" = github ]; then',
    '    credential_dir="${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}"',
    '    mkdir -p "$credential_dir"',
    '    printf \'%s\' "$token" > "$credential_dir/github-token.tmp.$$"',
    '    mv -f "$credential_dir/github-token.tmp.$$" "$credential_dir/github-token"',
    "  fi",
    "}",
    'seed_umask="$(umask)"',
    "umask 077",
    'write_git_provider_token github "${OPENGENI_GIT_GITHUB_TOKEN_SEED:-${OPENGENI_GIT_TOKEN_SEED:-}}"',
    'write_git_provider_token gitlab "${OPENGENI_GIT_GITLAB_TOKEN_SEED:-}"',
    'write_git_provider_token azure_devops "${OPENGENI_GIT_AZURE_DEVOPS_TOKEN_SEED:-}"',
    ...bindingWrites,
    'umask "$seed_umask"',
  ];
}
