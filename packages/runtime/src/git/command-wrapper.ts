import { platformCredentialSelectionLine } from "../sandbox/platform-credentials";
import { GIT_SESSION_DIR_OR_LATEST } from "./token-writer";

/**
 * Per-turn `git` wrapper in the provider-CLI wrapper dir (which precedes the
 * real git on the manifest PATH of provisioned boxes).
 *
 * Boxes created before per-repository identity carry a box-wide
 * GIT_AUTHOR_* / GIT_COMMITTER_* identity in their manifest env, and a live box
 * keeps that env for its whole life. Git lets the environment override a
 * repository's `user.name`/`user.email`, so the wrapper runs the real git with
 * those variables unset when (1) they still hold exactly the values the box
 * was created with, recorded by the clone hook in `baked-git-identity`, and
 * (2) the repository the command targets has an Opengeni-managed local
 * identity. Anything else - no env identity, a value the command set itself,
 * an unmanaged repository - passes straight through.
 *
 * The wrapper resolves the real git by walking PATH with shell builtins only
 * (a stripped PATH may lack readlink or cat). It skips itself and every git it
 * already chose on this exec chain (`test -ef`, so symlinks count): before
 * exec it records itself and its choice in OPENGENI_GIT_WRAPPERS_SEEN, keyed
 * to its process id. Another git shim on PATH that execs back into the
 * wrapper (same process) therefore moves on to the next git on PATH. A new
 * process - a hook or alias that runs git - starts a fresh chain, so it still
 * finds the real git. A shim that forks back into the wrapper instead of
 * exec'ing stops after OPENGENI_GIT_WRAPPER_HOPS hops with an error, rather
 * than spinning. Only repository selecting global options (`-C`,
 * `--git-dir`, `--work-tree`) are replayed for the identity lookup.
 */
const GIT_COMMAND_WRAPPER_HEAD_LINES = [
  "#!/bin/sh",
  "# Opengeni git wrapper: per-repository commit identity.",
  platformCredentialSelectionLine(),
  '[ "${OPENGENI_GIT_WRAPPER_PID:-}" = "$$" ] || OPENGENI_GIT_WRAPPERS_SEEN=',
  "OPENGENI_GIT_WRAPPER_HOPS=$((${OPENGENI_GIT_WRAPPER_HOPS:-0} + 1))",
  'if [ "$OPENGENI_GIT_WRAPPER_HOPS" -gt 32 ]; then',
  "  printf '%s\\n' 'git: Opengeni git wrapper loop on PATH' >&2",
  "  exit 125",
  "fi",
  'OPENGENI_GIT_WRAPPERS_SEEN="${OPENGENI_GIT_WRAPPERS_SEEN:+$OPENGENI_GIT_WRAPPERS_SEEN:}$0"',
  "export OPENGENI_GIT_WRAPPER_HOPS",
  "is_seen_git_wrapper() {",
  "  for seen_wrapper in $OPENGENI_GIT_WRAPPERS_SEEN; do",
  '    [ -n "$seen_wrapper" ] && [ "$1" -ef "$seen_wrapper" ] && return 0',
  "  done",
  "  return 1",
  "}",
  "real_git=",
  'old_ifs="$IFS"',
  "IFS=:",
  "for dir in $PATH; do",
  '  [ -n "$dir" ] || dir=.',
  '  candidate="$dir/git"',
  '  [ -f "$candidate" ] && [ -x "$candidate" ] || continue',
  '  is_seen_git_wrapper "$candidate" && continue',
  '  real_git="$candidate"',
  "  break",
  "done",
  'IFS="$old_ifs"',
  'if [ -z "$real_git" ]; then',
  "  printf '%s\\n' 'git: real command not found on PATH' >&2",
  "  exit 127",
  "fi",
  'if [ -n "${GIT_AUTHOR_NAME:-}${GIT_AUTHOR_EMAIL:-}${GIT_COMMITTER_NAME:-}${GIT_COMMITTER_EMAIL:-}" ]; then',
  '  baked_identity_file="${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/baked-git-identity"',
  '  current_identity="$(printf \'%s\\n%s\\n%s\\n%s\' "${GIT_AUTHOR_NAME:-}" "${GIT_AUTHOR_EMAIL:-}" "${GIT_COMMITTER_NAME:-}" "${GIT_COMMITTER_EMAIL:-}")"',
  '  if [ -r "$baked_identity_file" ] && [ "$current_identity" = "$(cat "$baked_identity_file" 2>/dev/null)" ]; then',
  "    shell_word() { printf \"'%s'\" \"$(printf '%s' \"$1\" | sed \"s/'/'\\\\\\\\''/g\")\"; }",
  "    git_context=",
  "    expect=",
  '    for arg in "$@"; do',
  '      if [ -n "$expect" ]; then',
  '        [ "$expect" = keep ] && git_context="$git_context $(shell_word "$arg")"',
  "        expect=",
  "        continue",
  "      fi",
  '      case "$arg" in',
  '        -C|--git-dir|--work-tree) git_context="$git_context $arg"; expect=keep ;;',
  '        --git-dir=*|--work-tree=*) git_context="$git_context $(shell_word "$arg")" ;;',
  "        -c|--namespace|--config-env) expect=skip ;;",
  "        -*) ;;",
  "        *) break ;;",
  "      esac",
  "    done",
  '    managed_identity="$(eval "\\"\\$real_git\\" $git_context config --local --get opengeni.managedidentity" 2>/dev/null || true)"',
  '    if [ "$managed_identity" = true ]; then',
  "      unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL",
  "    fi",
  "  fi",
  "fi",
];

// Part of the gh gateway kit (GH_GATEWAY_KIT_SCRIPT), which the git wrapper
// sources only while it runs under `gh` as the person.
export const GIT_COMMAND_WRAPPER_GATEWAY_LINES = [
  // Under `gh` as the person: gh reads `git remote -v` to find the GitHub
  // repository, so it sees the configured github.com URLs rather than the
  // Opengeni Git routes they are rewritten to; a clone keeps the rewrite.
  'if [ -n "${OPENGENI_GH_GATEWAY_GIT:-}" ]; then',
  '  if [ "$#" -eq 2 ] && [ "$1" = remote ] && [ "$2" = -v ]; then',
  "    \"$real_git\" config --get-regexp '^remote\\..*\\.url$' 2>/dev/null | while read -r remote_key remote_url; do",
  '      remote_name="${remote_key#remote.}"',
  '      remote_name="${remote_name%.url}"',
  '      remote_push="$("$real_git" config --get "remote.$remote_name.pushurl" 2>/dev/null || printf \'%s\' "$remote_url")"',
  '      printf \'%s\\t%s (fetch)\\n%s\\t%s (push)\\n\' "$remote_name" "$remote_url" "$remote_name" "$remote_push"',
  "    done",
  "    exit 0",
  "  fi",
  "  gateway_expect=",
  "  gateway_clone=",
  '  for arg in "$@"; do',
  '    if [ -n "$gateway_expect" ]; then gateway_expect=; continue; fi',
  '    case "$arg" in',
  "      -c|-C|--git-dir|--work-tree|--namespace|--config-env) gateway_expect=1 ;;",
  "      -*) ;;",
  "      clone) gateway_clone=1; break ;;",
  "      *) break ;;",
  "    esac",
  "  done",
  '  if [ -n "$gateway_clone" ]; then',
  "    gateway_expect=",
  "    gateway_done=",
  '    for arg in "$@"; do',
  "      shift",
  '      set -- "$@" "$arg"',
  '      if [ -n "$gateway_done" ]; then continue; fi',
  '      if [ -n "$gateway_expect" ]; then gateway_expect=; continue; fi',
  '      case "$arg" in',
  "        -c|-C|--git-dir|--work-tree|--namespace|--config-env) gateway_expect=1 ;;",
  '        clone) set -- "$@" -c "url.$OPENGENI_GH_GATEWAY_GIT/.insteadOf=https://github.com/"; gateway_done=1 ;;',
  "      esac",
  "    done",
  "  fi",
  "fi",
];

const GIT_COMMAND_WRAPPER_TAIL_LINES = [
  'OPENGENI_GIT_WRAPPERS_SEEN="$OPENGENI_GIT_WRAPPERS_SEEN:$real_git"',
  "OPENGENI_GIT_WRAPPER_PID=$$",
  "export OPENGENI_GIT_WRAPPERS_SEEN OPENGENI_GIT_WRAPPER_PID",
  // The broker routes of the chat this command runs for (see git-session.ts);
  // Opengeni's own commands also carry them in GIT_CONFIG_PARAMETERS.
  `opengeni_git_routes="${GIT_SESSION_DIR_OR_LATEST}/http-broker.gitconfig"`,
  '[ ! -r "$opengeni_git_routes" ] || exec "$real_git" -c "include.path=$opengeni_git_routes" "$@"',
  'exec "$real_git" "$@"',
];

function gitCommandWrapperScript(ghGateway: boolean): string {
  return [
    ...GIT_COMMAND_WRAPPER_HEAD_LINES,
    ...(ghGateway
      ? [
          'if [ -n "${OPENGENI_GH_GATEWAY_GIT:-}" ] && [ -r "${OPENGENI_GH_GATEWAY_KIT:-}" ]; then',
          "  opengeni_gh_gateway_role=git",
          '  . "$OPENGENI_GH_GATEWAY_KIT"',
          "fi",
        ]
      : []),
    ...GIT_COMMAND_WRAPPER_TAIL_LINES,
  ].join("\n");
}

export const GIT_COMMAND_WRAPPER_SCRIPT = gitCommandWrapperScript(false);

export function gitCommandWrapperCommandLines(ghGateway = false): string[] {
  return [
    // Record the box's creation-time env identity (if any) so the wrapper can
    // tell it apart from an identity a command sets on purpose.
    'baked_git_identity_file="${OPENGENI_GIT_CREDENTIALS_DIR:-$HOME/.opengeni/git-credentials}/baked-git-identity"',
    'mkdir -p "$(dirname "$baked_git_identity_file")"',
    'if [ -n "${GIT_AUTHOR_NAME:-}${GIT_AUTHOR_EMAIL:-}${GIT_COMMITTER_NAME:-}${GIT_COMMITTER_EMAIL:-}" ]; then',
    '  printf \'%s\\n%s\\n%s\\n%s\\n\' "${GIT_AUTHOR_NAME:-}" "${GIT_AUTHOR_EMAIL:-}" "${GIT_COMMITTER_NAME:-}" "${GIT_COMMITTER_EMAIL:-}" > "$baked_git_identity_file.tmp.$$"',
    '  mv -f "$baked_git_identity_file.tmp.$$" "$baked_git_identity_file"',
    "else",
    '  rm -f "$baked_git_identity_file"',
    "fi",
    'git_wrapper="${OPENGENI_GIT_CLI_WRAPPER_DIR:-$HOME/.opengeni/bin}/git"',
    'mkdir -p "$(dirname "$git_wrapper")"',
    "cat > \"$git_wrapper.tmp.$$\" <<'GIT_WRAPPER_EOF'",
    gitCommandWrapperScript(ghGateway),
    "GIT_WRAPPER_EOF",
    'chmod 0755 "$git_wrapper.tmp.$$"',
    'mv -f "$git_wrapper.tmp.$$" "$git_wrapper"',
  ];
}
