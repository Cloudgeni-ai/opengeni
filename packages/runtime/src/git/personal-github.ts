import type { RuntimeGitHttpBrokerRouteDescriptor } from "./credential-bindings";

const PERSONAL_GIT_BROKER_PATH = "/v1/git/personal/";

const PERSONAL_GITHUB_GATEWAY_PATH = "/v1/github/personal/gateway";

/**
 * Where `gh` reaches GitHub as the person: the Opengeni API that serves the
 * session's personal GitHub broker routes. Its pass (the broker token file)
 * is the only credential in the sandbox. Null without exactly one personal
 * GitHub broker binding. An unavailable one counts: without a pass gh stops
 * with the reason, and works again once renewal restores the pass. A
 * repository its pass doesn't cover isn't part of it: gh stops there.
 */
export function personalGitHubGatewayDescriptor(
  routes: RuntimeGitHttpBrokerRouteDescriptor[],
): { base: string; bindingHash: string; host: string; gitPath: string } | null {
  const github = routes.filter(
    (route) =>
      !route.closed &&
      route.provider === "github" &&
      route.brokerUri.includes(PERSONAL_GIT_BROKER_PATH),
  );
  const hashes = new Set(github.map((route) => route.bindingHash));
  const route = github[0];
  if (!route || hashes.size !== 1) return null;
  const base = route.brokerUri.slice(0, route.brokerUri.indexOf(PERSONAL_GIT_BROKER_PATH));
  if (
    github.some(
      (candidate) => !candidate.brokerUri.startsWith(`${base}${PERSONAL_GIT_BROKER_PATH}`),
    )
  ) {
    return null;
  }
  const basePath = new URL(base).pathname.replace(/^\/+|\/+$/g, "");
  return {
    base,
    bindingHash: route.bindingHash,
    host: route.host,
    gitPath: `${basePath ? `${basePath}/` : ""}${PERSONAL_GITHUB_GATEWAY_PATH.slice(1)}/git/`,
  };
}
