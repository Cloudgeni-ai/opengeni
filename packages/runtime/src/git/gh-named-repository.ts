import type { ResourceRef } from "@opengeni/contracts";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { gitCredentialBindingKey, runtimeGitBindingDescriptors } from "./credential-bindings";
import type { GitCredentialBindingSeed } from "./credential-seeds";

/** Long `gh` flags without a value: a repository may follow them directly. */
const GH_FLAGS_WITHOUT_VALUE = [
  "--admin",
  "--approve",
  "--auto",
  "--clone",
  "--comments",
  "--debug",
  "--delete-branch",
  "--detach",
  "--disable-auto",
  "--draft",
  "--edit-last",
  "--editor",
  "--exit-status",
  "--fail-fast",
  "--failed",
  "--force",
  "--include",
  "--log",
  "--log-failed",
  "--merge",
  "--name-only",
  "--no-browser",
  "--paginate",
  "--patch",
  "--rebase",
  "--recurse-submodules",
  "--request-changes",
  "--required",
  "--silent",
  "--slurp",
  "--squash",
  "--undo",
  "--verbose",
  "--watch",
  "--web",
  "--yes",
].join("|");

/**
 * Shell lines of the chat's CLI wrapper that set `named_origin` to the
 * attached repository a `gh` command names (`-R`, `--repo`, a URL, `gh repo
 * view OWNER/REPO`, `gh api repos/OWNER/REPO`, or GH_REPO). The wrapper then
 * picks the credential of that repository instead of the current folder's.
 *
 * A name that isn't attached to the chat, or has no credential of its own,
 * leaves `named_origin` empty, so the folder decides. So does a word that may
 * be the value of a flag, such as `--body https://github.com/...`.
 */
export function ghNamedRepositoryCommandLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): string[] {
  const delivered = new Set(
    bindings.map((binding) =>
      gitCredentialBindingKey(binding.provider, binding.credentialBindingId),
    ),
  );
  const cases = new Map<string, { credential: string; line: string }>();
  const ambiguous = new Set<string>();
  const credentials = new Set<string>();
  for (const descriptor of runtimeGitBindingDescriptors(resources)) {
    const { provider, credentialBindingId, host, path, uri } = descriptor;
    const credential = gitCredentialBindingKey(provider, credentialBindingId);
    if (provider !== "github" || !delivered.has(credential)) continue;
    credentials.add(credential);
    const name = `${host}/${path}`.toLowerCase().replace(/\.git$/u, "");
    // Attached with two credentials: the name can't tell which one is meant.
    if ((cases.get(name)?.credential ?? credential) !== credential) ambiguous.add(name);
    const line = `    ${shellQuote(name)}) printf '%s\\n' ${shellQuote(uri)} ;;`;
    cases.set(name, { credential, line });
  }
  // With one credential that covers every repository the name changes nothing,
  // so setup stays as small.
  if (credentials.size < 2 && !bindings.some((binding) => binding.closed)) return [];
  return [
    // Runs in a command substitution, so its variables stay there.
    "named_repository_origin() {",
    "  flag_name= word_name= command= after_flag=",
    '  while [ "$#" -gt 0 ]; do',
    '    case "$1" in',
    "      --) break ;;",
    '      -R|--repo) [ "$#" -gt 1 ] || break; shift; flag_name="$1"; after_flag= ;;',
    '      --repo=*) flag_name="${1#--repo=}"; after_flag= ;;',
    // With a slash, so a value such as `--title -Remove` isn't a repository.
    '      -R*/*) flag_name="${1#-R}"; flag_name="${flag_name#=}"; after_flag= ;;',
    // `gh api` on another host: the folder decides.
    '      --hostname) [ "${2:-}" = github.com ] || return 0; shift; after_flag= ;;',
    "      --hostname=github.com) after_flag= ;;",
    "      --hostname=*) return 0 ;;",
    `      --*=*|-X?*|${GH_FLAGS_WITHOUT_VALUE}) after_flag= ;;`,
    // Takes a value elsewhere, such as `gh pr checks -i 10`.
    '      -i) after_flag=1; [ "$command" != api ] || after_flag= ;;',
    '      -[acdmrs]) after_flag=1; case "$command" in "pr merge"|"pr review") after_flag= ;; esac ;;',
    "      -*) after_flag=1 ;;",
    "      *)",
    '        if [ -n "$after_flag" ]; then after_flag=',
    '        elif [ -z "$command" ]; then command="$1"',
    '        elif [ -z "$word_name" ]; then',
    '          case "$command $1" in',
    // Their argument is another repository than the one they act on.
    '            "issue transfer"|"label clone") command=- ;;',
    '            "- "*) ;;',
    '            "pr merge"|"pr review") command="pr $1" ;;',
    // gh fills {owner}/{repo} from GH_REPO or the folder.
    '            "api "*"{"*) ;;',
    '            *" http://"*|*" https://"*|"repo "*/*) word_name="$1" ;;',
    '            "api repos/"*|"api /repos/"*) word_name="${GH_HOST:-github.com}/${1#*repos/}" ;;',
    "          esac",
    "        fi ;;",
    "    esac",
    "    shift",
    "  done",
    '  name="${flag_name:-${word_name:-${GH_REPO:-}}}"',
    '  [ -n "$name" ] || return 0',
    // To host/owner/repo in lowercase; GitHub ignores letter case.
    `  name="$(printf '%s\\n' "$name" | tr '[:upper:]' '[:lower:]' | sed -E -e 's#^([^/:]+):([^/])#\\1/\\2#' -e 's#^[a-z+]+://##' -e 's#^[^/@]*@##' -e 's#^([^/]+):443/#\\1/#' -e 's#^www\\.##' -e 's#^api\\.github\\.com/repos/#github.com/#' -e 's#[?\\#].*$##' -e 's#/+$##' -e 's#^([^/]+/[^/]+/[^/]+)/.*$#\\1#' -e 's#\\.git$##' 2>/dev/null || true)"`,
    '  case "$name" in',
    "    */*/*) ;;",
    `    *) name="$(printf '%s\\n' "\${GH_HOST:-github.com}/$name" | tr '[:upper:]' '[:lower:]')" ;;`,
    "  esac",
    '  case "$name" in',
    ...[...cases].flatMap(([name, { line }]) => (ambiguous.has(name) ? [] : [line])),
    "  esac",
    "}",
    "named_origin=",
    'if [ "$provider" = github ] && [ -z "${OPENGENI_GIT_BINDING:-}" ]; then',
    '  named_origin="$(named_repository_origin "$@")"',
    "fi",
  ];
}
