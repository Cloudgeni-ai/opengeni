import { integrationAvailable, requireIntegrationAvailable } from "./teams-rollout";
import {
  readOrganizationIntegrationPolicyForServing,
  withOrganizationIntegrationAcquisition,
} from "@opengeni/db/organization-integration-policy";
import { claimOAuthAcquisition, finishOAuthAcquisition } from "./oauth-client";
import { oauthAccountFailureMessage } from "./oauth-account-identity";
import { referenceOAuthState, resolveOAuthStateReference } from "./oauth-state-reference";
import {
  oauthCallbackBrowserAccepted,
  oauthCallbackNeedsSignIn,
  oauthStateBrowserBinding,
  type OAuthCallbackBrowser,
  type OAuthStateBrowserBinding,
} from "./oauth-browser-binding";
import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";

import {
  integrationDefinitionProviderDomain,
  integrationDefinitionById,
  CORE_INTEGRATION_DEFINITIONS,
  type IntegrationDefinition,
} from "@opengeni/capabilities";
import {
  findIntegrationsOauthClientEntry,
  parseIntegrationsOauthClientsJson,
  type Settings,
} from "@opengeni/config";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  ApiIntegrationOAuthConnectionMetadata,
  OAuthStartResponse,
  type ApiIntegrationOAuthStartRequest,
  type ConnectionOwnership,
  type OrganizationIntegrationPolicy,
  oauthSignInToFinishPath,
} from "@opengeni/contracts";
import {
  integrationKeyForConnectProvider,
  requireEnvironmentEncryption,
  type ApiRouteDeps,
} from "@opengeni/core";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import {
  consumeIntegrationOAuthStateNonce,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  getConnectionMetadata,
  integrationsOperatorOAuthClientKey,
  legacyOperatorClientSecretCopy,
  loadConnectionCredentialForBroker,
  persistProviderOAuthConnection,
  getConnectAttempt,
  finishConnectOperation,
  isConnectionAccountIdentityConflict,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import {
  OAUTH_MAX_RESPONSE_BYTES,
  pinnedFetch,
  readResponseJsonBounded,
  type FetchLike,
} from "@opengeni/network";
import { HTTPException } from "hono/http-exception";
import { connectSetupPermission, requireConnectOwnerAuthority } from "@opengeni/core";
import {
  consentScopesForDefinitions,
  microsoftAdminConsentUrl,
  microsoftAuthorizationNotGranted,
} from "./microsoft-admin-consent";
import type { ConnectAttempt } from "@opengeni/contracts/connect";
import {
  curatedConnectFinishEligible,
  curatedConnectFinishPermissions,
  installCuratedConnectTools,
  resolveCuratedConnectTools,
  retryUnfinishedCuratedSetup,
  type CuratedConnectFinishPermission,
} from "./curated-connect-finish";

import {
  assertConnectionOwnershipAllowedForPrincipal,
  connectOwnerStateFields,
  personalOwnerStateAccepted,
  personalOwnerVerifiedInState,
} from "../connection-ownership";
import {
  integrationBaseUrl,
  oauthStateFailureReturn,
  oauthStateTtlMs,
  requireIntegrationsStateSecret,
  workspaceIntegrationsPath,
} from "./oauth-client";

const PROVIDER_OAUTH_CALLBACK_PATH = "/v1/integrations/provider-oauth/callback";
const PROVIDER_OAUTH_STATE_KIND = "provider_oauth";
const PROVIDER_OAUTH_TIMEOUT_MS = 15_000;
const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const MICROSOFT_USERINFO_URL =
  "https://graph.microsoft.com/v1.0/me?$select=id,displayName,userPrincipalName,mail";

type ProviderOAuthClient = {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod: "none" | "client_secret_post" | "client_secret_basic";
  /** Its key in OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON. */
  configKey: string;
};

type ProviderOAuthState = {
  connectAttemptId?: string;
  externalContinuation?: ExternalActorContinuation;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  ownership: ConnectionOwnership;
  personalOwnerVerified: boolean;
  /** Absent only on states minted before browser binding. */
  browserProof?: OAuthStateBrowserBinding["browserProof"];
  browserBinding?: string;
  definitionId: string;
  definitionFingerprint: string;
  providerDomain: string;
  authorizeScopes: string[];
  encryptedPkceVerifier: string;
  clientId: string;
  tokenEndpointAuthMethod: ProviderOAuthClient["tokenEndpointAuthMethod"];
  returnPath: string;
  connectionId?: string;
  connectionVersion?: number;
  expectedProviderPrincipalId?: string;
  /** What the person who started setup may do to finish it here (see curated-connect-finish). */
  finishPermissions?: CuratedConnectFinishPermission[];
  nonce: string;
  iat: number;
};

type ProviderToken = {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt: Date | null;
  scopes: string[];
};

type ProviderIdentity = {
  principalId: string;
  email: string | null;
  displayName: string | null;
};

type ProviderOAuthFailureReason =
  | "state_invalid"
  | "state_expired"
  | "state_replayed"
  | "browser_mismatch"
  | "provider_denied"
  | "missing_code"
  | "client_unavailable"
  | "token_exchange_failed"
  | "scope_not_granted"
  | "identity_verification_failed"
  | "account_mismatch"
  | "refresh_token_missing"
  | "connection_conflict"
  | "provider_unavailable"
  | "persistence_failed";

class ProviderOAuthCallbackError extends Error {
  constructor(readonly reason: ProviderOAuthFailureReason) {
    super(reason);
    this.name = "ProviderOAuthCallbackError";
  }
}

export async function startApiIntegrationProviderOAuth(
  deps: ApiRouteDeps,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string;
    /**
     * False for every principal that cannot own a personal Connection (API
     * keys, the configured key, services, agent attempts). Resolved by the
     * route from the live authenticated principal, never inferred here.
     */
    personalOwnershipAllowed: boolean;
    /** How the callback proves it finishes in the starter's browser (oauth-browser-binding.ts). */
    browserBinding: OAuthStateBrowserBinding;
    externalContinuation?: ExternalActorContinuation;
    connectAttemptId?: string;
    /**
     * The starting request's own permissions that let its callback finish a
     * built-in integration's setup. Signed into the state, since the callback
     * has no request of its own; it still re-checks the owner's live authority.
     */
    finishPermissions?: CuratedConnectFinishPermission[];
    requestUrl: string;
    payload: ApiIntegrationOAuthStartRequest;
  },
): Promise<OAuthStartResponse> {
  requireIntegrationAvailable(deps.settings, input.workspaceId, input.payload.definitionId);
  const definition = requiredDefinition(input.payload.definitionId);
  await withOrganizationIntegrationAcquisition(deps.db, input, [definition.id], async () => {});
  const providerDomain = integrationDefinitionProviderDomain(definition);
  const existing = input.payload.connectionId
    ? await getConnectionMetadata(
        deps.db,
        input.workspaceId,
        input.payload.connectionId,
        input.subjectId,
      )
    : null;
  if (input.payload.connectionId && !existing) {
    throw new HTTPException(404, { message: "Connection not found" });
  }
  const existingMetadata = existing
    ? requireProviderOAuthConnection(existing, {
        subjectId: input.subjectId,
        providerDomain,
        providerFamily: definition.provider.id,
      })
    : null;
  const existingOwnership: ConnectionOwnership | null = existing
    ? existing.subjectId === null
      ? "workspace"
      : "personal"
    : null;
  if (
    input.payload.ownership &&
    existingOwnership &&
    input.payload.ownership !== existingOwnership
  ) {
    throw new HTTPException(422, {
      message: "The selected Connection ownership does not match this OAuth request",
    });
  }
  // API callers choose ownership explicitly; reconnects preserve the saved choice.
  const ownership = existingOwnership ?? input.payload.ownership ?? null;
  if (ownership === null) {
    throw new HTTPException(422, {
      message:
        'ownership is required: choose "workspace" to share this Connection with the workspace, ' +
        'or "personal" to connect only for yourself',
    });
  }
  assertConnectionOwnershipAllowedForPrincipal(ownership, input.personalOwnershipAllowed);
  // Ask for what the integrations on this account need now (the requested one
  // plus those already bound to a reconnected account, while still offered),
  // never for the account's historical grants: the administrator approval link
  // covers exactly the offered set, so a grant it never approved would send the
  // person back to "Need admin approval". Microsoft and Google tokens still
  // report every scope the account keeps (incremental consent).
  const policy = await readOrganizationIntegrationPolicyForServing(deps.db, {
    accountId: input.accountId,
  });
  const boundDefinitionIds = new Set(existingMetadata?.authorizedDefinitionIds ?? []);
  const authorizeScopes = consentScopesForDefinitions(
    providerConsentDefinitions(
      deps.settings,
      { workspaceId: input.workspaceId, policy },
      definition,
    ).filter((other) => other.id === definition.id || boundDefinitionIds.has(other.id)),
  );
  const client = providerClientForDefinition(deps.settings, definition);
  const verifier = randomBytes(48).toString("base64url");
  const key = requireEnvironmentEncryption(deps.settings);
  const baseUrl = integrationBaseUrl(deps.settings.publicBaseUrl, input.requestUrl);
  const redirectUri = `${baseUrl}${providerOAuthCallbackPath(definition)}`;
  const returnPath = safeReturnPath(
    input.payload.returnPath ?? workspaceIntegrationsPath(input.workspaceId),
  );
  const fullState = createSignedState(requireIntegrationsStateSecret(deps.settings), {
    kind: PROVIDER_OAUTH_STATE_KIND,
    // Signed record that a live principal was checked; the callback has no
    // principal of its own and enforces exactly this decision.
    ...connectOwnerStateFields(input, input.personalOwnershipAllowed),
    ownership,
    ...input.browserBinding,
    definitionId: definition.id,
    definitionFingerprint: providerDefinitionFingerprint(definition),
    providerDomain,
    authorizeScopes,
    encryptedPkceVerifier: encryptEnvironmentValue(key, verifier),
    clientId: client.clientId,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    returnPath,
    ...(input.connectAttemptId ? { connectAttemptId: input.connectAttemptId } : {}),
    ...(input.connectAttemptId && input.finishPermissions?.length
      ? { finishPermissions: [...input.finishPermissions] }
      : {}),
    ...(input.externalContinuation
      ? {
          encryptedExternalContinuation: encryptEnvironmentValue(
            key,
            JSON.stringify(ExternalActorContinuation.parse(input.externalContinuation)),
          ),
        }
      : {}),
    ...(existing
      ? {
          connectionId: existing.id,
          connectionVersion: existing.version,
          expectedProviderPrincipalId: existingMetadata!.providerPrincipalId,
        }
      : {}),
  });
  const state = await referenceOAuthState(deps.db, deps.settings, {
    flow: "provider",
    state: fullState,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    connectAttemptId: input.connectAttemptId,
  });
  const authorizationUrl = new URL(definition.authentication.authorizationUrl);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("client_id", client.clientId);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("scope", authorizeScopes.join(" "));
  authorizationUrl.searchParams.set("state", state);
  authorizationUrl.searchParams.set("code_challenge_method", "S256");
  authorizationUrl.searchParams.set(
    "code_challenge",
    createHash("sha256").update(verifier).digest("base64url"),
  );
  authorizationUrl.searchParams.set("prompt", "select_account");
  if (definition.provider.id === "google") {
    authorizationUrl.searchParams.set("access_type", "offline");
    authorizationUrl.searchParams.set("include_granted_scopes", "true");
    authorizationUrl.searchParams.set("prompt", "consent select_account");
  }
  if (existingMetadata?.providerEmail) {
    authorizationUrl.searchParams.set("login_hint", existingMetadata.providerEmail);
    // Let the provider use the hint; forcing the picker works against it.
    if (definition.provider.id === "google") authorizationUrl.searchParams.set("prompt", "consent");
    else authorizationUrl.searchParams.delete("prompt");
  }
  return OAuthStartResponse.parse({
    state,
    authorizationUrl: authorizationUrl.toString(),
    expiresAt: new Date(Date.now() + oauthStateTtlMs).toISOString(),
  });
}

export async function completeApiIntegrationProviderOAuth(
  deps: ApiRouteDeps,
  input: {
    code?: string | undefined;
    state?: string | undefined;
    error?: string | undefined;
    errorDescription?: string | undefined;
    /** What the callback request proves about its browser; see oauth-browser-binding.ts. */
    browser?: OAuthCallbackBrowser | undefined;
    requestUrl: string;
  },
): Promise<{ redirectTo: string; exactReturn?: boolean }> {
  const apiBaseUrl = integrationBaseUrl(deps.settings.publicBaseUrl, input.requestUrl);
  const returnBaseUrl = deps.settings.webBaseUrl?.replace(/\/+$/, "") ?? apiBaseUrl;
  let state: ProviderOAuthState | null = null;
  let exactReturnUrl: string | undefined;
  let connectOperation: { attemptId: string; operationId: string; inputDigest: string } | undefined;
  // This callback holds the attempt's operation: it must finish it either way.
  let operationClaimed = false;
  // A built-in integration's setup finishes here, not in the app that started it.
  let curatedAttempt: ConnectAttempt | null = null;
  // What `state` stands for; the provider itself only ever sees `input.state`.
  let fullState = input.state;
  try {
    fullState = await resolveOAuthStateReference(deps.db, deps.settings, input.state);
    state = readProviderOAuthState(fullState, deps.settings);
    // Before any attempt is claimed or nonce consumed: a consent finished in
    // someone else's browser leaves the starter's attempt untouched (CASA 3.2.2).
    if (!oauthCallbackBrowserAccepted(state, input.browser)) {
      // Started in the app and returned to a browser signed in to no one: the
      // browser signs in and this callback runs again, as that person.
      if (input.code && !input.error && oauthCallbackNeedsSignIn(state, input.browser))
        return { redirectTo: `${returnBaseUrl}${oauthSignInToFinishPath(input.requestUrl)}` };
      throw new ProviderOAuthCallbackError("browser_mismatch");
    }
    if (state.connectAttemptId) {
      const stored = await getConnectAttempt(deps.db, state, state.connectAttemptId);
      if (
        stored.attempt.providerId !== state.definitionId ||
        stored.attempt.ownership !== state.ownership
      )
        throw new ProviderOAuthCallbackError("state_invalid");
      exactReturnUrl = stored.returnUrl;
      if (curatedConnectFinishEligible(stored.attempt)) curatedAttempt = stored.attempt;
      connectOperation = {
        attemptId: state.connectAttemptId,
        operationId: `oauth:${state.nonce}`,
        inputDigest: createHash("sha256").update(input.state!).digest("hex"),
      };
      const claim = await claimOAuthAcquisition(
        deps.db,
        state,
        {
          ...connectOperation,
          expectedRevision: stored.attempt.revision,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, state!, callbackPermission(state!), origin),
        },
        integrationKeyForConnectProvider(state.definitionId),
        Boolean(input.code && !input.error),
      );
      if (claim.status === "replayed") return { redirectTo: exactReturnUrl, exactReturn: true };
      operationClaimed = true;
    }
    requireProviderOAuthOwner(state);
    await requireProviderOAuthGrant(deps, state);
    const consumed = await consumeIntegrationOAuthStateNonce(deps.db, {
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      subjectId: state.subjectId,
      nonce: state.nonce,
      expiresAt: new Date(state.iat * 1000 + oauthStateTtlMs),
      now: new Date(),
    });
    if (!consumed) throw new ProviderOAuthCallbackError("state_replayed");
    if (connectOperation && (input.error || !input.code)) {
      const denial = input.error
        ? await microsoftDenial(deps, state, apiBaseUrl, input.error, input.errorDescription)
        : null;
      await finishConnectOperation(deps.db, state, {
        ...connectOperation,
        authorize: (tx, _attempt, origin) =>
          requireConnectOwnerAuthority(tx, state!, callbackPermission(state!), origin),
        commit: async (_tx, current) =>
          denial
            ? {
                ...current,
                revision: current.revision + 1,
                state: denial.state,
                nextAction: { type: "none" },
                error: denial.error,
              }
            : {
                ...current,
                revision: current.revision + 1,
                state: input.error === "access_denied" ? "cancelled" : "failed",
                nextAction: { type: "none" },
                error: {
                  code: input.error ? "provider_denied" : "missing_code",
                  message: "Authorization was not completed. Start a new connection attempt.",
                  retryable: false,
                },
              },
      });
      return { redirectTo: exactReturnUrl!, exactReturn: true };
    }
    if (input.error) throw new ProviderOAuthCallbackError("provider_denied");
    if (!input.code) throw new ProviderOAuthCallbackError("missing_code");

    const definition = integrationDefinitionById(state.definitionId);
    if (!definition || !integrationAvailable(deps.settings, state.workspaceId, definition.id))
      throw new ProviderOAuthCallbackError("state_invalid");
    await withOrganizationIntegrationAcquisition(deps.db, state, [definition.id], async () => {});
    if (
      state.definitionFingerprint !== providerDefinitionFingerprint(definition) ||
      state.providerDomain !== integrationDefinitionProviderDomain(definition) ||
      definition.authentication.scopes.some((scope) => !state!.authorizeScopes.includes(scope))
    ) {
      throw new ProviderOAuthCallbackError("state_invalid");
    }
    const client = providerClientForDefinition(deps.settings, definition);
    if (
      client.clientId !== state.clientId ||
      client.tokenEndpointAuthMethod !== state.tokenEndpointAuthMethod
    ) {
      throw new ProviderOAuthCallbackError("client_unavailable");
    }
    // Read a built-in integration's reviewed tools while the code is
    // exchanged (they need no token), never inside the commit below.
    const finishPermissions = state.finishPermissions ?? [];
    const reviewedTools =
      connectOperation && curatedAttempt && finishPermissions.length > 0
        ? resolveCuratedConnectTools(deps, state, definition.id)
        : Promise.resolve(null);
    const key = requireEnvironmentEncryption(deps.settings);
    const verifier = decryptEnvironmentValue(key, state.encryptedPkceVerifier);
    const redirectUri = `${apiBaseUrl}${providerOAuthCallbackPath(definition)}`;
    const token = await exchangeProviderAuthorizationCode(deps, definition, client, {
      code: input.code,
      verifier,
      redirectUri,
    });
    if (!providerScopesInclude(definition, token.scopes, state.authorizeScopes)) {
      throw new ProviderOAuthCallbackError("scope_not_granted");
    }
    let grantedScopes = token.scopes.length > 0 ? token.scopes : state.authorizeScopes;
    const identity = await verifyProviderIdentity(deps, definition, token);
    if (
      state.expectedProviderPrincipalId &&
      state.expectedProviderPrincipalId !== identity.principalId
    ) {
      throw new ProviderOAuthCallbackError("account_mismatch");
    }
    await requireProviderOAuthGrant(deps, state);

    const existing = state.connectionId
      ? await getConnectionMetadata(deps.db, state.workspaceId, state.connectionId, state.subjectId)
      : null;
    if (state.connectionId && (!existing || existing.version !== state.connectionVersion)) {
      throw new ProviderOAuthCallbackError("connection_conflict");
    }
    const existingMetadata = existing
      ? requireProviderOAuthConnection(existing, {
          subjectId: state.subjectId,
          providerDomain: state.providerDomain,
          providerFamily: definition.provider.id,
        })
      : null;
    if (existingMetadata && existingMetadata.providerPrincipalId !== identity.principalId) {
      throw new ProviderOAuthCallbackError("account_mismatch");
    }
    // A sign-in asks only for what the account's services need now, and a
    // narrower request revokes nothing: Microsoft and Google report every scope
    // the account still holds. A token that reports none keeps the account's
    // earlier recorded grants alongside the requested ones.
    if (token.scopes.length === 0 && existing) {
      grantedScopes = uniqueStrings([...existing.grantedScopes, ...grantedScopes]);
    }
    let refreshToken = token.refreshToken;
    if (!refreshToken && existing) {
      const previous = await loadConnectionCredentialForBroker(deps.db, deps.settings, {
        workspaceId: state.workspaceId,
        connectionId: existing.id,
        providerDomain: state.providerDomain,
        kind: "oauth2",
        ...(existing.subjectId ? { subjectId: state.subjectId, allowSubjectOwned: true } : {}),
      });
      refreshToken = optionalString(previous?.credential.refresh_token);
    }
    if (!refreshToken) {
      throw new ProviderOAuthCallbackError("refresh_token_missing");
    }
    // Microsoft omits offline_access from access-token scopes. The new or
    // previously verified refresh token proves this capability instead.
    if (definition.provider.id === "microsoft") {
      grantedScopes = uniqueStrings([...grantedScopes, "offline_access"]);
    }
    const credentialEncrypted = encryptEnvironmentValue(
      key,
      JSON.stringify({
        access_token: token.accessToken,
        refresh_token: refreshToken,
        token_type: token.tokenType,
        ...(token.expiresAt ? { expires_at: token.expiresAt.toISOString() } : {}),
        scope: grantedScopes.join(" "),
        token_endpoint: definition.authentication.tokenUrl,
        client_id: client.clientId,
        // Refresh reads the configured client's current secret through the
        // connection's oauth_client binding; this copy only serves earlier releases.
        ...(client.clientSecret
          ? legacyOperatorClientSecretCopy(client.clientSecret, client.tokenEndpointAuthMethod)
          : { token_endpoint_auth_method: "none" }),
      }),
    );
    const ownerSubjectId = state.ownership === "personal" ? state.subjectId : null;
    const metadata = ApiIntegrationOAuthConnectionMetadata.parse({
      ...(existing?.metadata ?? {}),
      credentialRole: API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
      providerFamily: definition.provider.id,
      providerPrincipalId: identity.principalId,
      providerEmail: identity.email,
      providerDisplayName: identity.displayName,
      authorizedDefinitionIds: uniqueStrings([
        ...(existingMetadata?.authorizedDefinitionIds ?? []),
        definition.id,
      ]),
      verifiedAt: new Date().toISOString(),
    });
    const persistenceInput: import("@opengeni/db").PersistProviderOAuthConnectionInput = {
      authorize: (tx: import("@opengeni/db").Database) =>
        requireConnectOwnerAuthority(tx, state!, callbackPermission(state!)),
      accountId: state.accountId,
      workspaceId: state.workspaceId,
      subjectId: ownerSubjectId,
      visibleToSubjectId: state.subjectId,
      providerDomain: state.providerDomain,
      kind: "oauth2",
      status: "active",
      credentialEncrypted,
      oauthClient: {
        source: "operator",
        key: integrationsOperatorOAuthClientKey(client.configKey),
        clientId: client.clientId,
        tokenEndpoint: definition.authentication.tokenUrl,
      },
      grantedScopes,
      expiresAt: token.expiresAt,
      metadata,
      createdBySubjectId: state.subjectId,
      updatedBySubjectId: state.subjectId,
      credentialRole: API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
      providerFamily: definition.provider.id,
      providerPrincipalId: identity.principalId,
      ...(state.connectionId
        ? {
            requestedConnectionId: state.connectionId,
            requestedConnectionVersion: state.connectionVersion,
          }
        : {}),
    };
    // Another live row already holds this account: a conflict, not a crash.
    const persist = (database: import("@opengeni/db").Database) =>
      persistProviderOAuthConnection(database, persistenceInput).catch((error: unknown) => {
        if (isConnectionAccountIdentityConflict(error))
          throw new ProviderOAuthCallbackError("connection_conflict");
        throw error;
      });
    if (connectOperation) {
      // Null (unreadable in time) saves the account and finishes it later.
      const owner = state;
      const tools = await reviewedTools;
      let origin: ExternalActorContinuation | null = null;
      const settled = await finishOAuthAcquisition(
        deps.db,
        state,
        {
          ...connectOperation,
          authorize: (tx, _attempt, attemptOrigin) => {
            origin = attemptOrigin;
            return requireConnectOwnerAuthority(
              tx,
              owner,
              callbackPermission(owner),
              attemptOrigin,
            );
          },
          commit: async (tx, current) => {
            const connection = await persist(tx);
            if (!connection) throw new ProviderOAuthCallbackError("connection_conflict");
            const connected: ConnectAttempt = {
              ...current,
              revision: current.revision + 1,
              state: "connected_but_incomplete",
              credentialsCommitted: true,
              nextAction: { type: "none" },
              account: {
                id: connection.id,
                providerId: current.providerId,
                label: identity.displayName ?? identity.email ?? identity.principalId,
                ownership: current.ownership,
                status: "connected",
              },
            };
            const installed =
              tools &&
              curatedConnectFinishEligible(current) &&
              (await installCuratedConnectTools(tx, {
                settings: deps.settings,
                owner,
                origin,
                finishPermissions,
                attempt: connected,
                connectionId: connection.id,
                resolved: tools,
              }));
            return installed
              ? {
                  ...connected,
                  state: "complete",
                  integrationInstalled: true,
                  error: undefined,
                }
              : connected;
          },
        },
        definition.id,
      );
      // The tools could not be read in time: keep trying here, so setup
      // still finishes with nobody waiting in the app.
      if (
        curatedAttempt &&
        finishPermissions.length > 0 &&
        !tools &&
        settled.state === "connected_but_incomplete"
      )
        retryUnfinishedCuratedSetup(deps, {
          owner: {
            accountId: owner.accountId,
            workspaceId: owner.workspaceId,
            subjectId: owner.subjectId,
            personalOwnerVerified: owner.personalOwnerVerified,
            ...(owner.externalContinuation
              ? { externalContinuation: owner.externalContinuation }
              : {}),
          },
          attemptId: settled.id,
          finishPermissions,
        });
      return { redirectTo: exactReturnUrl!, exactReturn: true };
    }
    const connection = await withOrganizationIntegrationAcquisition(
      deps.db,
      state,
      [definition.id],
      persist,
    );
    if (!connection) throw new ProviderOAuthCallbackError("connection_conflict");
    return {
      redirectTo: providerOAuthReturnUrl(returnBaseUrl, state.returnPath, "success", {
        definitionId: definition.id,
        connectionId: connection.id,
        providerDomain: connection.providerDomain,
        ownership: state.ownership,
      }),
    };
  } catch (error) {
    const reason = providerOAuthFailureReason(error);
    if (state) {
      console.warn(
        `[connect] provider sign-in callback failed ${JSON.stringify({
          providerId: state.definitionId,
          ...(connectOperation ? { attemptId: connectOperation.attemptId } : {}),
          reason,
          ...(reason === "persistence_failed" && error instanceof Error
            ? { error: error.name }
            : {}),
        })}`,
      );
    }
    // The app reads the attempt, not this redirect: one left claimed reads as
    // a sign-in that never came back, with nothing saved and no reason given.
    if (state && connectOperation && operationClaimed)
      await settleFailedProviderConnectAttempt(deps, state, connectOperation, reason);
    if (exactReturnUrl !== undefined) return { redirectTo: exactReturnUrl, exactReturn: true };
    // An unreadable state carries no return path; an authentic but aged one
    // still names its workspace and is reported as expired.
    const failure = state
      ? null
      : oauthStateFailureReturn(deps.settings, fullState, {
          providerError: input.error,
        });
    return {
      redirectTo: providerOAuthReturnUrl(
        returnBaseUrl,
        state?.returnPath ?? failure!.returnPath,
        "error",
        {
          ...(state?.definitionId ? { definitionId: state.definitionId } : {}),
          reason: failure && reason === "state_invalid" ? failure.reason : reason,
        },
      ),
    };
  }
}

/**
 * Ends a connect attempt this callback claimed and could not finish as
 * failed, with the reason. The failure happened before or inside the commit
 * that saves the account, so nothing was saved; an operation that did finish
 * keeps its result (its receipt replays). Asks for no grant, like the MCP
 * callback's: the grant may be exactly what failed.
 */
async function settleFailedProviderConnectAttempt(
  deps: ApiRouteDeps,
  state: ProviderOAuthState,
  operation: { attemptId: string; operationId: string; inputDigest: string },
  reason: ProviderOAuthFailureReason,
): Promise<void> {
  try {
    await finishConnectOperation(deps.db, state, {
      ...operation,
      commit: async (_tx, current) => ({
        ...current,
        revision: current.revision + 1,
        state: "failed",
        nextAction: { type: "none" },
        error: {
          code: reason,
          message:
            reason === "account_mismatch"
              ? current.account && current.account.label !== state.providerDomain
                ? `Sign in as ${current.account.label} to reconnect. To use a different account, add it separately.`
                : oauthAccountFailureMessage(reason)
              : "Authorization could not be verified. Your previous connection is unchanged. Start a new connection attempt.",
          retryable: true,
        },
      }),
    });
  } catch (settlementError) {
    console.warn("[connect] could not record a failed provider sign-in", {
      attemptId: operation.attemptId,
      reason,
      error: settlementError instanceof Error ? settlementError.name : "unknown",
    });
  }
}

function requiredDefinition(id: string): IntegrationDefinition {
  const definition = integrationDefinitionById(id);
  if (!definition) throw new HTTPException(404, { message: "Unknown Integration definition" });
  return definition;
}

/** Configuration readiness only: consent and installation are still separate. */
export function curatedOAuthReadiness(
  settings: Settings,
  definition: IntegrationDefinition,
): { configured: boolean; ownership: ConnectionOwnership[] } {
  const ownership: ConnectionOwnership[] = ["workspace", "personal"];
  try {
    if (!settings.integrationsEnabled) return { configured: false, ownership };
    requireEnvironmentEncryption(settings);
    requireIntegrationsStateSecret(settings);
    providerClientForDefinition(settings, definition);
    return { configured: true, ownership };
  } catch {
    return { configured: false, ownership };
  }
}

function providerClientForDefinition(
  settings: Settings,
  definition: IntegrationDefinition,
): ProviderOAuthClient {
  // Google Drive connects through its MCP connection, never provider OAuth.
  if (definition.id === "google-drive")
    throw new HTTPException(410, { message: "Google Drive connects through its MCP connection." });
  const configured = findIntegrationsOauthClientEntry(
    parseIntegrationsOauthClientsJson(settings.integrationsOauthClientsJson),
    providerClientKeys(definition),
  );
  if (!configured) {
    throw new HTTPException(503, {
      message: `${definition.name} requires an operator OAuth client configuration`,
    });
  }
  const { key, entry } = configured;
  return {
    clientId: entry.clientId,
    ...(entry.clientSecret ? { clientSecret: entry.clientSecret } : {}),
    tokenEndpointAuthMethod: entry.tokenEndpointAuthMethod,
    configKey: key,
  };
}

export function isApiIntegrationProviderOAuthState(
  value: string | undefined,
  settings: Settings,
): boolean {
  try {
    readProviderOAuthState(value, settings);
    return true;
  } catch {
    return false;
  }
}

function configuredClientId(settings: Settings, definition: IntegrationDefinition): string | null {
  try {
    return providerClientForDefinition(settings, definition).clientId;
  } catch {
    return null;
  }
}

/**
 * The services one consent for `definition` covers: the requested service and
 * every other service of the same provider this workspace offers through the
 * same app. Offered means what the workspace's Connect catalog lists: rolled
 * out to the workspace, signed in through the same app and callback, and
 * allowed by the organization's integration policy. The requested service is
 * always included. Both the administrator approval link (all of them) and a
 * person's sign-in (the requested service plus those already bound to the
 * account) are cut from this one set, so a sign-in never asks for a permission
 * the approval link left out.
 */
export function providerConsentDefinitions(
  settings: Settings,
  offer: { workspaceId: string; policy: OrganizationIntegrationPolicy },
  definition: IntegrationDefinition,
): IntegrationDefinition[] {
  const clientId = configuredClientId(settings, definition);
  const redirectPath = providerOAuthCallbackPath(definition);
  const allowed = (definitionId: string) =>
    offer.policy.mode === "unrestricted" ||
    offer.policy.allowedIntegrationKeys.includes(
      integrationKeyForConnectProvider(definitionId) ?? "",
    );
  const siblings = CORE_INTEGRATION_DEFINITIONS.filter(
    (other) =>
      other.id !== definition.id &&
      clientId !== null &&
      other.provider.id === definition.provider.id &&
      other.provider.domain === definition.provider.domain &&
      providerOAuthCallbackPath(other) === redirectPath &&
      integrationAvailable(settings, offer.workspaceId, other.id) &&
      allowed(other.id) &&
      configuredClientId(settings, other) === clientId,
  );
  return [definition, ...siblings];
}

/**
 * The link an organization's administrator opens once to approve every
 * Microsoft service this workspace offers through the same app
 * (`providerConsentDefinitions`: Outlook Mail and Calendar together), so a
 * person adding another later needs no second approval. Services the workspace
 * does not offer are left out, so IT is not asked for OneDrive or SharePoint
 * access to approve mail. Null for other providers or without a configured
 * client.
 */
export function microsoftOrganizationApprovalUrl(
  settings: Settings,
  offer: { workspaceId: string; policy: OrganizationIntegrationPolicy },
  definition: IntegrationDefinition,
  apiBaseUrl: string,
): string | null {
  if (definition.provider.id !== "microsoft") return null;
  const clientId = configuredClientId(settings, definition);
  if (!clientId) return null;
  return microsoftAdminConsentUrl({
    clientId,
    redirectUri: `${apiBaseUrl}${providerOAuthCallbackPath(definition)}`,
    definitions: providerConsentDefinitions(settings, offer, definition),
  });
}

/**
 * `microsoftOrganizationApprovalUrl` for a workspace, reading its
 * organization's current integration policy. Reads nothing for other providers.
 */
export async function microsoftOrganizationApprovalUrlForWorkspace(
  deps: Pick<ApiRouteDeps, "db" | "settings">,
  scope: { accountId: string; workspaceId: string },
  definition: IntegrationDefinition,
  apiBaseUrl: string,
): Promise<string | null> {
  if (definition.provider.id !== "microsoft") return null;
  const policy = await readOrganizationIntegrationPolicyForServing(deps.db, {
    accountId: scope.accountId,
  });
  return microsoftOrganizationApprovalUrl(
    deps.settings,
    { workspaceId: scope.workspaceId, policy },
    definition,
    apiBaseUrl,
  );
}

/** Microsoft denial with an administrator approval link, or null for other providers. */
async function microsoftDenial(
  deps: Pick<ApiRouteDeps, "db" | "settings">,
  state: ProviderOAuthState,
  apiBaseUrl: string,
  error: string,
  description: string | undefined,
): Promise<ReturnType<typeof microsoftAuthorizationNotGranted> | null> {
  const definition = integrationDefinitionById(state.definitionId);
  const adminConsentUrl = definition
    ? await microsoftOrganizationApprovalUrlForWorkspace(deps, state, definition, apiBaseUrl)
    : null;
  if (!adminConsentUrl) return null;
  return microsoftAuthorizationNotGranted({ error, description, adminConsentUrl });
}

function providerOAuthCallbackPath(definition: IntegrationDefinition): string {
  // Google definitions share the established MCP OAuth callback. The
  // route distinguishes signed provider state from MCP state, while the
  // separate google-drive callback remains available for the legacy Drive
  // installation flow.
  return definition.provider.id === "google"
    ? "/v1/integrations/oauth/callback"
    : PROVIDER_OAUTH_CALLBACK_PATH;
}

function providerClientKeys(definition: IntegrationDefinition): string[] {
  const authorization = new URL(definition.authentication.authorizationUrl);
  const token = new URL(definition.authentication.tokenUrl);
  return uniqueStrings([
    definition.authentication.authorizationUrl,
    authorization.origin,
    definition.authentication.tokenUrl,
    token.origin,
    ...(definition.provider.id === "google"
      ? ["https://accounts.google.com"]
      : [
          "https://login.microsoftonline.com/common/v2.0",
          "https://login.microsoftonline.com/common",
          "https://login.microsoftonline.com",
        ]),
  ]);
}

function providerDefinitionFingerprint(definition: IntegrationDefinition): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: definition.id,
        provider: definition.provider,
        baseUrl: definition.baseUrl,
        authorizationUrl: definition.authentication.authorizationUrl,
        tokenUrl: definition.authentication.tokenUrl,
        scopes: [...definition.authentication.scopes],
      }),
    )
    .digest("hex");
}

function readProviderOAuthState(raw: string | undefined, settings: Settings): ProviderOAuthState {
  if (!raw) throw new ProviderOAuthCallbackError("state_invalid");
  const payload = readSignedState(raw, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload) throw new ProviderOAuthCallbackError("state_invalid");
  // Same rule as Fiken: another flow's signed state is never this flow's; a
  // kind-less state (minted before the kind existed) keeps the full re-check.
  if (payload.kind !== undefined && payload.kind !== PROVIDER_OAUTH_STATE_KIND) {
    throw new ProviderOAuthCallbackError("state_invalid");
  }
  const iat = numberValue(payload.iat);
  const now = Math.floor(Date.now() / 1000);
  if (iat === undefined || now < iat || now - iat > oauthStateTtlMs / 1000) {
    throw new ProviderOAuthCallbackError("state_invalid");
  }
  const ownership = payload.ownership;
  const tokenEndpointAuthMethod = payload.tokenEndpointAuthMethod;
  if (
    (ownership !== "workspace" && ownership !== "personal") ||
    (tokenEndpointAuthMethod !== "none" &&
      tokenEndpointAuthMethod !== "client_secret_post" &&
      tokenEndpointAuthMethod !== "client_secret_basic")
  ) {
    throw new ProviderOAuthCallbackError("state_invalid");
  }
  const connectionId = optionalString(payload.connectionId);
  const connectionVersion = numberValue(payload.connectionVersion);
  if (Boolean(connectionId) !== Boolean(connectionVersion)) {
    throw new ProviderOAuthCallbackError("state_invalid");
  }
  const authorizeScopes = stringArray(payload.authorizeScopes);
  if (authorizeScopes.length === 0 || authorizeScopes.length > 256) {
    throw new ProviderOAuthCallbackError("state_invalid");
  }
  return {
    accountId: requiredStateString(payload.accountId),
    ...(optionalString(payload.connectAttemptId)
      ? { connectAttemptId: optionalString(payload.connectAttemptId)! }
      : {}),
    ...(typeof payload.encryptedExternalContinuation === "string"
      ? {
          externalContinuation: ExternalActorContinuation.parse(
            JSON.parse(
              decryptEnvironmentValue(
                requireEnvironmentEncryption(settings),
                payload.encryptedExternalContinuation,
              ),
            ),
          ),
        }
      : {}),
    workspaceId: requiredStateString(payload.workspaceId),
    subjectId: requiredStateString(payload.subjectId),
    ownership,
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    ...oauthStateBrowserBinding(payload),
    definitionId: requiredStateString(payload.definitionId),
    definitionFingerprint: requiredStateString(payload.definitionFingerprint),
    providerDomain: requiredStateString(payload.providerDomain),
    authorizeScopes,
    encryptedPkceVerifier: requiredStateString(payload.encryptedPkceVerifier),
    clientId: requiredStateString(payload.clientId),
    tokenEndpointAuthMethod,
    returnPath: safeReturnPath(requiredStateString(payload.returnPath)),
    ...(connectionId ? { connectionId, connectionVersion: connectionVersion! } : {}),
    ...(optionalString(payload.expectedProviderPrincipalId)
      ? { expectedProviderPrincipalId: optionalString(payload.expectedProviderPrincipalId)! }
      : {}),
    ...(Array.isArray(payload.finishPermissions)
      ? { finishPermissions: curatedConnectFinishPermissions(payload.finishPermissions) }
      : {}),
    nonce: requiredStateString(payload.nonce),
    iat,
  };
}

async function exchangeProviderAuthorizationCode(
  deps: ApiRouteDeps,
  definition: IntegrationDefinition,
  client: ProviderOAuthClient,
  input: { code: string; verifier: string; redirectUri: string },
): Promise<ProviderToken> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.verifier,
  });
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/x-www-form-urlencoded",
  };
  if (client.clientSecret && client.tokenEndpointAuthMethod === "client_secret_post") {
    body.set("client_id", client.clientId);
    body.set("client_secret", client.clientSecret);
  } else if (client.clientSecret && client.tokenEndpointAuthMethod === "client_secret_basic") {
    headers.authorization = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`;
  } else {
    body.set("client_id", client.clientId);
  }
  const response = await providerFetch(deps, definition.authentication.tokenUrl, {
    method: "POST",
    headers,
    body,
  });
  if (!response.ok || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderOAuthCallbackError("token_exchange_failed");
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    `${definition.name} OAuth token response`,
  ).catch(() => {
    throw new ProviderOAuthCallbackError("token_exchange_failed");
  });
  const accessToken = optionalString(payload.access_token);
  if (!accessToken) throw new ProviderOAuthCallbackError("token_exchange_failed");
  const expiresIn = numberValue(payload.expires_in);
  return {
    accessToken,
    ...(optionalString(payload.refresh_token)
      ? { refreshToken: optionalString(payload.refresh_token)! }
      : {}),
    tokenType: optionalString(payload.token_type) ?? "Bearer",
    expiresAt: expiresIn && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null,
    scopes: stringArrayFromText(optionalString(payload.scope)),
  };
}

async function verifyProviderIdentity(
  deps: ApiRouteDeps,
  definition: IntegrationDefinition,
  token: ProviderToken,
): Promise<ProviderIdentity> {
  const url = definition.provider.id === "google" ? GOOGLE_USERINFO_URL : MICROSOFT_USERINFO_URL;
  const response = await providerFetch(deps, url, {
    headers: {
      accept: "application/json",
      authorization: `${normalizeBearerScheme(token.tokenType)} ${token.accessToken}`,
    },
  });
  if (!response.ok || response.status >= 300) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderOAuthCallbackError("identity_verification_failed");
  }
  const payload = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    OAUTH_MAX_RESPONSE_BYTES,
    `${definition.name} identity response`,
  ).catch(() => {
    throw new ProviderOAuthCallbackError("identity_verification_failed");
  });
  if (definition.provider.id === "google") {
    const principalId = optionalString(payload.sub);
    if (!principalId) throw new ProviderOAuthCallbackError("identity_verification_failed");
    return {
      principalId,
      email: optionalString(payload.email) ?? null,
      displayName: optionalString(payload.name) ?? null,
    };
  }
  const principalId = optionalString(payload.id);
  if (!principalId) throw new ProviderOAuthCallbackError("identity_verification_failed");
  return {
    principalId,
    email: optionalString(payload.mail) ?? optionalString(payload.userPrincipalName) ?? null,
    displayName: optionalString(payload.displayName) ?? null,
  };
}

async function providerFetch(
  deps: ApiRouteDeps,
  url: string | URL,
  init: RequestInit,
): Promise<Response> {
  try {
    return await pinnedFetch(
      url,
      {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(PROVIDER_OAUTH_TIMEOUT_MS),
      },
      deps.settings,
      {
        ...(deps.apiIntegrationOAuthFetch
          ? { fetchImpl: deps.apiIntegrationOAuthFetch as FetchLike }
          : {}),
        label: "API Integration provider OAuth request",
        requireHttpsOutsideLocalTest: true,
      },
    );
  } catch (error) {
    if (error instanceof ProviderOAuthCallbackError) throw error;
    throw new ProviderOAuthCallbackError("provider_unavailable");
  }
}

async function requireProviderOAuthGrant(
  deps: ApiRouteDeps,
  state: Pick<
    ProviderOAuthState,
    | "accountId"
    | "workspaceId"
    | "subjectId"
    | "personalOwnerVerified"
    | "externalContinuation"
    | "definitionId"
    | "ownership"
  >,
): Promise<void> {
  await deps.db.transaction((tx) =>
    requireConnectOwnerAuthority(tx, state, callbackPermission(state)),
  );
}

/**
 * The callback rechecks the permission its Connect step needed: signing in
 * your own personal account to a reviewed definition is personal setup.
 */
function callbackPermission(state: Pick<ProviderOAuthState, "definitionId" | "ownership">) {
  return connectSetupPermission({ providerId: state.definitionId, ownership: state.ownership });
}

/**
 * A state minted before the start-side principal fence existed can still be in
 * flight for one `oauthStateTtlMs` window, and it carries no
 * `personalOwnerVerified` claim. Such a state must not land a personal
 * Connection.
 */
function requireProviderOAuthOwner(state: ProviderOAuthState): void {
  if (!personalOwnerStateAccepted(state)) {
    throw new ProviderOAuthCallbackError("connection_conflict");
  }
}

function requireProviderOAuthConnection(
  connection: NonNullable<Awaited<ReturnType<typeof getConnectionMetadata>>>,
  input: {
    subjectId: string;
    providerDomain: string;
    providerFamily: IntegrationDefinition["provider"]["id"];
  },
) {
  const metadata = ApiIntegrationOAuthConnectionMetadata.safeParse(connection.metadata);
  if (
    connection.kind !== "oauth2" ||
    connection.providerDomain !== input.providerDomain ||
    (connection.subjectId !== null && connection.subjectId !== input.subjectId) ||
    !metadata.success ||
    metadata.data.providerFamily !== input.providerFamily
  ) {
    throw new HTTPException(422, {
      message: "Connection is not compatible with this Integration definition",
    });
  }
  return metadata.data;
}

function providerScopesInclude(
  definition: IntegrationDefinition,
  returnedScopes: string[],
  fallbackScopes: string[],
): boolean {
  const effective = returnedScopes.length > 0 ? returnedScopes : fallbackScopes;
  const normalize = (value: string) => {
    if (definition.provider.id === "microsoft") return value.toLowerCase();
    if (definition.provider.id === "google") {
      if (value === "email" || value === "https://www.googleapis.com/auth/userinfo.email") {
        return "email";
      }
      if (value === "profile" || value === "https://www.googleapis.com/auth/userinfo.profile") {
        return "profile";
      }
    }
    return value;
  };
  const granted = new Set(effective.map(normalize));
  return definition.authentication.scopes.every(
    (scope) =>
      (definition.provider.id === "microsoft" && normalize(scope) === "offline_access") ||
      granted.has(normalize(scope)),
  );
}

function providerOAuthReturnUrl(
  baseUrl: string,
  returnPath: string,
  status: "success" | "error",
  params: Record<string, string>,
): string {
  const url = new URL(safeReturnPath(returnPath), `${baseUrl.replace(/\/+$/, "")}/`);
  url.searchParams.set("integration_oauth", status);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value.slice(0, 512));
  return url.toString();
}

function providerOAuthFailureReason(error: unknown): ProviderOAuthFailureReason {
  if (error instanceof ProviderOAuthCallbackError) return error.reason;
  if (error instanceof HTTPException && error.status === 503) return "client_unavailable";
  if (error instanceof HTTPException) return "connection_conflict";
  return "persistence_failed";
}

function safeReturnPath(value: string): string {
  if (!value.startsWith("/") || value.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  const parsed = new URL(value, "https://opengeni.local");
  if (parsed.origin !== "https://opengeni.local" || parsed.pathname.startsWith("//")) {
    throw new HTTPException(400, { message: "OAuth returnPath must be a relative path" });
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function normalizeBearerScheme(value: string): string {
  return /^bearer$/i.test(value) ? "Bearer" : value;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? uniqueStrings(value.filter((entry): entry is string => typeof entry === "string"))
    : [];
}

function stringArrayFromText(value: string | undefined): string[] {
  return value ? uniqueStrings(value.split(/\s+/)) : [];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function requiredStateString(value: unknown): string {
  const result = optionalString(value);
  if (!result) throw new ProviderOAuthCallbackError("state_invalid");
  return result;
}

function numberValue(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : undefined;
}
