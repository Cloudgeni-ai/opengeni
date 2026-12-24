import type { Settings } from "@opengeni/config";
import {
  type ConnectionOwnership,
  type OAuthStartRequest,
  OAuthStartResponse,
} from "@opengeni/contracts";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import { requireEnvironmentEncryption } from "@opengeni/core";
import {
  encryptEnvironmentValue,
  getConnectionMetadata,
  getGlobalCatalogOAuthProfile,
} from "@opengeni/db";
import { withOrganizationIntegrationAcquisition } from "@opengeni/db/organization-integration-policy";
import { createSignedState } from "@opengeni/github";
import { isLocalTestEnvironment } from "@opengeni/network";
import type { Observability } from "@opengeni/observability";
import { HTTPException } from "hono/http-exception";
import {
  assertConnectionOwnershipAllowedForPrincipal,
  connectOwnerStateFields,
} from "../../connection-ownership";
import { observeOAuthStart } from "../../integration-connect-metrics";
import { nangoIntegrationForConnectTarget, startNangoConnect } from "../nango-connect";
import {
  DEFAULT_OAUTH_PROFILE,
  type OAuthProviderProfile,
  OFFICIAL_DRIVE_MCP_URL,
  builtInOAuthProfileFor,
  catalogMcpUrlKey,
  defaultOwnershipFor,
  deploymentManagedClientFor,
  oauthProfileFromCatalog,
  stableAccountSubjectKeyFor,
} from "../oauth-profiles";
import { safeReturnPath } from "../oauth-return-path";
import {
  oauthStateTtlMs,
  referenceOAuthState,
  requireIntegrationsStateSecret,
} from "../oauth-state-reference";
import { canonicalProviderDomain } from "../provider-domain";
import { advertisedOidc, profileIdentifiesAccounts } from "./account-identity";
import { authorizeParamsFor, buildAuthorizationUrl, randomPkceVerifier } from "./authorize-url";
import {
  isConfidentialOAuthClient,
  mcpResourceParameterSupported,
  registerOAuthClient,
} from "./client-registration";
import {
  assertDiscoveredAuthorizationServer,
  assertGoogleMcpSetupEnabled,
  discoverFixedAuthorizationServerOAuth,
  discoverMcpOAuth,
  discoverProviderOAuth,
} from "./discovery";
import { canonicalMcpResource } from "./endpoints";
import {
  assertDuplicatedBuiltInIntegrationAllowed,
  mcpOAuthReconnectConnection,
  ownLoginMovedTo,
  ownershipForConnection,
} from "./reconnect";
import { chooseProfileAuthorizeScopes, stepUpScopesFor } from "./scopes";
import {
  OAUTH_START_DEADLINE_MS,
  OAuthStartDeadline,
  OAuthStartStageError,
  oauthPublicErrorFields,
  oauthStartApiError,
  oauthStartFailureReason,
} from "./start-deadline";
import { exactExternalReturnUrl, integrationBaseUrl, workspaceIntegrationsPath } from "./state";
import {
  type OAuthClientDeps,
  type OAuthStartContext,
  assertProfileOwnership,
  stringArray,
  uniqueStrings,
} from "./types";

export async function startMcpOAuth(
  deps: OAuthClientDeps,
  context: OAuthStartContext,
): Promise<OAuthStartResponse> {
  const startTarget = canonicalMcpResource(context.payload.mcpUrl ?? context.payload.resource);
  // The integration backend switch: a Nango-backed integration signs in
  // through Nango Connect on the same card (docs/nango.md).
  const nangoIntegration = await nangoIntegrationForConnectTarget(deps, startTarget);
  if (nangoIntegration) return await startNangoConnect(deps, context, nangoIntegration);
  if (
    context.integrationKey === "google-drive" &&
    (startTarget !== OFFICIAL_DRIVE_MCP_URL || context.payload.ownership !== "personal")
  ) {
    throw new HTTPException(422, {
      message: "Google Drive setup requires its exact MCP endpoint and personal ownership",
    });
  }
  assertGoogleMcpSetupEnabled(
    deps.settings,
    builtInOAuthProfileFor({ mcpUrl: startTarget }) ?? DEFAULT_OAUTH_PROFILE,
  );
  await assertDuplicatedBuiltInIntegrationAllowed(
    deps.db,
    context,
    startTarget,
    context.integrationKey,
  );
  await withOrganizationIntegrationAcquisition(
    deps.db,
    context,
    [context.integrationKey ?? "custom:mcp"],
    async () => {},
  );
  const deadline = new OAuthStartDeadline(deps.oauthStartDeadlineMs ?? OAUTH_START_DEADLINE_MS);
  try {
    const started = await startMcpOAuthWithinDeadline(deps, context, deadline);
    observeOAuthStart(deps.observability, { flow: "mcp_oauth", outcome: "success" });
    return started;
  } catch (error) {
    const staged =
      error instanceof OAuthStartStageError
        ? error
        : new OAuthStartStageError("connection_lookup", oauthStartFailureReason(error), error);
    logOAuthStartFailure(deps.observability, staged);
    observeOAuthStart(deps.observability, {
      flow: "mcp_oauth",
      outcome: "failure",
      stage: staged.stage,
      reason: staged.reason,
    });
    throw oauthStartApiError(staged);
  } finally {
    deadline.dispose();
  }
}

async function startMcpOAuthWithinDeadline(
  deps: OAuthClientDeps,
  context: OAuthStartContext,
  deadline: OAuthStartDeadline,
): Promise<OAuthStartResponse> {
  const { db, settings } = deps;
  const externalContinuation = context.externalContinuation
    ? ExternalActorContinuation.parse(context.externalContinuation)
    : undefined;
  const returnUrl =
    context.payload.returnUrl !== undefined
      ? exactExternalReturnUrl(context.payload.returnUrl)
      : undefined;
  if (
    (externalContinuation && !returnUrl) ||
    (returnUrl && !externalContinuation && !context.connectAttemptId)
  )
    throw new HTTPException(422, {
      message: "external MCP OAuth requires verified actor authority and a host returnUrl",
    });
  if (
    externalContinuation &&
    (externalContinuation.actor.accountId !== context.accountId ||
      externalContinuation.actor.effectiveSubjectId !== context.subjectId)
  )
    throw new HTTPException(403, { message: "external OAuth actor mismatch" });
  const mcpUrl = canonicalMcpResource(context.payload.mcpUrl ?? context.payload.resource);
  const urlProfile = builtInOAuthProfileFor({ mcpUrl });
  // Reconnect names its exact account. Read it first: its own provider domain,
  // not the caller's hint, decides which account is signed in to again.
  const reconnecting = Boolean(context.payload.connectionId) && context.payload.newAccount !== true;
  const reconnectRow = reconnecting
    ? await deadline.run("connection_lookup", async () =>
        getConnectionMetadata(
          db,
          context.workspaceId,
          context.payload.connectionId!,
          context.subjectId,
        ),
      )
    : null;
  const existing = mcpOAuthReconnectConnection(reconnectRow, {
    mcpUrl,
    subjectId: context.subjectId,
    requestedOwnership: context.payload.ownership,
    profileProviderDomain: urlProfile?.canonicalProviderDomain,
  });
  // An admin may have moved the connector since this person signed in: their
  // login for it is renewed at the new address instead of starting over.
  const movedLogin =
    existing || (context.payload.ownership ?? "personal") !== "personal" || urlProfile
      ? null
      : await deadline.run("connection_lookup", async () =>
          ownLoginMovedTo(db, {
            accountId: context.accountId,
            workspaceId: context.workspaceId,
            subjectId: context.subjectId,
            mcpUrl,
            connectionId: reconnecting ? context.payload.connectionId : undefined,
          }),
        );
  if (context.payload.connectionId && !existing && !(reconnecting && movedLogin)) {
    throw new HTTPException(404, { message: "connection not found" });
  }
  // A per-customer endpoint profile names each environment by its own host.
  const providerDomain =
    urlProfile?.canonicalProviderDomain ??
    existing?.providerDomain ??
    canonicalProviderDomain(
      (urlProfile?.match.mcpUrl ? undefined : context.payload.providerDomain) ??
        new URL(mcpUrl).hostname,
    );
  const builtInProfile = urlProfile ?? builtInOAuthProfileFor({ mcpUrl, providerDomain });
  const profile =
    builtInProfile ??
    (await deadline.run("connection_lookup", async () => {
      const raw = await getGlobalCatalogOAuthProfile(
        db,
        context.workspaceId,
        catalogMcpUrlKey(mcpUrl),
      );
      return raw === null ? null : oauthProfileFromCatalog(mcpUrl, raw);
    })) ??
    DEFAULT_OAUTH_PROFILE;
  assertOAuthStartProfile(settings, context.payload, mcpUrl, profile);
  // Catalog defaults are setup preferences; an explicit ownership always wins.
  const requestedOwnership: ConnectionOwnership =
    context.payload.ownership ??
    (reconnecting && movedLogin ? "personal" : defaultOwnershipFor(profile));
  assertProfileOwnership(profile, requestedOwnership);
  const returnPath = safeReturnPath(
    context.payload.returnPath ?? workspaceIntegrationsPath(context.workspaceId),
  );
  const baseUrl = integrationBaseUrl(settings.publicBaseUrl, context.requestUrl);
  const redirectUri = `${baseUrl}/v1/integrations/oauth/callback`;
  const metadataUrl = `${baseUrl}/v1/integrations/oauth/client-metadata.json`;
  const ownership = existing
    ? ownershipForConnection(existing.subjectId, context.subjectId)
    : requestedOwnership;
  assertProfileOwnership(profile, ownership);
  // Only a managed human can own a personal Connection: personal-authority
  // execution resolves through a delegation snapshot frozen on a human's causal
  // turn, and migration 0256 can mint the `user` authority scope only for a
  // subject that holds an active organization membership. An explicit personal
  // choice is never silently downgraded to workspace ownership.
  assertConnectionOwnershipAllowedForPrincipal(ownership, context.personalOwnershipAllowed);

  const discovery = profile.providerOAuthDiscovery
    ? await discoverProviderOAuth(mcpUrl, settings, deadline, profile)
    : profile.fixedAuthorizationServer
      ? await discoverFixedAuthorizationServerOAuth(mcpUrl, settings, deadline, profile)
      : await discoverMcpOAuth(mcpUrl, settings, deadline);
  assertDiscoveredAuthorizationServer(settings, discovery.as, profile, providerDomain);
  const resource = discovery.resource;
  const verifier = randomPkceVerifier();
  // Generic OpenID Connect identity: only where nothing else identifies the
  // account and the authorization server itself advertises OpenID Connect.
  const oidc =
    profile.requestedScopes || profileIdentifiesAccounts(profile, mcpUrl)
      ? null
      : await advertisedOidc(discovery.as, settings, deadline.signal);
  // A profile's exact scope override wins outright: the reviewed connector
  // never lets a caller widen the capability contract. An incremental profile
  // adds access only when reconnecting an existing account.
  const baseScopes = chooseProfileAuthorizeScopes(profile, {
    requested: context.payload.requestedScopes,
    challenged: discovery.challenge.scope,
    supported: discovery.prm.scopesSupported,
    authorizationServerScopesSupported: stringArray(discovery.as.raw.scopes_supported),
    ...(existing ? { reconnectGrantedScopes: existing.grantedScopes } : {}),
  });
  // Asking for "openid" (and "email") lets the server name the account. An empty
  // scope request is left alone: on some servers it means every default scope.
  // A service with a stable account ID asks for "openid" so its token reports
  // that ID (see stableAccountSubjectKeyFor).
  const authorizeScopes =
    oidc && baseScopes.length
      ? uniqueStrings([...baseScopes, ...oidc.scopes])
      : stableAccountSubjectKeyFor(mcpUrl) && baseScopes.length
        ? uniqueStrings([...baseScopes, "openid"])
        : baseScopes;
  const oidcNonce = authorizeScopes.includes("openid") && oidc ? randomPkceVerifier() : undefined;
  const client = await deadline.run("client_registration", (signal) =>
    registerOAuthClient(
      db,
      settings,
      discovery.as,
      metadataUrl,
      redirectUri,
      authorizeScopes,
      context.payload.oauthClient,
      profile,
      signal,
      context,
    ),
  );
  const resourceParameterSupported = mcpResourceParameterSupported(discovery.mode, profile, client);
  if (
    profile.confidentialClientRequired &&
    (!isConfidentialOAuthClient(client) ||
      !discovery.as.tokenEndpointAuthMethodsSupported.includes(client.tokenEndpointAuthMethod))
  ) {
    throw new OAuthStartStageError(
      "client_registration",
      "configuration_missing",
      new HTTPException(503, {
        message:
          "Google connector OAuth requires a registered Google Web application client with a secret and supported token authentication",
      }),
    );
  }
  const key = requireEnvironmentEncryption(settings);
  const fullState = createSignedState(requireIntegrationsStateSecret(settings), {
    ...(context.integrationKey ? { integrationKey: context.integrationKey } : {}),
    ...(context.connectAttemptId ? { connectAttemptId: context.connectAttemptId } : {}),
    // Signed record that a live principal was checked; the callback has no
    // principal of its own and enforces exactly this decision.
    ...connectOwnerStateFields(context, context.personalOwnershipAllowed),
    ownership,
    ...context.browserBinding,
    ...(externalContinuation
      ? {
          encryptedExternalContinuation: encryptEnvironmentValue(
            requireEnvironmentEncryption(settings),
            JSON.stringify(externalContinuation),
          ),
        }
      : {}),
    ...(returnUrl ? { returnUrl } : {}),
    providerDomain,
    mcpUrl,
    resource,
    requestedScopes: profile.requestedScopes
      ? [...profile.requestedScopes]
      : uniqueStrings(context.payload.requestedScopes ?? []),
    authorizeScopes,
    ...stepUpScopesFor(context.payload.requestedScopes, existing?.grantedScopes, authorizeScopes),
    encryptedPkceVerifier: encryptEnvironmentValue(key, verifier),
    clientId: client.clientId,
    tokenEndpoint: discovery.as.tokenEndpoint,
    authorizationServer: client.authorizationServer,
    issuer: client.issuer,
    discoveryMode: discovery.mode,
    discoveryMetadataSha256: discovery.provenance.metadataSha256,
    ...(discovery.provenance.protectedResourceMetadataUrl
      ? {
          protectedResourceMetadataUrl: discovery.provenance.protectedResourceMetadataUrl,
        }
      : {}),
    authorizationServerMetadataUrl: discovery.provenance.authorizationServerMetadataUrl,
    // A fixed authorization server's access token is for the resource, not
    // the identity provider's userinfo endpoint: identity comes from the
    // signed id_token alone.
    ...(oidc?.endpoints
      ? profile.fixedAuthorizationServer
        ? oidc.endpoints.oidcJwksUri
          ? { oidcJwksUri: oidc.endpoints.oidcJwksUri }
          : {}
        : oidc.endpoints
      : {}),
    ...(oidcNonce ? { oidcNonce } : {}),
    clientRegistrationMethod: client.method,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    resourceParameterSupported,
    ...(client.method === "manual" && client.clientSecret
      ? {
          encryptedClientSecret: encryptEnvironmentValue(key, client.clientSecret),
        }
      : {}),
    returnPath,
    // Only a person's own sign-in (a browser-proven start) names a capability
    // for the callback to turn on: the callback acts with that person's grant,
    // which a narrower token or API key that started it never held.
    ...(context.payload.capabilityId &&
    context.browserBinding.browserProof !== "none" &&
    !externalContinuation &&
    !context.connectAttemptId
      ? { capabilityId: context.payload.capabilityId }
      : {}),
    ...(existing
      ? { connectionId: existing.id, connectionVersion: existing.version }
      : movedLogin && ownership === "personal"
        ? {
            connectionId: movedLogin.id,
            connectionVersion: movedLogin.version,
            connectorMoved: true,
          }
        : {}),
  });
  const expiresAt = new Date(Date.now() + oauthStateTtlMs);
  // Only a short signed reference leaves; the full state waits encrypted at rest.
  const state = await deadline.run("state_persist", async () =>
    referenceOAuthState(db, settings, {
      flow: "mcp",
      state: fullState,
      accountId: context.accountId,
      workspaceId: context.workspaceId,
      subjectId: context.subjectId,
      connectAttemptId: context.connectAttemptId,
    }),
  );
  const extraAuthorizeParams = authorizeParamsFor(profile, existing?.metadata);
  const authorizationUrl = buildAuthorizationUrl({
    endpoint: discovery.as.authorizationEndpoint,
    settings,
    clientId: client.clientId,
    redirectUri,
    state,
    resource,
    verifier,
    scopes: authorizeScopes,
    resourceParameterSupported,
    ...(extraAuthorizeParams || oidcNonce
      ? {
          extraParams: {
            ...extraAuthorizeParams,
            ...(oidcNonce ? { nonce: oidcNonce } : {}),
          },
        }
      : {}),
  });
  return OAuthStartResponse.parse({
    state,
    authorizationUrl,
    expiresAt: expiresAt.toISOString(),
  });
}

/** Start-time payload fences declared by the resolved profile. */
function assertOAuthStartProfile(
  settings: Settings,
  payload: OAuthStartRequest,
  mcpUrl: string,
  profile: OAuthProviderProfile,
): void {
  assertGoogleMcpSetupEnabled(settings, profile);
  if (profile.rejectCallerOAuthClient && payload.oauthClient) {
    throw new HTTPException(422, { message: profile.rejectCallerOAuthClient.message });
  }
  if (
    profile.requireProviderDomain &&
    payload.providerDomain &&
    canonicalProviderDomain(payload.providerDomain) !== profile.requireProviderDomain.domain
  ) {
    throw new HTTPException(422, { message: profile.requireProviderDomain.message });
  }
  if (
    profile.requireExactMcpUrl &&
    !isLocalTestEnvironment(settings.environment) &&
    mcpUrl !== profile.requireExactMcpUrl.url
  ) {
    throw new HTTPException(422, { message: profile.requireExactMcpUrl.message });
  }
  if (
    profile.requireDeploymentClient &&
    !deploymentManagedClientFor(settings, profile.requireDeploymentClient.key)
  ) {
    throw new HTTPException(503, { message: profile.requireDeploymentClient.message });
  }
}

function logOAuthStartFailure(
  observability: Observability | undefined,
  error: OAuthStartStageError,
): void {
  observability?.warn("MCP OAuth setup failed", oauthPublicErrorFields(error.cause));
}
