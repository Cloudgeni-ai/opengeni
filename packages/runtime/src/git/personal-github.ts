import {
  type RuntimeGitHttpBrokerRouteDescriptor,
  gitCredentialBindingHash,
} from "./credential-bindings";
import type { GitCredentialBindingSeed } from "./credential-seeds";

const PERSONAL_GIT_BROKER_PATH = "/v1/git/personal/";

const PERSONAL_GITHUB_GATEWAY_PATH = "/v1/github/personal/gateway";

/**
 * Where `gh` reaches GitHub as the person: the Opengeni API that serves the
 * session's personal GitHub broker routes. Its pass (the broker token file)
 * is the only credential in the sandbox. Null without exactly one personal
 * GitHub broker binding, or when that one is unavailable. An unavailable
 * binding still counts, so gh never acts as another account in its place.
 */
export function personalGitHubGatewayDescriptor(
  routes: RuntimeGitHttpBrokerRouteDescriptor[],
  bindings: GitCredentialBindingSeed[],
): { base: string; bindingHash: string; host: string; gitPath: string } | null {
  const github = routes.filter(
    (route) => route.provider === "github" && route.brokerUri.includes(PERSONAL_GIT_BROKER_PATH),
  );
  const hashes = new Set(github.map((route) => route.bindingHash));
  const route = github[0];
  if (!route || hashes.size !== 1) return null;
  if (
    bindings.some(
      (binding) =>
        binding.unavailable &&
        gitCredentialBindingHash(binding.credentialBindingId) === route.bindingHash,
    )
  ) {
    return null;
  }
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
