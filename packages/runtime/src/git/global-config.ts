import { gitRemoteUriAliases } from "@opengeni/contracts";
import { GIT_SESSION_CONFIG_LINES } from "../sandbox";
import { shellQuote } from "../sandbox-setup/shell-quote";
import type { RuntimeGitHttpBrokerRouteDescriptor } from "./credential-bindings";

/**
 * Git matches `url.<base>.insteadOf` by plain string prefix, so a rule for
 * `https://github.com/acme/app` alone would also capture
 * `https://github.com/acme/app-demos.git`, `.../app.github.io` and every other
 * repository whose URL merely starts with the brokered one, and send it to a
 * broker route that cannot serve it ("Git repository route not found").
 *
 * Git applies the longest matching rule, so each brokered repository also gets
 * an identity rule for every printable ASCII character that can continue its
 * URL other than `/`. Those longer rules leave sibling URLs untouched, while the
 * exact repository URL and paths below it (`<repository>/...`) still reach the
 * broker. A continuation that is itself another brokered URL keeps that URL's
 * own broker rule. The identity rules are expanded by a shell loop so each URL
 * adds a few hundred bytes to the setup command, not ~10 KB.
 *
 * Every spelling the provider declares equivalent (`<repo>` and `<repo>.git`
 * for GitHub and GitLab) is routed to the same broker URI, each with its own
 * identity rules, so the clone URL a provider shows also uses the broker.
 */
function gitHttpBrokerRewrites(
  routes: RuntimeGitHttpBrokerRouteDescriptor[],
): Array<{ repositoryUri: string; brokerUri: string }> {
  const rewrites = new Map<string, string>();
  for (const route of routes) rewrites.set(route.repositoryUri, route.brokerUri);
  for (const route of routes) {
    for (const alias of gitRemoteUriAliases(route.repositoryUri, route.provider)) {
      if (!rewrites.has(alias)) rewrites.set(alias, route.brokerUri);
    }
  }
  return [...rewrites].map(([repositoryUri, brokerUri]) => ({ repositoryUri, brokerUri }));
}

function gitHttpBrokerSiblingContinuations(
  repositoryUri: string,
  brokeredRepositoryUris: ReadonlySet<string>,
): string[] {
  const continuations: string[] = [];
  for (let code = 0x21; code <= 0x7e; code += 1) {
    const next = String.fromCharCode(code);
    if (next === "/" || brokeredRepositoryUris.has(`${repositoryUri}${next}`)) continue;
    continuations.push(next);
  }
  return continuations;
}

/** Escape a value for a double-quoted Git config subsection name or value. */
function gitConfigQuotedContent(value: string): string {
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("Git HTTP broker route contains a control character");
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Shell helpers for every write to the global Git config during repository
 * preparation. Several preparations can run on one box at once (chats created
 * together share their sandbox, and each clones its repositories in
 * parallel), and they all write the same `$HOME/.gitconfig`. Git takes a
 * `.gitconfig.lock` for each write and fails at once when another writer holds
 * it, so:
 *
 * - `with_git_global_config_lock <command...>` runs a whole group of global
 *   config reads and writes under one per-box mutex (flock on a file beside
 *   the other Opengeni state), so concurrent preparations take turns and a
 *   check-then-add never duplicates an entry. It is re-entrant, and it waits
 *   at most GIT_GLOBAL_CONFIG_LOCK_WAIT_SECONDS before running the group
 *   anyway. Without flock (macOS) the group runs unserialised.
 * - `git_global_config <git config args...>` is `git config --global` that
 *   retries, within a bound, while the lock is held - by a writer outside the
 *   mutex, such as the agent's own `git config --global`, or when the mutex is
 *   unavailable. Any other failure returns at once with git's status.
 */
const GIT_GLOBAL_CONFIG_LOCK_WAIT_SECONDS = 60;

const GIT_GLOBAL_CONFIG_WRITE_ATTEMPTS = 100;

export const GIT_GLOBAL_CONFIG_FUNCTION_LINES: readonly string[] = [
  "git_global_config() {",
  "  git_global_config_attempt=0",
  "  while :; do",
  '    if git_global_config_output="$(LC_ALL=C command git config --global "$@" 2>&1)"; then',
  '      [ -z "$git_global_config_output" ] || printf \'%s\\n\' "$git_global_config_output"',
  "      return 0",
  "    else",
  "      git_global_config_status=$?",
  "    fi",
  '    case "$git_global_config_output" in',
  '      *"could not lock config file"*) ;;',
  "      *)",
  '        [ -z "$git_global_config_output" ] || printf \'%s\\n\' "$git_global_config_output" >&2',
  '        return "$git_global_config_status"',
  "        ;;",
  "    esac",
  "    git_global_config_attempt=$((git_global_config_attempt + 1))",
  `    if [ "$git_global_config_attempt" -ge ${GIT_GLOBAL_CONFIG_WRITE_ATTEMPTS} ]; then`,
  "      printf '%s\\n' \"$git_global_config_output\" >&2",
  '      return "$git_global_config_status"',
  "    fi",
  "    sleep 0.1 2>/dev/null || sleep 1",
  "  done",
  "}",
  "with_git_global_config_lock() {",
  '  if [ -n "${OPENGENI_GIT_GLOBAL_CONFIG_LOCKED:-}" ] || ! command -v flock >/dev/null 2>&1; then',
  '    "$@"',
  "    return $?",
  "  fi",
  '  git_global_config_lock_file="$HOME/.opengeni/git-global-config.lock"',
  '  if ! { mkdir -p "$HOME/.opengeni" && : >>"$git_global_config_lock_file"; } 2>/dev/null; then',
  '    "$@"',
  "    return $?",
  "  fi",
  "  (",
  `    flock -w ${GIT_GLOBAL_CONFIG_LOCK_WAIT_SECONDS} 9 2>/dev/null || true`,
  "    OPENGENI_GIT_GLOBAL_CONFIG_LOCKED=1",
  '    "$@"',
  '  ) 9>>"$git_global_config_lock_file"',
  "}",
];

export function gitHttpBrokerConfigCommandLines(
  routes: RuntimeGitHttpBrokerRouteDescriptor[],
): string[] {
  const rewrites = gitHttpBrokerRewrites(routes);
  const brokeredRepositoryUris = new Set(rewrites.map((rewrite) => rewrite.repositoryUri));
  return [
    // The chat's own routes. Its commands include them through
    // GIT_CONFIG_PARAMETERS and the git wrapper, never the shared global
    // config: Git takes the first of two equally long insteadOf rules, so a
    // global rule would win over the chat's own.
    'git_http_broker_config="$git_session_dir/http-broker.gitconfig"',
    'broker_umask="$(umask)"',
    "umask 077",
    ': > "$git_http_broker_config.tmp.$$"',
    "opengeni_git_broker_sibling_rules() {",
    '  opengeni_git_broker_repository="$1"',
    "  shift",
    '  for opengeni_git_broker_next in "$@"; do',
    `    printf '[url "%s%s"]\\n\\tinsteadOf = "%s%s"\\n' "$opengeni_git_broker_repository" "$opengeni_git_broker_next" "$opengeni_git_broker_repository" "$opengeni_git_broker_next"`,
    "  done",
    "}",
    ...rewrites.map(
      (route) =>
        `printf '[url "%s"]\\n\\tinsteadOf = "%s"\\n' ${shellQuote(gitConfigQuotedContent(route.brokerUri))} ${shellQuote(gitConfigQuotedContent(route.repositoryUri))} >> "$git_http_broker_config.tmp.$$"`,
    ),
    ...rewrites.map(
      (route) =>
        `opengeni_git_broker_sibling_rules ${[
          route.repositoryUri,
          ...gitHttpBrokerSiblingContinuations(route.repositoryUri, brokeredRepositoryUris),
        ]
          .map((value) => shellQuote(gitConfigQuotedContent(value)))
          .join(" ")} >> "$git_http_broker_config.tmp.$$"`,
    ),
    'mv -f "$git_http_broker_config.tmp.$$" "$git_http_broker_config"',
    'umask "$broker_umask"',
    // The repository clones below use the chat's routes too.
    ...GIT_SESSION_CONFIG_LINES,
  ];
}
