import {
  type GitCredentialProvider,
  type ResourceRef,
  gitCredentialBindingIdForRepository,
  gitCredentialProviderForRepository,
  gitRemoteIdentity,
  gitRemotePathAliases,
  resourceMountPath,
} from "@opengeni/contracts";
import { createHash } from "node:crypto";
import { repositoryHasExplicitGitConnection } from "../repositories/git-connection";
import { shellQuote } from "../sandbox-setup/shell-quote";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "./credential-seeds";

const GIT_CREDENTIAL_PROVIDERS = [
  "github",
  "gitlab",
  "azure_devops",
] as const satisfies readonly GitCredentialProvider[];

function gitProviderSeedEnv(provider: GitCredentialProvider): string {
  return `OPENGENI_GIT_${provider.toUpperCase()}_TOKEN_SEED`;
}

export function gitCredentialBindingHash(credentialBindingId: string): string {
  return createHash("sha256").update(credentialBindingId, "utf8").digest("hex").slice(0, 32);
}

/** Names where a binding's `closed` reason is kept; no pass is ever written there. */
export function closedGitCredentialBindingHash(credentialBindingId: string): string {
  return gitCredentialBindingHash(`${credentialBindingId}:unavailable`);
}

export function gitBindingSeedEnv(binding: GitCredentialBindingSeed): string {
  return `OPENGENI_GIT_BINDING_${gitCredentialBindingHash(binding.credentialBindingId).toUpperCase()}_TOKEN_SEED`;
}

export function gitTokenSeedExportPrefix(seeds: GitTokenSeeds): string {
  const lines: string[] = [];
  for (const provider of GIT_CREDENTIAL_PROVIDERS) {
    const token = seeds[provider];
    if (!token) {
      continue;
    }
    lines.push(`export ${gitProviderSeedEnv(provider)}=${shellQuote(token)}`);
    if (provider === "github") {
      lines.push(`export OPENGENI_GIT_TOKEN_SEED=${shellQuote(token)}`);
    }
  }
  return lines.join("\n");
}

type RuntimeGitBindingDescriptor = {
  provider: GitCredentialProvider;
  remotePathProvider: GitCredentialProvider | null;
  credentialBindingId: string;
  bindingHash: string;
  protocol: string;
  host: string;
  path: string;
  uri: string;
  mountPath: string;
};

export type RuntimeGitHttpBrokerRouteDescriptor = {
  provider: GitCredentialProvider;
  credentialBindingId: string;
  /** Names the pass this route uses, or the reason it has none. */
  bindingHash: string;
  /** The binding's pass doesn't cover this repository (`closed`). */
  closed: boolean;
  repositoryUri: string;
  brokerUri: string;
  protocol: "https";
  host: string;
  path: string;
};

export function runtimeGitBindingDescriptors(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
): RuntimeGitBindingDescriptor[] {
  const remoteBindings = new Map<string, string>();
  const bindingProviders = new Map<string, GitCredentialProvider>();
  return resources.map((resource) => {
    const url = new URL(resource.uri);
    const credentialProvider = gitCredentialProviderForRepository(resource);
    // Provider-less public/legacy resources retain the historical GitHub
    // askpass fallback, but credential-bound resources derive through the
    // shared contracts helper used by the worker and core.
    const provider = credentialProvider ?? "github";
    const credentialBindingId =
      gitCredentialBindingIdForRepository(resource, credentialProvider) ?? provider;
    const path = url.pathname.replace(/^\/+|\/+$/g, "");
    const remote = gitRemoteIdentity(resource.uri, credentialProvider);
    const bindingKey = `${provider}\u0000${credentialBindingId}`;
    const boundProvider = bindingProviders.get(credentialBindingId);
    if (boundProvider && boundProvider !== provider) {
      throw new Error(
        `credential binding ${credentialBindingId} is assigned to multiple Git providers`,
      );
    }
    bindingProviders.set(credentialBindingId, provider);
    const claimed = remoteBindings.get(remote);
    if (claimed && claimed !== bindingKey) {
      throw new Error(
        `repository remote ${resource.uri} is claimed by multiple credential bindings`,
      );
    }
    remoteBindings.set(remote, bindingKey);
    return {
      provider,
      remotePathProvider: credentialProvider,
      credentialBindingId,
      bindingHash: gitCredentialBindingHash(credentialBindingId),
      protocol: url.protocol.replace(/:$/, "").toLowerCase(),
      host: url.host.toLowerCase(),
      path,
      uri: resource.uri,
      mountPath: `/workspace/${resourceMountPath(resource)}`,
    };
  });
}

export function gitCredentialBindingInventoryCommandLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): string[] {
  type GitBindingInventoryTransport = "direct_token" | "git_http_broker";
  type GitBindingInventoryEntry = {
    credentialBindingId: string;
    provider: GitCredentialProvider;
    transport: GitBindingInventoryTransport;
    repositories: Array<{ uri: string; mountPath: string }>;
  };
  const bindingTransports = new Map<string, GitBindingInventoryTransport>(
    bindings.map((binding) => [
      gitCredentialBindingKey(binding.provider, binding.credentialBindingId),
      binding.transport?.kind === "http_broker" ? "git_http_broker" : "direct_token",
    ]),
  );
  const entries = new Map<string, GitBindingInventoryEntry>();
  for (const descriptor of runtimeGitBindingDescriptors(resources)) {
    const key = gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId);
    const transport = bindingTransports.get(key);
    if (!transport) continue;
    const entry: GitBindingInventoryEntry = entries.get(key) ?? {
      credentialBindingId: descriptor.credentialBindingId,
      provider: descriptor.provider,
      transport,
      repositories: [],
    };
    entry.repositories.push({
      uri: descriptor.uri,
      mountPath: descriptor.mountPath,
    });
    entries.set(key, entry);
  }
  const inventory = `${JSON.stringify(
    {
      version: 1,
      bindings: [...entries.values()],
    },
    null,
    2,
  )}\n`;
  return [
    'git_binding_inventory="${OPENGENI_GIT_BINDINGS_FILE:-$HOME/.opengeni/git-bindings.json}"',
    'mkdir -p "$(dirname "$git_binding_inventory")"',
    'inventory_umask="$(umask)"',
    "umask 077",
    `printf '%s' ${shellQuote(inventory)} > "$git_binding_inventory.tmp.$$"`,
    'mv -f "$git_binding_inventory.tmp.$$" "$git_binding_inventory"',
    'umask "$inventory_umask"',
  ];
}

export function gitCredentialBindingKey(
  provider: GitCredentialProvider,
  credentialBindingId: string,
): string {
  return `${provider}\u0000${credentialBindingId}`;
}

export function brokeredGitCredentialBindingKeys(
  bindings: GitCredentialBindingSeed[],
): ReadonlySet<string> {
  return new Set(
    bindings
      .filter((binding) => binding.transport?.kind === "http_broker")
      .map((binding) => gitCredentialBindingKey(binding.provider, binding.credentialBindingId)),
  );
}

/** The repositories without a credential in this turn, with the reason. */
export function unavailableRepositories(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): Map<Extract<ResourceRef, { kind: "repository" }>, string> {
  const reasons = new Map<string, string>();
  const closedReasons = new Map<string, string>();
  for (const binding of bindings) {
    const key = gitCredentialBindingKey(binding.provider, binding.credentialBindingId);
    if (binding.unavailable) reasons.set(key, binding.unavailable);
    for (const uri of binding.closed?.repositoryUris ?? []) {
      closedReasons.set(`${key}\u0000${uri}`, binding.closed!.message);
    }
  }
  const unavailable = new Map<Extract<ResourceRef, { kind: "repository" }>, string>();
  if (reasons.size === 0 && closedReasons.size === 0) return unavailable;
  runtimeGitBindingDescriptors(resources).forEach((descriptor, index) => {
    const key = gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId);
    const reason = reasons.get(key) ?? closedReasons.get(`${key}\u0000${descriptor.uri}`);
    if (reason) unavailable.set(resources[index]!, reason);
  });
  return unavailable;
}

export function runtimeGitHttpBrokerRouteDescriptors(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): RuntimeGitHttpBrokerRouteDescriptor[] {
  const resourceDescriptors = runtimeGitBindingDescriptors(resources);
  const byBindingAndUri = new Map<string, RuntimeGitBindingDescriptor>();
  for (const descriptor of resourceDescriptors) {
    byBindingAndUri.set(
      `${gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId)}\u0000${descriptor.uri}`,
      descriptor,
    );
  }

  const routes: RuntimeGitHttpBrokerRouteDescriptor[] = [];
  const claimedRepositoryUris = new Set<string>();
  const claimedBrokerUris = new Set<string>();
  for (const binding of bindings) {
    if (!binding.transport) continue;
    if (
      typeof binding.transport !== "object" ||
      binding.transport.kind !== "http_broker" ||
      !Array.isArray(binding.transport.repositories)
    ) {
      throw new Error(
        `Git credential binding ${binding.credentialBindingId} uses an unsupported transport`,
      );
    }
    const bindingKey = gitCredentialBindingKey(binding.provider, binding.credentialBindingId);
    const expected = resourceDescriptors.filter(
      (descriptor) =>
        gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId) === bindingKey,
    );
    // The same repository may be attached twice (another ref or folder).
    const expectedUris = new Set(expected.map((descriptor) => descriptor.uri));
    if (expected.length === 0 || binding.transport.repositories.length !== expectedUris.size) {
      throw new Error(
        `Git HTTP broker binding ${binding.credentialBindingId} does not cover its exact repository set`,
      );
    }
    const closedUris = new Set(binding.closed?.repositoryUris);
    for (const route of binding.transport.repositories) {
      if (
        !route ||
        typeof route !== "object" ||
        typeof route.repositoryUri !== "string" ||
        typeof route.brokerUri !== "string"
      ) {
        throw new Error(
          `Git HTTP broker binding ${binding.credentialBindingId} contains an invalid repository route`,
        );
      }
      const descriptor = byBindingAndUri.get(`${bindingKey}\u0000${route.repositoryUri}`);
      if (!descriptor || claimedRepositoryUris.has(route.repositoryUri)) {
        throw new Error(
          `Git HTTP broker binding ${binding.credentialBindingId} contains an unexpected repository route`,
        );
      }
      let brokerUrl: URL;
      try {
        brokerUrl = new URL(route.brokerUri);
      } catch {
        throw new Error(
          `Git HTTP broker binding ${binding.credentialBindingId} contains an invalid broker URI`,
        );
      }
      if (
        brokerUrl.protocol !== "https:" ||
        brokerUrl.username ||
        brokerUrl.password ||
        brokerUrl.search ||
        brokerUrl.hash ||
        brokerUrl.href !== route.brokerUri ||
        claimedBrokerUris.has(brokerUrl.href)
      ) {
        throw new Error(
          `Git HTTP broker binding ${binding.credentialBindingId} contains an unsafe broker URI`,
        );
      }
      claimedRepositoryUris.add(route.repositoryUri);
      claimedBrokerUris.add(brokerUrl.href);
      const closed = closedUris.has(route.repositoryUri);
      routes.push({
        provider: binding.provider,
        credentialBindingId: binding.credentialBindingId,
        bindingHash: closed
          ? closedGitCredentialBindingHash(binding.credentialBindingId)
          : gitCredentialBindingHash(binding.credentialBindingId),
        closed,
        repositoryUri: route.repositoryUri,
        brokerUri: route.brokerUri,
        protocol: "https",
        host: brokerUrl.host.toLowerCase(),
        path: brokerUrl.pathname.replace(/^\/+|\/+$/g, ""),
      });
    }
  }
  return routes;
}

function gitUsernameForProvider(provider: GitCredentialProvider): string {
  if (provider === "github") return "x-access-token";
  if (provider === "gitlab") return "oauth2";
  return "opengeni";
}

export function gitCredentialHelperBindingCaseLines(
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  bindings: GitCredentialBindingSeed[],
): string[] {
  const brokeredBindings = brokeredGitCredentialBindingKeys(bindings);
  const providerStoreRemotes = new Set(
    resources
      .filter((resource) => !repositoryHasExplicitGitConnection(resource))
      .map((resource) => resource.uri),
  );
  return runtimeGitBindingDescriptors(resources)
    .filter(
      (descriptor) =>
        !brokeredBindings.has(
          gitCredentialBindingKey(descriptor.provider, descriptor.credentialBindingId),
        ),
    )
    .flatMap((descriptor) => {
      const paths = gitRemotePathAliases(descriptor.uri, descriptor.remotePathProvider);
      return [...paths].map(
        (path) =>
          `  ${shellQuote(`${descriptor.protocol}|${descriptor.host}|${path}`)}) ${providerStoreRemotes.has(descriptor.uri) ? '[ -z "${OPENGENI_GIT_CREDENTIALS_FILE:-}" ] || exit 0; ' : ""}username=${shellQuote(gitUsernameForProvider(descriptor.provider))}; token_file="$credential_dir/${descriptor.bindingHash}-token" ;;`,
      );
    });
}
