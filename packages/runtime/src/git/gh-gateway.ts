import { createHash } from "node:crypto";
import { GIT_COMMAND_WRAPPER_GATEWAY_LINES } from "./command-wrapper";

/**
 * Local proxy `gh` talks to over a Unix socket (`http_unix_socket`). GitHub
 * API and upload requests go to the Opengeni gateway with the session's pass
 * instead of a GitHub token; any other host (a log or archive download that
 * GitHub redirected to) is fetched directly without credentials.
 */
export const GH_GATEWAY_PROXY_SCRIPT = String.raw`"use strict";
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const [socketPath, gatewayBase, passFile] = process.argv.slice(2);
const base = new URL(gatewayBase);
const basePath = base.pathname.replace(/\/+$/, "");
const routes = {
  "api.github.com": "/v1/github/personal/gateway/api",
  "uploads.github.com": "/v1/github/personal/gateway/uploads",
};
const dropped = new Set([
  "authorization", "connection", "host", "keep-alive", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);
function forwardHeaders(source) {
  const headers = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !dropped.has(name.toLowerCase())) headers[name] = value;
  }
  return headers;
}
function fail(res, status, message) {
  if (!res.headersSent) res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ message }));
}
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent) process.exit(0);
}, 1000).unref();
try { fs.unlinkSync(socketPath); } catch {}
http.createServer((req, res) => {
  const hostHeader = String(req.headers.host || "");
  const host = hostHeader.toLowerCase().replace(/:\d+$/, "");
  const route = routes[host];
  let target;
  const headers = forwardHeaders(req.headers);
  if (route) {
    let pass = "";
    try { pass = fs.readFileSync(passFile, "utf8").trim(); } catch {}
    if (!pass) {
      fail(res, 401, "GitHub access is unavailable for this session. Run the command again in a new message.");
      req.resume();
      return;
    }
    target = new URL(base.origin + basePath + route + req.url);
    headers.authorization = "Bearer " + pass;
    headers["accept-encoding"] = "identity";
  } else {
    target = new URL("https://" + hostHeader + req.url);
    delete headers.cookie;
  }
  const upstream = (target.protocol === "http:" ? http : https).request(
    target,
    { method: req.method, headers },
    (upstreamRes) => {
      const responseHeaders = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (value !== undefined && !dropped.has(name.toLowerCase())) responseHeaders[name] = value;
      }
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.statusMessage, responseHeaders);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => fail(res, 502, "The GitHub gateway is unreachable. Try again."));
  req.pipe(upstream);
}).listen(socketPath);
`;

/** Ends a provider CLI wrapper: run the next real tool of the same name on PATH. */
export const CLI_WRAPPER_EXEC_REAL_TOOL_LINES: readonly string[] = [
  'self_real="$(readlink -f "$0" 2>/dev/null || printf \'%s\\n\' "$0")"',
  'old_ifs="$IFS"',
  "IFS=:",
  "for dir in $PATH; do",
  '  [ -n "$dir" ] || dir=.',
  '  candidate="$dir/$tool"',
  '  [ -x "$candidate" ] || continue',
  '  candidate_real="$(readlink -f "$candidate" 2>/dev/null || printf \'%s\\n\' "$candidate")"',
  '  [ "$candidate_real" = "$self_real" ] && continue',
  '  IFS="$old_ifs"',
  '  exec "$candidate" "$@"',
  "done",
  'IFS="$old_ifs"',
  "printf '%s\\n' \"$tool: real command not found on PATH\" >&2",
  "exit 127",
];

/**
 * `gh` as the person: when the session has a personal GitHub connection and
 * no attached App credential is selected (by OPENGENI_GIT_BINDING, the
 * attached repository the command names, or the folder's origin), run the real
 * `gh` against a per-command local proxy to the Opengeni gateway. Its Git
 * operations use the gateway's Git routes.
 */
const GH_GATEWAY_WRAPPER_LINES = [
  "real_tool_path() {",
  '  gw_self_real="$(readlink -f "$0" 2>/dev/null || printf \'%s\\n\' "$0")"',
  '  gw_old_ifs="$IFS"',
  "  IFS=:",
  "  for gw_path_dir in $PATH; do",
  '    [ -n "$gw_path_dir" ] || gw_path_dir=.',
  '    gw_candidate="$gw_path_dir/$tool"',
  '    [ -x "$gw_candidate" ] || continue',
  '    gw_candidate_real="$(readlink -f "$gw_candidate" 2>/dev/null || printf \'%s\\n\' "$gw_candidate")"',
  '    [ "$gw_candidate_real" = "$gw_self_real" ] && continue',
  '    IFS="$gw_old_ifs"',
  "    printf '%s\\n' \"$gw_candidate\"",
  "    return 0",
  "  done",
  '  IFS="$gw_old_ifs"',
  "  return 1",
  "}",
  "run_gh_gateway() {",
  // The pass of the chat this command runs for (set by the wrapper on PATH).
  '  gw_pass="$opengeni_git_session_dir/$gh_gateway_binding-token"',
  // No access: the reason is in the pass's place, and comes before anything
  // the box may lack.
  '  [ -s "$gw_pass" ] || ! cat "$gw_pass-missing" >&2 2>/dev/null || return 2',
  '  gw_gh="$(real_tool_path)" || { printf \'%s\\n\' "gh: real command not found on PATH" >&2; return 127; }',
  "  if command -v node >/dev/null 2>&1; then gw_js=node",
  "  elif command -v bun >/dev/null 2>&1; then gw_js=bun",
  "  else printf '%s\\n' 'gh: Node.js or Bun is needed to use gh as you' >&2; return 127",
  "  fi",
  '  gw_dir="$(mktemp -d "${TMPDIR:-/tmp}/opengeni-gh.XXXXXX")"',
  '  gw_sock="$gw_dir/gateway.sock"',
  "  cat > \"$gw_dir/proxy.cjs\" <<'GH_GATEWAY_PROXY_EOF'",
  GH_GATEWAY_PROXY_SCRIPT,
  "GH_GATEWAY_PROXY_EOF",
  '  printf \'git_protocol: https\\nprompt: disabled\\nhttp_unix_socket: %s\\n\' "$gw_sock" > "$gw_dir/config.yml"',
  '  "$gw_js" "$gw_dir/proxy.cjs" "$gw_sock" "$gh_gateway_base" "$gw_pass" </dev/null >/dev/null 2>"$gw_dir/proxy.log" &',
  "  gw_pid=$!",
  '  trap \'kill "$gw_pid" 2>/dev/null || true; rm -rf "$gw_dir"\' EXIT',
  "  trap 'exit 130' INT",
  "  trap 'exit 143' TERM",
  "  gw_wait=0",
  '  while [ ! -S "$gw_sock" ]; do',
  '    if ! kill -0 "$gw_pid" 2>/dev/null || [ "$gw_wait" -ge 200 ]; then',
  '      cat "$gw_dir/proxy.log" >&2 2>/dev/null || true',
  "      printf '%s\\n' \"gh: the GitHub gateway proxy did not start\" >&2",
  "      return 1",
  "    fi",
  "    gw_wait=$((gw_wait + 1))",
  "    sleep 0.05",
  "  done",
  '  gw_git="$gh_gateway_base/v1/github/personal/gateway/git"',
  '  gw_count="${GIT_CONFIG_COUNT:-0}"',
  '  case "$gw_count" in ""|*[!0-9]*) gw_count=0 ;; esac',
  '  eval "GIT_CONFIG_KEY_$gw_count=\\"url.\\$gw_git/.insteadOf\\"; GIT_CONFIG_VALUE_$gw_count=https://github.com/; export GIT_CONFIG_KEY_$gw_count GIT_CONFIG_VALUE_$gw_count"',
  "  GIT_CONFIG_COUNT=$((gw_count + 1))",
  "  unset GH_HOST GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GITHUB_TOKEN",
  '  GH_CONFIG_DIR="$gw_dir"',
  "  GH_TOKEN=opengeni-gateway",
  "  GH_PROMPT_DISABLED=1",
  "  GH_NO_UPDATE_NOTIFIER=1",
  "  GH_NO_EXTENSION_UPDATE_NOTIFIER=1",
  '  OPENGENI_GH_GATEWAY_GIT="$gw_git"',
  '  OPENGENI_GH_GATEWAY_KIT="$gh_gateway_kit"',
  "  export GIT_CONFIG_COUNT GH_CONFIG_DIR GH_TOKEN GH_PROMPT_DISABLED GH_NO_UPDATE_NOTIFIER GH_NO_EXTENSION_UPDATE_NOTIFIER OPENGENI_GH_GATEWAY_GIT OPENGENI_GH_GATEWAY_KIT",
  "  gw_status=0",
  '  "$gw_gh" "$@" || gw_status=$?',
  '  return "$gw_status"',
  "}",
  'if [ "$provider" = github ] && [ -n "$gh_gateway_binding" ]; then',
  "  gh_gateway=",
  '  if [ -n "${OPENGENI_GIT_BINDING:-}" ]; then',
  '    [ "$(hash_binding_id "$OPENGENI_GIT_BINDING")" != "$gh_gateway_binding" ] || gh_gateway=1',
  "  else",
  '    gw_origin="${named_origin:-$(git config --get remote.origin.url 2>/dev/null || true)}"',
  '    if [ -z "$gw_origin" ] || origin_is_brokered "$gw_origin" || ! binding_hash_for_origin "$gw_origin" >/dev/null 2>&1; then',
  "      gh_gateway=1",
  "    fi",
  "  fi",
  '  if [ -n "$gh_gateway" ]; then',
  "    gh_gateway_status=0",
  '    run_gh_gateway "$@" || gh_gateway_status=$?',
  '    exit "$gh_gateway_status"',
  "  fi",
  "fi",
];

/**
 * The static part of `gh` as the person, as one shell file the gh and git
 * wrappers source. It reaches the box through the same private file ingress
 * as the broker pass, under a content-addressed name, so the per-turn setup
 * program only carries the session's gateway address and binding and stays
 * small enough to run in one command.
 */
export const GH_GATEWAY_KIT_SCRIPT = [
  "# Opengeni: gh as the person. Sourced by the gh and git wrappers.",
  'if [ "${opengeni_gh_gateway_role:-}" = git ]; then',
  ...GIT_COMMAND_WRAPPER_GATEWAY_LINES,
  "else",
  ...GH_GATEWAY_WRAPPER_LINES,
  "fi",
  "",
].join("\n");

export const GH_GATEWAY_KIT_FILE_NAME = `gh-gateway-${createHash("sha256")
  .update(GH_GATEWAY_KIT_SCRIPT, "utf8")
  .digest("hex")
  .slice(0, 16)}.sh`;
