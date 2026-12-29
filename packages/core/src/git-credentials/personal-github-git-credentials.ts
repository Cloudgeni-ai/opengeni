import type { Settings } from "@opengeni/config";
import {
  type ConnectionCredentialsPort,
  type GitCredentialRepositoryRef,
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  type McpPersonalConnectionDelegation,
} from "@opengeni/contracts";
import type { ConnectionUseDenialReason } from "@opengeni/contracts/connection-authority";
import {
  isPersonalGitHubConnection,
  PersonalGitHubConnectionMetadata,
  personalGitHubTokenScopesAccepted,
} from "@opengeni/contracts/personal-github";
import { personalGitHubRepositoryAuthority } from "../domain/personal-github-repository-access";
import {
  getConnectionMetadata,
  getPersonalGitHubRepositorySelectionState,
  getSessionAuthorityProjection,
  getSessionTurnForAttempt,
  resolveAcceptedConnectionUse,
  type Database,
} from "@opengeni/db";
import {
  PERSONAL_GITHUB_GIT_BROKER_TOKEN_TTL_SECONDS,
  personalGitHubGitBrokerRouteId,
  sealPersonalGitHubGitBrokerClaims,
  sealPersonalGitHubGatewayProxyPass,
  type PersonalGitHubGitBrokerClaims,
  type PersonalGitHubGitBrokerRepositoryClaim,
} from "@opengeni/github";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { PersonalGitHubUnavailableError } from "./personal-github-unavailable";

const PERSONAL_GITHUB_SERVER_ID = "github:personal";

/**
 * Seals the gh proxy's own pass for a command pass (same claims and lifetime,
 * a renewable proxy nonce), or null when this deployment can't: the proxy then
 * uses the command's pass, which isn't renewed.
 */
export function personalGitHubGatewayProxyPass(
  settings: Settings,
): (pass: string) => string | null {
  const secret = settings.integrationsStateSecret?.trim();
  if (!settings.githubPersonalOauthEnabled || !secret) return () => null;
  return (pass) => sealPersonalGitHubGatewayProxyPass(secret, pass);
}

/**
 * Denials that mean the person's access is gone. The others (a lost attempt, a
 * changed snapshot, an identity that doesn't match) are errors.
 */
const ACCESS_GONE_REASONS: ReadonlySet<ConnectionUseDenialReason> = new Set([
  // The connection had already lapsed when the turn was accepted, so the turn
  // carries the selection without authority for it.
  "accepted_attempt_authority_required",
  "accepted_account_binding_required",
  // The chat's access changed (for example it became private) after the
  // selection was accepted. A lost attempt is session_identity_changed.
  "session_authority_epoch_changed",
  "workspace_access_inactive",
  "connection_missing",
  "connection_generation_changed",
  "connection_status_inactive",
  "connection_owner_changed",
  "owner_membership_inactive",
  "authority_missing",
  "authority_generation_changed",
  "authority_status_inactive",
  "grant_missing",
  "grant_generation_changed",
  "grant_status_inactive",
  "grant_expired",
  "grant_already_consumed",
]);

/**
 * Build the standalone personal-GitHub credential consumer. It returns only an
 * Opengeni broker bearer: the broad provider OAuth token remains encrypted in
 * the API/database process and never crosses into a sandbox or worker result.
 */
export function buildPersonalGitHubGitCredentials(
  db: Database,
  settings: Settings,
): NonNullable<ConnectionCredentialsPort["gitCredentials"]> | null {
  if (!settings.githubPersonalOauthEnabled) return null;
  const secret = settings.integrationsStateSecret?.trim();
  const publicOrigin = personalGitBrokerOrigin(settings);
  if (!secret || !publicOrigin) {
    throw new Error("personal GitHub Git broker configuration is unavailable");
  }

  return async (request) => {
    if (request.provider && request.provider !== "github") {
      throw new Error("personal GitHub Git broker accepts only GitHub repositories");
    }
    if (!request.credentialBindingId || !request.repositoryRefs?.length) {
      throw new Error("personal GitHub Git broker requires one exact credential binding");
    }
    const turn = await getSessionTurnForAttempt(
      db,
      request.workspaceId,
      request.sessionId,
      request.attemptId,
    );
    const session = await getSessionAuthorityProjection(db, request.workspaceId, request.sessionId);
    if (
      !turn ||
      !session ||
      turn.id !== request.turnId ||
      turn.executionGeneration !== request.executionGeneration ||
      !isDeepStrictEqual(turn.initiator, request.initiator) ||
      !isDeepStrictEqual(
        contextWithoutLimit(turn.initiatorContext),
        contextWithoutLimit(request.initiatorContext),
      ) ||
      session.rootSessionId !== request.rootSessionId
    ) {
      throw new Error("personal GitHub Git credential authority is no longer current");
    }
    const delegation = exactPersonalGitHubDelegation(
      turn.personalConnectionDelegations,
      request.credentialBindingId,
    );
    const snapshot = delegation.personalGitHubRepositorySelection!;
    const repositories = acceptedRequestedRepositories(
      request.repositoryRefs,
      snapshot.credentialBindingId,
      snapshot.repositories,
    );

    const resolution = await resolveAcceptedConnectionUse(db, {
      accountId: request.accountId,
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      turnId: request.turnId,
      attemptId: request.attemptId,
      executionGeneration: request.executionGeneration,
      physicalRequestId: randomUUID(),
      usePhase: "credential_resolution",
      serverId: PERSONAL_GITHUB_SERVER_ID,
      connectionId: delegation.connectionId,
      providerDomain: "github.com",
      connectionKind: "oauth2",
      subjectScope: "subject",
      ownerSubjectId: delegation.ownerSubjectId,
    });
    if (resolution.status !== "authorized") {
      const message = "personal GitHub Git connection authority is no longer current";
      throw ACCESS_GONE_REASONS.has(resolution.reason)
        ? new PersonalGitHubUnavailableError(`${message}: ${resolution.reason}`)
        : new Error(message);
    }
    if (
      resolution.originWorkspaceId !== delegation.originWorkspaceId ||
      resolution.attribution.connectionId !== delegation.connectionId ||
      resolution.attribution.connectionGeneration !== snapshot.connectionAuthorityGeneration ||
      resolution.attribution.ownerSubjectId !== delegation.ownerSubjectId
    ) {
      throw new Error("personal GitHub Git connection authority is no longer current");
    }

    const connection = await getConnectionMetadata(
      db,
      delegation.originWorkspaceId!,
      delegation.connectionId,
      delegation.ownerSubjectId,
    );
    if (
      !connection ||
      connection.accountId !== request.accountId ||
      connection.workspaceId !== delegation.originWorkspaceId ||
      connection.subjectId !== delegation.ownerSubjectId ||
      connection.status !== "active" ||
      // connections.version is credential-refresh CAS, not use authority.
      // resolveAcceptedConnectionUse above fences the independent common
      // connection-authority generation carried by the accepted snapshot.
      !personalGitHubTokenScopesAccepted(connection.grantedScopes) ||
      !isPersonalGitHubConnection(connection)
    ) {
      throw new PersonalGitHubUnavailableError("personal GitHub Git connection is unavailable");
    }
    const metadata = PersonalGitHubConnectionMetadata.parse(connection.metadata);
    const currentSelection = await getPersonalGitHubRepositorySelectionState(db, {
      accountId: request.accountId,
      originWorkspaceId: delegation.originWorkspaceId!,
      subjectId: delegation.ownerSubjectId,
      connectionId: delegation.connectionId,
    });
    if (
      !currentSelection ||
      currentSelection.credentialBindingId !== snapshot.credentialBindingId ||
      currentSelection.credentialBindingId !== metadata.credentialBindingId
    ) {
      throw new PersonalGitHubUnavailableError("personal GitHub repository authority changed");
    }
    // The shared Your GitHub allowlist decision (All my repositories or the
    // saved list). The Git broker also asks GitHub on every Git request.
    const refusedUris: string[] = [];
    for (const repository of repositories) {
      const decision = personalGitHubRepositoryAuthority({
        current: currentSelection,
        metadata,
        accepted: snapshot,
        repository: { repositoryId: repository.repositoryId, fullName: repository.fullName },
        access: repository.access,
      });
      if (
        !decision.allowed ||
        (decision.mode === "selected" &&
          (decision.selected.fullName !== repository.fullName ||
            decision.selected.canonicalUrl !== repository.canonicalUrl ||
            decision.selected.selectionGeneration !== repository.selectionGeneration))
      ) {
        refusedUris.push(repository.canonicalUrl);
      }
    }
    if (refusedUris.length > 0) {
      throw new PersonalGitHubUnavailableError(
        "personal GitHub repository authority changed",
        refusedUris,
      );
    }

    const identity = {
      name: metadata.githubLogin,
      email: `${metadata.githubUserId}+${metadata.githubLogin}@users.noreply.github.com`,
    };
    if (request.purpose === "identity") {
      return {
        workspaceId: request.workspaceId,
        credentialBindingId: request.credentialBindingId,
        provider: "github",
        providerHost: "github.com",
        identity,
      };
    }

    const now = Math.floor(Date.now() / 1_000);
    const baseClaims = {
      version: 1 as const,
      accountId: request.accountId,
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      rootSessionId: request.rootSessionId,
      turnId: request.turnId,
      attemptId: request.attemptId,
      executionGeneration: request.executionGeneration,
      originWorkspaceId: delegation.originWorkspaceId!,
      connectionId: delegation.connectionId,
      connectionAuthorityGeneration: snapshot.connectionAuthorityGeneration,
      ownerSubjectId: delegation.ownerSubjectId,
      credentialBindingId: snapshot.credentialBindingId,
      selectionGeneration: snapshot.selectionGeneration,
    };
    const repositoryClaims: PersonalGitHubGitBrokerRepositoryClaim[] = repositories.map(
      (repository) => ({
        ...repository,
        routeId: personalGitHubGitBrokerRouteId(secret, {
          ...baseClaims,
          repository,
        }),
      }),
    );
    const claims: PersonalGitHubGitBrokerClaims = {
      ...baseClaims,
      nonce: randomBytes(24).toString("base64url"),
      issuedAt: now,
      expiresAt: now + PERSONAL_GITHUB_GIT_BROKER_TOKEN_TTL_SECONDS,
    };
    return {
      token: sealPersonalGitHubGitBrokerClaims(secret, claims),
      expiresAt: new Date(claims.expiresAt * 1_000).toISOString(),
      workspaceId: request.workspaceId,
      credentialBindingId: request.credentialBindingId,
      provider: "github",
      providerHost: "github.com",
      identity,
      transport: {
        kind: "http_broker",
        repositories: repositoryClaims.map((repository) => ({
          repositoryUri: repository.canonicalUrl,
          brokerUri: `${publicOrigin}/v1/git/personal/${repository.routeId}`,
        })),
      },
    };
  };
}

let cachedDockerBridgeGateway: string | null | undefined;

function dockerBridgeGateway(): string | null {
  if (cachedDockerBridgeGateway !== undefined) return cachedDockerBridgeGateway;
  try {
    const value = execFileSync(
      "docker",
      ["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"],
      { encoding: "utf8", timeout: 2_000, maxBuffer: 16 * 1024 },
    ).trim();
    cachedDockerBridgeGateway = isIP(value) ? value : null;
  } catch {
    cachedDockerBridgeGateway = null;
  }
  return cachedDockerBridgeGateway;
}

export function personalGitBrokerOrigin(settings: Settings): string | null {
  const value =
    settings.opengeniMcpUrl ??
    (settings.sandboxBackend === "docker"
      ? `http://host.docker.internal:${settings.apiPort}`
      : settings.sandboxBackend === "local" || settings.sandboxBackend === "none"
        ? `http://127.0.0.1:${settings.apiPort}`
        : settings.publicBaseUrl);
  if (!value) return null;
  const url = new URL(value);
  if (
    settings.sandboxBackend === "docker" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  ) {
    url.hostname = dockerBridgeGateway() ?? "host.docker.internal";
  }
  const dockerPrivateOrigin =
    settings.sandboxBackend === "docker" &&
    (url.hostname === "host.docker.internal" ||
      url.hostname === cachedDockerBridgeGateway ||
      /^[a-z][a-z0-9-]{0,62}$/iu.test(url.hostname));
  // The `local` and `test` environments accept any origin, which covers the
  // local launcher's Linux Docker sandbox route on the Compose network gateway.
  const privateExecutionOrigin =
    (url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "localhost" || dockerPrivateOrigin)) ||
    ["local", "test"].includes(settings.environment);
  if (
    (url.protocol !== "https:" && !privateExecutionOrigin) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  url.pathname = "/";
  return url.origin;
}

/**
 * A limited credential answering a running turn adds its limit to the turn's
 * context. Which accounts the turn may use doesn't change with it.
 */
function contextWithoutLimit(
  context: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const { [LIMITED_CREDENTIAL_CONTEXT_KEY]: _limited, ...own } = context ?? {};
  return own;
}

function exactPersonalGitHubDelegation(
  delegations: McpPersonalConnectionDelegation[],
  credentialBindingId: string,
): McpPersonalConnectionDelegation {
  const matches = delegations.filter(
    (delegation) =>
      delegation.serverId === PERSONAL_GITHUB_SERVER_ID &&
      delegation.connectionType === "github_personal" &&
      delegation.personalGitHubRepositorySelection?.credentialBindingId === credentialBindingId,
  );
  const delegation = matches[0];
  if (!delegation) {
    throw new PersonalGitHubUnavailableError("personal GitHub Git delegation is unavailable");
  }
  if (
    matches.length !== 1 ||
    delegation.providerDomain !== "github.com" ||
    delegation.kind !== "oauth2" ||
    !delegation.originWorkspaceId ||
    !delegation.personalGitHubRepositorySelection
  ) {
    throw new Error("personal GitHub Git delegation is invalid");
  }
  return delegation;
}

/**
 * The requested repositories, each exactly as the turn accepted it. A request
 * may name fewer than the accepted set: a repository removed from the chat
 * since the turn started is left out, and the others keep working (the
 * broker also checks live chat membership on every Git request). A request
 * beyond the accepted set is refused with every repository it isn't accepted
 * for, so the caller can ask again for the others.
 */
export function acceptedRequestedRepositories(
  refs: GitCredentialRepositoryRef[],
  credentialBindingId: string,
  snapshots: NonNullable<
    McpPersonalConnectionDelegation["personalGitHubRepositorySelection"]
  >["repositories"],
): Array<Omit<PersonalGitHubGitBrokerRepositoryClaim, "routeId">> {
  if (refs.length === 0) {
    throw new PersonalGitHubUnavailableError(
      "personal GitHub Git request does not match the accepted repository set",
    );
  }
  const byCanonicalUrl = new Map(
    snapshots.map((repository) => [repository.canonicalUrl, repository]),
  );
  const seen = new Set<string>();
  const refusedUris = new Set<string>();
  const accepted = refs.flatMap((ref) => {
    const snapshot = byCanonicalUrl.get(ref.uri);
    if (
      !snapshot ||
      seen.has(ref.uri) ||
      ref.provider !== "github" ||
      ref.credentialBindingId !== credentialBindingId ||
      ref.connectionId !== undefined ||
      ref.installationId !== undefined ||
      String(ref.repositoryId) !== snapshot.repositoryId ||
      ref.ref !== snapshot.ref ||
      ref.access !== snapshot.access
    ) {
      refusedUris.add(ref.uri);
      return [];
    }
    seen.add(ref.uri);
    return [snapshot];
  });
  if (refusedUris.size > 0) {
    throw new PersonalGitHubUnavailableError(
      "personal GitHub Git request exceeds the accepted repository authority",
      [...refusedUris],
    );
  }
  return accepted;
}
