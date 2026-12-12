import type { GitHubGatewayProxy } from "@opengeni/agent-proto";

/**
 * gh on a Connected Machine acts as the person through Your GitHub when the
 * machine's agent advertises `Capabilities.github_gateway_proxy`: the command's
 * `ExecRequest.github_gateway` asks it to run a GitHub gateway proxy private to
 * that command.
 *
 * The worker's per-command environment provider says whether (and how) a
 * command wants that proxy through this reserved variable, so the request
 * travels with the person's Git environment through every existing layer. The
 * session takes it out of the environment before the command is sent, always,
 * and turns it into `github_gateway` only for an agent that advertises the
 * capability, so an older agent receives exactly the environment it did before.
 */
export const GITHUB_GATEWAY_REQUEST_ENV = "OPENGENI_GITHUB_GATEWAY_REQUEST";

export type GitHubGatewayRequest =
  /**
   * gh reaches `origin`'s gateway with the pass in the variable `passEnv`, or
   * with `proxyPass`, the proxy's own renewable pass, when present. That one
   * is sent beside the command, never in its environment.
   */
  | { origin: string; passEnv: string; proxyPass?: string }
  /** The person's identity is unavailable: gh fails with this message. */
  | { unavailableMessage: string };

const FALLBACK_UNAVAILABLE_MESSAGE =
  "Opengeni: gh acts as the person through Your GitHub, which is unavailable for this command. Opengeni does not fall back to another GitHub identity for it.";

/**
 * For a session that told the agent gh acts as the person, when the runner
 * that takes the command no longer offers the proxy (an older agent replaced
 * it): gh finds no configuration and only a token GitHub refuses, so it fails
 * instead of using the machine's own login. `GH_TOKEN` takes precedence over
 * `GITHUB_TOKEN` in gh (since 1.3), so the command's other programs keep
 * their `GITHUB_TOKEN`.
 */
export const GH_WITHOUT_PROXY_ENVIRONMENT: Readonly<Record<string, string>> = {
  GH_CONFIG_DIR: "/nonexistent/opengeni-gh-unavailable",
  GH_TOKEN: "opengeni-gateway",
  GH_HOST: "",
};

/** The environment variable that carries `request` to the session. */
export function githubGatewayRequestEnvironment(
  request: GitHubGatewayRequest,
): Record<string, string> {
  return { [GITHUB_GATEWAY_REQUEST_ENV]: JSON.stringify(request) };
}

function httpsOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Splits the proxy request out of a command's transient environment. The
 * returned environment never contains the reserved variable. `proxy` is
 * undefined when the command asked for no proxy; a malformed request, or one
 * whose pass is not in the environment, becomes an unavailable proxy, so gh
 * never falls back to the machine's own login.
 */
export function takeGitHubGatewayRequest(environment: Readonly<Record<string, string>>): {
  environment: Record<string, string>;
  proxy: GitHubGatewayProxy | undefined;
} {
  if (!Object.hasOwn(environment, GITHUB_GATEWAY_REQUEST_ENV)) {
    return { environment: { ...environment }, proxy: undefined };
  }
  const { [GITHUB_GATEWAY_REQUEST_ENV]: encoded, ...rest } = environment;
  const unavailable = (message: string): GitHubGatewayProxy => ({
    origin: "",
    passEnv: "",
    unavailableMessage: message,
    pass: "",
  });
  let request: unknown;
  try {
    request = JSON.parse(encoded ?? "");
  } catch {
    return { environment: rest, proxy: unavailable(FALLBACK_UNAVAILABLE_MESSAGE) };
  }
  if (typeof request !== "object" || request === null) {
    return { environment: rest, proxy: unavailable(FALLBACK_UNAVAILABLE_MESSAGE) };
  }
  const fields = request as Record<string, unknown>;
  if (typeof fields.unavailableMessage === "string" && fields.unavailableMessage.trim()) {
    return { environment: rest, proxy: unavailable(fields.unavailableMessage.trim()) };
  }
  const origin = httpsOrigin(fields.origin);
  const passEnv = typeof fields.passEnv === "string" ? fields.passEnv : "";
  if (!origin || !passEnv || !rest[passEnv]) {
    return { environment: rest, proxy: unavailable(FALLBACK_UNAVAILABLE_MESSAGE) };
  }
  const pass = printablePass(fields.proxyPass);
  return { environment: rest, proxy: { origin, passEnv, unavailableMessage: "", pass } };
}

/** `value` when it is a usable pass (printable ASCII, at most 8 KiB), else "". */
function printablePass(value: unknown): string {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 8_192 &&
    /^[\x21-\x7e]+$/.test(value)
    ? value
    : "";
}
