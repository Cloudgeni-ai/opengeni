import { collectGitIdentityEnvironment, type Settings } from "@opengeni/config";
import {
  gitCredentialBindingIdForRepository,
  gitCredentialProviderForRepository,
  gitRemoteIdentity,
  type ConnectionCredentialsPort,
  type GitCredentialProvider,
  type GitCredentialRepositoryRef,
  type GitCredentialTransport,
  type GitCredentials,
  type ResourceRef,
  type SessionTurn,
  type TurnInitiator,
  type TurnInitiatorContext,
} from "@opengeni/contracts";
import { createGitHubAppInstallationTokenWithExpiry, githubAppBotIdentity } from "@opengeni/github";
import { personalGitHubRepositoryResources } from "../domain/resources";
import {
  PersonalGitHubUnavailableError,
  personalGitUnavailableMessage,
  personalGitUnavailableTransport,
} from "./personal-github-unavailable";

/**
 * Run-scoped Git credential minting: the selections a run's repositories
 * need, and the per-binding tokens or broker passes for them. Shared by the
 * worker (agent turns) and the API (`run_on` on a Connected Machine).
 */

// §7.6 connection-credential provider — the run's workspace identity, threaded so the connection-credential
// provider can be called with the run's tenant context AND so the workspace-scope cross-check
// cross-check has the run's workspace to assert the provider's echo against.
export type ConnectionScope = {
  accountId: string;
  workspaceId: string;
};

export type GitTokenSeeds = Partial<Record<GitCredentialProvider, string>>;
export type GitTokenExpiries = Partial<Record<GitCredentialProvider, string>>;
export type GitCommitIdentity = {
  name: string;
  email: string;
  /** Set only when the committer differs from the author. */
  committer?: { name: string; email: string } | undefined;
};
export type GitCredentialBindingSeed = {
  credentialBindingId: string;
  provider: GitCredentialProvider;
  token: string;
  transport?: GitCredentialTransport;
  expiresAt?: string;
  providerBindingCount?: number;
  /**
   * Commit identity for the repositories behind this binding. The repository
   * clone hook writes it into each repository's local Git config, so one
   * session can commit as the GitHub App bot in one repository and as the
   * person's own GitHub account in another. Absent: the repository uses the
   * box-wide default (a deployment-configured identity, when present).
   */
  identity?: GitCommitIdentity;
  /**
   * Set when the person's identity can't be used in this turn: the reason Git
   * for these repositories stops with. `token` is then empty and the broker
   * routes never exist, so nothing falls back to another identity.
   */
  unavailable?: string;
  /**
   * The repositories of this binding that the person's identity can't be used
   * for in this turn, while `token` works for the others. Their broker routes
   * never exist and Git for them stops with `message`.
   */
  closed?: { repositoryUris: string[]; message: string };
};
export type MintedRunGitCredentials = {
  bindings: GitCredentialBindingSeed[];
  // Compatibility views exist only when a provider has exactly one binding.
  // A multi-binding provider intentionally has no provider-level alias.
  gitTokens: GitTokenSeeds;
  expiresAt: GitTokenExpiries;
};

export type GitHubTokenMintSelection = {
  credentialBindingId: string;
  installationId: number;
  repositoryIds: number[];
  repositoryRefs: GitCredentialRepositoryRef[];
};
export type GitHubTokenMintAuthorization = (selection: GitHubTokenMintSelection) => Promise<void>;

export type GitCredentialAuthority = {
  sessionId: string;
  rootSessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  initiator: TurnInitiator;
  initiatorContext: TurnInitiatorContext;
};

export function gitCredentialAuthorityForTurn(input: {
  sessionId: string;
  rootSessionId: string;
  attemptId: string;
  turn: Pick<SessionTurn, "id" | "executionGeneration" | "initiator" | "initiatorContext">;
}): GitCredentialAuthority {
  return {
    sessionId: input.sessionId,
    rootSessionId: input.rootSessionId,
    turnId: input.turn.id,
    attemptId: input.attemptId,
    executionGeneration: input.turn.executionGeneration,
    initiator: input.turn.initiator,
    initiatorContext: input.turn.initiatorContext,
  };
}

export type RunGitCredentialOptions = {
  scope?: ConnectionScope;
  authority?: GitCredentialAuthority;
  gitCredentials?: ConnectionCredentialsPort["gitCredentials"];
  personalGitHubCredentials?: ConnectionCredentialsPort["gitCredentials"];
  authorizeGitHubTokenMint?: GitHubTokenMintAuthorization;
  /**
   * The https origin the Git client reaches the personal broker at, when it
   * differs from the one the minter builds routes on (a Connected Machine
   * reaches the public origin, not a local sandbox's Docker or loopback
   * address). Applied to personal GitHub routes before they are validated.
   */
  personalGitBrokerOrigin?: string;
  /**
   * How a managed sandbox handles repositories whose person's identity can't
   * be used: a binding refused as a whole is returned as `unavailable`, one
   * refused for some repositories lists those as `closed`, and the rest is
   * minted as usual. Without it such a mint throws.
   */
  personalGitHubUnavailable?: PersonalGitHubUnavailableOptions;
};

export type PersonalGitHubUnavailableOptions = {
  /** Origin of the personal Git broker as the sandbox reaches it. */
  brokerOrigin: string | null;
  /** Console link where the person connects Your GitHub. */
  setupUrl: string | null;
  onUnavailable?: (error: PersonalGitHubUnavailableError) => void;
};

// User secrets reach a sandbox command only through `{{secret:…}}` references
// resolved at the exec boundary; the manifest carries deployment constants only.

// Workspace-scope cross-check. A credential provider echoes the workspace it scoped
// the credential to; we ASSERT it equals the run's workspace BEFORE the caller
// injects the credential. A host mapping bug returning tenant B's creds for a
// tenant-A run hard-throws here instead of landing tenant B's token in tenant
// A's sandbox. Account/workspace ids only in the message (never the credential).
function assertWorkspaceEcho(
  kind: string,
  scope: ConnectionScope,
  echoedWorkspaceId: string,
): void {
  if (echoedWorkspaceId !== scope.workspaceId) {
    throw new Error(
      `connection-credential provider (${kind}) scoped to workspace ${echoedWorkspaceId} but the run is workspace ${scope.workspaceId}`,
    );
  }
}

export async function mintRunGitCredentials(
  settings: Settings,
  resources: ResourceRef[],
  options: RunGitCredentialOptions = {},
): Promise<MintedRunGitCredentials | undefined> {
  const selections = gitCredentialSelections(resources);
  if (selections.length === 0) {
    return undefined;
  }
  const minted = await mintRunGitTokensWithIdentity(settings, selections, options);
  return minted.bindings.length > 0
    ? {
        bindings: minted.bindings,
        gitTokens: minted.gitTokens,
        expiresAt: minted.expiresAt,
      }
    : undefined;
}

export async function mintRunGitCredentialBinding(
  settings: Settings,
  resources: ResourceRef[],
  provider: GitCredentialProvider,
  credentialBindingId: string,
  options: RunGitCredentialOptions = {},
): Promise<GitCredentialBindingSeed | undefined> {
  const selections = gitCredentialSelections(resources);
  const selection = selections.find(
    (candidate) =>
      candidate.provider === provider && candidate.credentialBindingId === credentialBindingId,
  );
  if (!selection) {
    return undefined;
  }
  const minted = await mintRunGitTokensWithIdentity(settings, [selection], options);
  const binding = minted.bindings[0];
  if (binding) {
    binding.providerBindingCount = selections.filter(
      (candidate) => candidate.provider === selection.provider,
    ).length;
  }
  return binding;
}

/**
 * The repository URIs this run reaches through the person's own GitHub
 * account (Your GitHub). A Connected Machine sends Git for exactly these
 * remotes to the personal Git broker.
 */
export function personalGitHubRepositoryUris(resources: ResourceRef[]): string[] {
  return gitCredentialSelections(resources)
    .filter((selection) => selection.personalGitHub)
    .flatMap((selection) => selection.repositoryRefs.map((ref) => ref.uri));
}

/**
 * Mint the personal GitHub broker bindings of this run, and only those: a
 * Connected Machine keeps its own Git credentials for everything else.
 * Repositories the person's identity can't be used for are left out (the
 * caller stops Git for them); throws when that leaves none.
 */
export async function mintPersonalGitHubRunGitCredentials(
  settings: Settings,
  resources: ResourceRef[],
  options: RunGitCredentialOptions = {},
): Promise<GitCredentialBindingSeed[]> {
  const selections = gitCredentialSelections(resources).filter(
    (selection) => selection.personalGitHub,
  );
  const bindings: GitCredentialBindingSeed[] = [];
  for (const selection of selections) {
    const { binding } = await mintCoveredPersonalGitHubBinding(settings, selection, options);
    if (binding) bindings.push(binding);
  }
  return bindings;
}

export async function mintRunGitTokens(
  settings: Settings,
  resources: ResourceRef[],
  options: RunGitCredentialOptions = {},
): Promise<GitTokenSeeds | undefined> {
  const tokens = (await mintRunGitCredentials(settings, resources, options))?.gitTokens;
  return tokens && Object.keys(tokens).length > 0 ? tokens : undefined;
}

export async function mintRunGitToken(
  settings: Settings,
  resources: ResourceRef[],
  options: RunGitCredentialOptions = {},
): Promise<string | undefined> {
  return (await mintRunGitTokens(settings, resources, options))?.github;
}

export async function mintRunGitTokensWithIdentity(
  settings: Settings,
  selections: GitCredentialSelection[],
  options: RunGitCredentialOptions,
): Promise<{
  bindings: GitCredentialBindingSeed[];
  gitTokens: GitTokenSeeds;
  expiresAt: GitTokenExpiries;
}> {
  const bindings: GitCredentialBindingSeed[] = [];
  for (const selection of selections) {
    const binding = await mintGitCredentialBindingOrUnavailable(settings, selection, options);
    if (binding) bindings.push(binding);
  }
  const gitTokens: GitTokenSeeds = {};
  const expiresAt: GitTokenExpiries = {};
  const counts = new Map<GitCredentialProvider, number>();
  for (const binding of bindings) {
    counts.set(binding.provider, (counts.get(binding.provider) ?? 0) + 1);
  }
  for (const binding of bindings) {
    binding.providerBindingCount = counts.get(binding.provider) ?? 1;
    if (binding.transport?.kind === "http_broker") continue;
    if (counts.get(binding.provider) !== 1) continue;
    gitTokens[binding.provider] = binding.token;
    if (binding.expiresAt) expiresAt[binding.provider] = binding.expiresAt;
  }
  return { bindings, gitTokens, expiresAt };
}

async function mintGitCredentialBindingOrUnavailable(
  settings: Settings,
  selection: GitCredentialSelection,
  options: RunGitCredentialOptions,
): Promise<GitCredentialBindingSeed | null> {
  const unavailable = options.personalGitHubUnavailable;
  if (!unavailable || !selection.personalGitHub) {
    return await mintGitCredentialBinding(settings, selection, options);
  }
  try {
    const { binding, refused } = await mintCoveredPersonalGitHubBinding(
      settings,
      selection,
      options,
    );
    if (!binding || !refused) return binding;
    unavailable.onUnavailable?.(refused.error);
    const closed = personalGitUnavailableTransport(
      refused.repositoryUris,
      unavailable.brokerOrigin,
    );
    return {
      ...binding,
      transport: {
        kind: "http_broker",
        repositories: [...(binding.transport?.repositories ?? []), ...closed.repositories],
      },
      closed: {
        repositoryUris: refused.repositoryUris,
        message: personalGitUnavailableMessage(refused.error, unavailable.setupUrl),
      },
    };
  } catch (error) {
    if (!(error instanceof PersonalGitHubUnavailableError)) throw error;
    unavailable.onUnavailable?.(error);
    return {
      credentialBindingId: selection.credentialBindingId,
      provider: selection.provider,
      token: "",
      transport: personalGitUnavailableTransport(
        selection.repositoryRefs.map((ref) => ref.uri),
        unavailable.brokerOrigin,
      ),
      unavailable: personalGitUnavailableMessage(error, unavailable.setupUrl),
    };
  }
}

/**
 * Mint one personal GitHub binding for the repositories the person's identity
 * covers. The minter refuses a request with the repositories it can't serve;
 * those are left out (every spelling of them) and the others asked for again.
 * Throws when none is left, or when the identity can't be used at all.
 */
async function mintCoveredPersonalGitHubBinding(
  settings: Settings,
  selection: GitCredentialSelection,
  options: RunGitCredentialOptions,
): Promise<{
  binding: GitCredentialBindingSeed | null;
  refused?: { repositoryUris: string[]; error: PersonalGitHubUnavailableError };
}> {
  let repositoryRefs = selection.repositoryRefs;
  let firstError: PersonalGitHubUnavailableError | undefined;
  for (;;) {
    try {
      const binding = await mintGitCredentialBinding(
        settings,
        { ...selection, repositoryRefs },
        options,
      );
      if (!firstError) return { binding };
      const covered = new Set(repositoryRefs);
      const repositoryUris = new Set(
        selection.repositoryRefs.filter((ref) => !covered.has(ref)).map((ref) => ref.uri),
      );
      return { binding, refused: { repositoryUris: [...repositoryUris], error: firstError } };
    } catch (error) {
      if (!(error instanceof PersonalGitHubUnavailableError) || !error.repositoryUris) throw error;
      const refused = new Set(
        error.repositoryUris.map((uri) => gitRemoteIdentity(uri, selection.provider)),
      );
      const remaining = repositoryRefs.filter(
        (ref) => !refused.has(gitRemoteIdentity(ref.uri, selection.provider)),
      );
      if (remaining.length === 0 || remaining.length === repositoryRefs.length) throw error;
      firstError ??= error;
      repositoryRefs = remaining;
    }
  }
}

async function mintGitCredentialBinding(
  settings: Settings,
  selection: GitCredentialSelection,
  options: RunGitCredentialOptions,
): Promise<GitCredentialBindingSeed | null> {
  let identity: GitCommitIdentity | null = null;
  let token: string | null = null;
  let transport: GitCredentialTransport | undefined;
  let tokenExpiresAt: string | undefined;
  if (
    selection.provider === "github" &&
    selection.installationId > 0 &&
    selection.repositoryIds.length > 0
  ) {
    // This callback belongs immediately next to the side effect. Turn startup
    // performs its own admission check, but lazy provisioning and proactive
    // renewal can happen much later in an intentionally unbounded run. Recheck
    // the current workspace binding before every host-brokered or built-in
    // GitHub installation-token mint.
    await options.authorizeGitHubTokenMint?.({
      credentialBindingId: selection.credentialBindingId,
      installationId: selection.installationId,
      repositoryIds: selection.repositoryIds,
      repositoryRefs: selection.repositoryRefs,
    });
  }
  const gitCredentials = credentialsForSelection(options, selection);
  assertPersonalGitHubConsumerAvailable(selection, gitCredentials, options.scope);
  if (gitCredentials && options.scope) {
    const request = gitCredentialsRequestForSelection(
      options.scope,
      requireGitCredentialAuthority(options),
      selection,
      "token",
    );
    const minted: GitCredentials = await gitCredentials(request);
    // workspace-scope cross-check: assert the provider scoped the token to THIS run's workspace
    // before accepting the token for clone seeding.
    assertWorkspaceEcho("gitCredentials", options.scope, minted.workspaceId);
    assertGitCredentialBindingEcho(selection, request, minted);
    if (!minted.token) {
      throw new Error(
        "connection-credential provider (gitCredentials) did not return a token for a token request",
      );
    }
    token = minted.token;
    transport = validatedGitCredentialTransport(
      selection,
      selection.personalGitHub && options.personalGitBrokerOrigin
        ? withGitBrokerOrigin(minted, options.personalGitBrokerOrigin)
        : minted,
    );
    tokenExpiresAt = minted.expiresAt
      ? validatedGitCredentialExpiry(selection.provider, minted.expiresAt)
      : undefined;
    identity = repositoryCommitIdentity(settings, selection, minted.identity ?? null);
  } else if (selection.provider === "github" && selection.installationId > 0) {
    const minted = await createGitHubAppInstallationTokenWithExpiry(settings, {
      installationId: selection.installationId,
      repositoryIds: selection.repositoryIds,
    });
    token = minted.token;
    tokenExpiresAt = minted.expiresAt
      ? validatedGitCredentialExpiry("github", minted.expiresAt)
      : undefined;
    identity = repositoryCommitIdentity(settings, selection, null);
  }
  if (!token) return null;
  return {
    credentialBindingId: selection.credentialBindingId,
    provider: selection.provider,
    token,
    ...(transport ? { transport } : {}),
    ...(tokenExpiresAt ? { expiresAt: tokenExpiresAt } : {}),
    ...(identity ? { identity } : {}),
  };
}

function validatedGitCredentialExpiry(provider: GitCredentialProvider, value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    throw new Error(`connection-credential provider (${provider}) returned an invalid expiresAt`);
  }
  return new Date(timestamp).toISOString();
}

const MAX_GIT_HTTP_BROKER_ROUTES = 256;
const MAX_GIT_HTTP_BROKER_URI_LENGTH = 4_096;

/** The minted broker routes on `origin`; anything unparsable is left for validation to refuse. */
function withGitBrokerOrigin(minted: GitCredentials, origin: string): GitCredentials {
  const transport = minted.transport;
  if (!transport || transport.kind !== "http_broker" || !Array.isArray(transport.repositories)) {
    return minted;
  }
  return {
    ...minted,
    transport: {
      ...transport,
      repositories: transport.repositories.map((route) => {
        if (!route || typeof route.brokerUri !== "string") return route;
        try {
          const url = new URL(route.brokerUri);
          if (url.username || url.password || url.search || url.hash) return route;
          return { ...route, brokerUri: `${origin}${url.pathname}` };
        } catch {
          return route;
        }
      }),
    },
  };
}

function validatedGitCredentialTransport(
  selection: GitCredentialSelection,
  minted: GitCredentials,
): GitCredentialTransport | undefined {
  const transport = minted.transport;
  if (!transport) return undefined;

  if (
    typeof transport !== "object" ||
    transport.kind !== "http_broker" ||
    !Array.isArray(transport.repositories)
  ) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned an invalid Git credential transport`,
    );
  }
  const requestedUris = new Set(selection.repositoryRefs.map((repository) => repository.uri));
  if (
    requestedUris.size === 0 ||
    requestedUris.size > MAX_GIT_HTTP_BROKER_ROUTES ||
    transport.repositories.length !== requestedUris.size
  ) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned an incomplete Git HTTP broker route set`,
    );
  }

  const echoedUris = new Set<string>();
  const brokerUris = new Set<string>();
  const repositories = transport.repositories.map((route) => {
    if (
      !route ||
      typeof route !== "object" ||
      typeof route.repositoryUri !== "string" ||
      typeof route.brokerUri !== "string"
    ) {
      throw new Error(
        `connection-credential provider (${selection.provider}) returned an invalid Git HTTP broker route`,
      );
    }
    if (!requestedUris.has(route.repositoryUri) || echoedUris.has(route.repositoryUri)) {
      throw new Error(
        `connection-credential provider (${selection.provider}) returned an unexpected Git HTTP broker repository`,
      );
    }
    echoedUris.add(route.repositoryUri);
    if (
      route.brokerUri.length === 0 ||
      route.brokerUri.length > MAX_GIT_HTTP_BROKER_URI_LENGTH ||
      route.brokerUri.trim() !== route.brokerUri
    ) {
      throw new Error(
        `connection-credential provider (${selection.provider}) returned an invalid Git HTTP broker URI`,
      );
    }
    let brokerUrl: URL;
    try {
      brokerUrl = new URL(route.brokerUri);
    } catch {
      throw new Error(
        `connection-credential provider (${selection.provider}) returned an invalid Git HTTP broker URI`,
      );
    }
    if (
      brokerUrl.protocol !== "https:" ||
      brokerUrl.username ||
      brokerUrl.password ||
      brokerUrl.search ||
      brokerUrl.hash ||
      brokerUris.has(brokerUrl.href) ||
      brokerUrl.href === route.repositoryUri
    ) {
      throw new Error(
        `connection-credential provider (${selection.provider}) returned an unsafe Git HTTP broker URI`,
      );
    }
    brokerUris.add(brokerUrl.href);
    return {
      repositoryUri: route.repositoryUri,
      brokerUri: brokerUrl.href,
    };
  });

  if ([...requestedUris].some((uri) => !echoedUris.has(uri))) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned an incomplete Git HTTP broker route set`,
    );
  }
  return { kind: "http_broker", repositories };
}

/**
 * A renewed credential must keep every broker route. Repositories closed on
 * either side are left out: whether the person's identity covers them may
 * change during a turn, and the turn keeps the routes it started with.
 */
export function assertGitCredentialRenewalTransportUnchanged(
  initial: GitCredentialBindingSeed,
  renewed: GitCredentialBindingSeed,
): void {
  if (!initial.transport && !renewed.transport) return;
  if (
    !initial.transport ||
    !renewed.transport ||
    initial.transport.kind !== renewed.transport.kind
  ) {
    throw new Error(
      `renewed ${initial.provider} credential changed transport for binding ${initial.credentialBindingId}`,
    );
  }
  const closed = new Set([
    ...(initial.closed?.repositoryUris ?? []),
    ...(renewed.closed?.repositoryUris ?? []),
  ]);
  const routeKeys = (transport: GitCredentialTransport) =>
    transport.repositories
      .filter((route) => !closed.has(route.repositoryUri))
      .map((route) => `${route.repositoryUri}\u0000${route.brokerUri}`)
      .sort();
  const initialRoutes = routeKeys(initial.transport);
  const renewedRoutes = routeKeys(renewed.transport);
  if (
    initialRoutes.length !== renewedRoutes.length ||
    initialRoutes.some((route, index) => route !== renewedRoutes[index])
  ) {
    throw new Error(
      `renewed ${initial.provider} credential changed Git HTTP broker routes for binding ${initial.credentialBindingId}`,
    );
  }
}

export type GitCredentialSelection = {
  provider: GitCredentialProvider;
  credentialBindingId: string;
  explicitCredentialBinding: boolean;
  requireBindingEcho: boolean;
  providerHost?: string;
  installationId: number;
  repositoryIds: number[];
  repositoryRefs: GitCredentialRepositoryRef[];
  personalGitHub: boolean;
};

function gitCredentialsRequestForSelection(
  scope: ConnectionScope,
  authority: GitCredentialAuthority,
  selection: GitCredentialSelection,
  purpose?: "token" | "identity",
): Parameters<NonNullable<ConnectionCredentialsPort["gitCredentials"]>>[0] {
  const legacy = {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    ...authority,
    ...(purpose ? { purpose } : {}),
    installationId: selection.installationId,
    repositoryIds: selection.repositoryIds,
  };
  const bindingEcho = selection.requireBindingEcho
    ? {
        credentialBindingId: selection.credentialBindingId,
        provider: selection.provider,
        ...(selection.providerHost ? { providerHost: selection.providerHost } : {}),
      }
    : {};
  if (selection.provider === "github") {
    return {
      ...legacy,
      ...bindingEcho,
      repositoryRefs: selection.repositoryRefs,
    };
  }
  return {
    ...legacy,
    ...bindingEcho,
    provider: selection.provider,
    repositoryRefs: selection.repositoryRefs,
  };
}

function requireGitCredentialAuthority(options: RunGitCredentialOptions): GitCredentialAuthority {
  if (!options.authority) {
    throw new Error("host git credential resolution requires immutable session turn authority");
  }
  return options.authority;
}

function assertGitCredentialBindingEcho(
  selection: GitCredentialSelection,
  request: Parameters<NonNullable<ConnectionCredentialsPort["gitCredentials"]>>[0],
  minted: GitCredentials,
): void {
  if (!selection.requireBindingEcho) return;
  if (minted.credentialBindingId !== request.credentialBindingId) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned the wrong credential binding`,
    );
  }
  if (minted.provider !== selection.provider) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned the wrong provider echo`,
    );
  }
  if (request.providerHost && minted.providerHost !== request.providerHost) {
    throw new Error(
      `connection-credential provider (${selection.provider}) returned the wrong provider host echo`,
    );
  }
}

/**
 * The GitHub App installation + repository ids a run's git-credential mint
 * would use for these resources, or null when no GitHub token would be minted.
 * Derived from gitCredentialSelections so workspace-authorization rechecks
 * cover exactly the ids that reach createGitHubAppInstallationToken —
 * including legacy string-typed installationId/repositoryId refs, which the
 * mint path coerces via positiveInteger.
 */
export function gitHubTokenMintSelections(
  resources: ResourceRef[],
): Array<{ installationId: number; repositoryIds: number[] }> {
  return gitCredentialSelections(resources)
    .filter(
      (candidate) =>
        candidate.provider === "github" &&
        candidate.installationId > 0 &&
        candidate.repositoryIds.length > 0,
    )
    .map(({ installationId, repositoryIds }) => ({
      installationId,
      repositoryIds,
    }));
}

/** Exact binding-aware selections used by authorization immediately before mint. */
export function gitHubTokenAuthorizationSelections(
  resources: ResourceRef[],
): GitHubTokenMintSelection[] {
  return gitCredentialSelections(resources)
    .filter(
      (candidate) =>
        candidate.provider === "github" &&
        candidate.installationId > 0 &&
        candidate.repositoryIds.length > 0,
    )
    .map(({ credentialBindingId, installationId, repositoryIds, repositoryRefs }) => ({
      credentialBindingId,
      installationId,
      repositoryIds,
      repositoryRefs,
    }));
}

/** @deprecated Use gitHubTokenMintSelections for multi-installation sessions. */
export function gitHubTokenMintSelection(
  resources: ResourceRef[],
): { installationId: number; repositoryIds: number[] } | null {
  const selections = gitHubTokenMintSelections(resources);
  if (selections.length > 1) {
    throw new Error("GitHub resources span multiple credential bindings");
  }
  return selections[0] ?? null;
}

export function gitCredentialSelections(resources: ResourceRef[]): GitCredentialSelection[] {
  // The repository-authority phase admits and freezes this selection, while the
  // personal Git broker owns immediately-before-use revalidation. Until that
  // consumer is active, never let a generic host/App callback substitute a token.
  const personalGitHubResources = new Set<ResourceRef>(
    personalGitHubRepositoryResources(resources),
  );
  const byBinding = new Map<string, GitCredentialSelection>();
  const remoteBindings = new Map<string, string>();
  const bindingProviders = new Map<string, GitCredentialProvider>();
  for (const resource of resources) {
    if (resource.kind !== "repository") {
      continue;
    }
    const personalGitHub = personalGitHubResources.has(resource);
    const provider = repositoryCredentialProvider(resource);
    if (!provider) {
      continue;
    }
    const installationId =
      provider === "github"
        ? (positiveInteger(resource.githubInstallationId ?? resource.installationId) ?? 0)
        : 0;
    const credentialBindingId = gitCredentialBindingIdForRepository(resource, provider)!;
    const bindingKey = `${provider}\u0000${credentialBindingId}`;
    const boundProvider = bindingProviders.get(credentialBindingId);
    if (boundProvider && boundProvider !== provider) {
      throw new Error(
        `credential binding ${credentialBindingId} is assigned to multiple Git providers`,
      );
    }
    bindingProviders.set(credentialBindingId, provider);
    const normalizedRemote = gitRemoteIdentity(resource.uri, provider);
    const claimedBinding = remoteBindings.get(normalizedRemote);
    if (claimedBinding && claimedBinding !== bindingKey) {
      throw new Error(
        `repository remote ${resource.uri} is claimed by multiple credential bindings`,
      );
    }
    remoteBindings.set(normalizedRemote, bindingKey);
    const entry = byBinding.get(bindingKey) ?? {
      provider,
      credentialBindingId,
      explicitCredentialBinding: Boolean(resource.credentialBindingId),
      requireBindingEcho: false,
      installationId: 0,
      repositoryIds: [],
      repositoryRefs: [],
      personalGitHub,
    };
    if (entry.personalGitHub !== personalGitHub) {
      throw new Error(
        `credential binding ${credentialBindingId} mixes personal and app GitHub repositories`,
      );
    }
    entry.explicitCredentialBinding ||= Boolean(resource.credentialBindingId);
    const ref = gitCredentialRepositoryRef(resource, provider);
    entry.repositoryRefs.push(ref);
    if (provider === "github") {
      const repositoryId = positiveInteger(resource.githubRepositoryId ?? resource.repositoryId);
      if (installationId && repositoryId) {
        if (entry.installationId > 0 && entry.installationId !== installationId) {
          throw new Error(
            `GitHub credential binding ${credentialBindingId} spans multiple installations`,
          );
        }
        entry.installationId = installationId;
        // The same repository may legitimately be attached more than once
        // (another ref or mount path), and sessions persisted before the
        // web picker reconciled manual and catalog rows can hold an exact
        // duplicate. One binding's token allowlist is the unique repository
        // set; every resource keeps its own ref and mount above, and the
        // GitHub token boundary still rejects duplicates from other callers.
        if (!entry.repositoryIds.includes(repositoryId)) {
          entry.repositoryIds.push(repositoryId);
        }
      }
    }
    byBinding.set(bindingKey, entry);
  }
  const selections = [...byBinding.values()];
  const providerCounts = new Map<GitCredentialProvider, number>();
  for (const selection of selections) {
    providerCounts.set(selection.provider, (providerCounts.get(selection.provider) ?? 0) + 1);
    const hosts = new Set(
      selection.repositoryRefs.map((ref) => normalizedGitHost(ref.uri)).filter(Boolean),
    );
    const [providerHost] = hosts;
    if (hosts.size === 1 && providerHost) selection.providerHost = providerHost;
  }
  for (const selection of selections) {
    selection.requireBindingEcho =
      selection.explicitCredentialBinding || (providerCounts.get(selection.provider) ?? 0) > 1;
  }
  return selections;
}

function credentialsForSelection(
  options: RunGitCredentialOptions,
  selection: GitCredentialSelection,
): ConnectionCredentialsPort["gitCredentials"] | undefined {
  return selection.personalGitHub ? options.personalGitHubCredentials : options.gitCredentials;
}

function assertPersonalGitHubConsumerAvailable(
  selection: GitCredentialSelection,
  resolver: ConnectionCredentialsPort["gitCredentials"] | undefined,
  scope: ConnectionScope | undefined,
): void {
  if (selection.personalGitHub && (!resolver || !scope)) {
    throw new PersonalGitHubUnavailableError(
      "personal GitHub Git broker is unavailable for this managed sandbox turn",
    );
  }
}

/**
 * The commit identity one binding's repositories use.
 *
 * - A personal GitHub repository commits as the person: the identity the
 *   personal Git broker returns (`<id>+<login>@users.noreply.github.com`). A
 *   deployment-configured identity never overrides it; that is the point of
 *   working through the person's own account.
 * - A GitHub App (or host-brokered) repository keeps today's precedence: a
 *   deployment-configured identity (OPENGENI_GIT_*) wins, otherwise the
 *   host-provided identity, else the GitHub App bot identity. A partial
 *   deployment identity fills its missing half from that fallback. It is always
 *   written into the repository's own config, so the repository does not
 *   depend on what the box's pinned env happens to carry.
 */
export function repositoryCommitIdentity(
  settings: Settings,
  selection: Pick<GitCredentialSelection, "provider" | "personalGitHub">,
  providedIdentity: GitCommitIdentity | null,
): GitCommitIdentity | null {
  const usable = (identity: GitCommitIdentity | null | undefined): GitCommitIdentity | null =>
    identity && identity.name.trim() && identity.email.trim()
      ? { name: identity.name.trim(), email: identity.email.trim() }
      : null;
  if (selection.personalGitHub) {
    return usable(providedIdentity);
  }
  const fallback =
    usable(providedIdentity) ??
    (selection.provider === "github" ? usable(githubAppBotIdentity(settings)) : null);
  const deployment = collectGitIdentityEnvironment(settings);
  if (deployment.GIT_AUTHOR_NAME || deployment.GIT_AUTHOR_EMAIL) {
    const author = usable({
      name: deployment.GIT_AUTHOR_NAME ?? fallback?.name ?? "",
      email: deployment.GIT_AUTHOR_EMAIL ?? fallback?.email ?? "",
    });
    if (!author) return null;
    const committer = usable({
      name: deployment.GIT_COMMITTER_NAME ?? author.name,
      email: deployment.GIT_COMMITTER_EMAIL ?? author.email,
    });
    return committer && (committer.name !== author.name || committer.email !== author.email)
      ? { ...author, committer }
      : author;
  }
  return fallback;
}

function normalizedGitHost(uri: string): string {
  try {
    return new URL(uri).host.toLowerCase();
  } catch {
    return "";
  }
}

function repositoryCredentialProvider(
  resource: Extract<ResourceRef, { kind: "repository" }>,
): GitCredentialProvider | null {
  return gitCredentialProviderForRepository(resource);
}

function gitCredentialRepositoryRef(
  resource: Extract<ResourceRef, { kind: "repository" }>,
  provider: GitCredentialProvider,
): GitCredentialRepositoryRef {
  return {
    provider,
    ...(resource.credentialBindingId ? { credentialBindingId: resource.credentialBindingId } : {}),
    ...(resource.access ? { access: resource.access } : {}),
    uri: resource.uri,
    ref: resource.ref,
    ...(resource.expectedCommitSha ? { expectedCommitSha: resource.expectedCommitSha } : {}),
    ...(resource.repositoryId !== undefined
      ? { repositoryId: resource.repositoryId }
      : resource.githubRepositoryId !== undefined
        ? { repositoryId: resource.githubRepositoryId }
        : {}),
    ...(resource.installationId !== undefined
      ? { installationId: resource.installationId }
      : resource.githubInstallationId !== undefined
        ? { installationId: resource.githubInstallationId }
        : {}),
    ...(resource.projectId !== undefined ? { projectId: resource.projectId } : {}),
    ...(resource.connectionId ? { connectionId: resource.connectionId } : {}),
  };
}

function positiveInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  return null;
}
