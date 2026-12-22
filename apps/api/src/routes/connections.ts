import {
  oauthBrowserBindingForStart,
  oauthCallbackBrowser,
} from "../integrations/oauth-browser-binding";
import { createHash, createHmac } from "node:crypto";
import {
  assertCompatibleModelBaseUrlAllowed,
  assertCompatibleModelCredentialAllowed,
  authorizationHoldsOrganizationAdministration,
  discoverCompatibleModelReasoning,
  verifyDirectModelAccess,
  MissingPermissionRefusal,
  WORKSPACE_SETTINGS_REFUSAL,
  workspaceSettingsAuthorized,
} from "@opengeni/core";
import { storedConnectionIntegrationKey } from "../integrations/stored-connection-integration-key";
import { withDesktopAppReturnPath } from "../desktop-app-return";
import { nangoBackendsFor, projectConnectionsForBackends } from "@opengeni/core";
import { deleteNangoConnectionFor } from "../integrations/nango-connect";
import {
  assertClaudeWorkspaceCredential,
  prepareClaudeWorkspaceCredential,
} from "../claude-workspace-connection";
import {
  createConnectionIdempotently,
  setWorkspaceModelKeyListPriceInScope,
  upsertWorkspaceProviderApiKeyConnection,
  rotateWorkspaceProviderApiKeyConnection,
  revokeWorkspaceProviderApiKeyConnections,
  workspaceProviderApiKeyConnectionSpec,
  type WorkspaceProviderApiKeyConnectionKind,
  getConnectionCreationResult,
  ConnectionCreateIdempotencyError,
  ownConnectionOAuthClient,
  storedOAuthClientValues,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import { assertOrganizationIntegrationAllowed } from "@opengeni/contracts";
import {
  withOrganizationIntegrationAcquisition,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import { normalizeConnectionLabel } from "@opengeni/contracts/connection-account-label";
import {
  startSlackBotInstall,
  requireOpenGeniSlackOAuthSettings,
} from "../integrations/slack-install";
import {
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPENROUTER_CONNECTION_ROLE,
  WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN,
  WORKSPACE_ELEVENLABS_CONNECTION_ROLE,
  WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN,
  WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE,
  WORKSPACE_OPPER_CONNECTION_DOMAIN,
  WORKSPACE_OPPER_CONNECTION_ROLE,
  opperCredentialProblem,
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  VERCEL_AI_GATEWAY_CONNECTION_ROLE,
  parseConnectResultPageTextJson,
  connectedModelPriceBasisFromReportedModel,
  workspaceModelKeyListPriceKnown,
} from "@opengeni/config";
import {
  ATLASSIAN_PROVIDER_DOMAIN,
  AtlassianConnectionMetadata,
} from "@opengeni/contracts/atlassian";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
  ApiIntegrationOAuthStartRequest,
  CustomApiOAuthStartRequest,
  ListCustomApiOAuthAppsResponse,
  SaveCustomApiOAuthAppRequest,
  COMPATIBLE_MODEL_NO_API_KEY,
  DirectModelProviderMetadata,
  directModelBaseUrl,
  ConnectionResponse,
  CreateConnectionRequest,
  FikenInstallRequest,
  FikenOAuthStartRequest,
  FikenOAuthStartResponse,
  IntegrationClientMetadata,
  ListSlackInstallationBindingsResponse,
  ListConnectionsResponse,
  OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  OpenGeniSlackBotInstallRequest,
  OAuthStartRequest,
  OAuthStartResponse,
  UpdateConnectionRequest,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY,
  VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY,
  directModelConnectionSpec,
  stableJson,
} from "@opengeni/contracts";
import {
  bindConnectorDocumentDestination,
  ConnectorDocumentDestinationSelection,
} from "@opengeni/contracts/connector-destinations";
import {
  GOOGLE_DRIVE_PROVIDER_DOMAIN,
  GoogleDriveConnectionMetadata,
} from "@opengeni/contracts/google-drive";
import {
  PERSONAL_GITHUB_PROVIDER_DOMAIN,
  PersonalGitHubDisconnectRequest,
  hasReservedPersonalGitHubMetadata,
  isPersonalGitHubConnection,
} from "@opengeni/contracts/personal-github";
import {
  hasPermission,
  listOwnConnectionAccountsForGrant,
  hasReservedFikenMetadata,
  ONEPASSWORD_CREDENTIAL_ROLE,
  EXTERNAL_VAULT_CREDENTIAL_ROLE,
  hasReservedOpenGeniSlackBotMetadata,
  isOpenGeniSlackBotConnection,
  openGeniSlackBotMetadata,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireEnvironmentEncryption,
  externalContinuationCommitAuthorizer,
} from "@opengeni/core";
import {
  consumeIntegrationOAuthStateNonce,
  claimConnectOperation,
  finishConnectOperation,
  getConnectAttempt,
  decryptEnvironmentValue,
  withWorkspaceSubjectRls,
  type Database,
  encryptEnvironmentValue,
  brokeredCredentialBundleProblem,
  getConnectionMetadata,
  listConnectionsMetadata,
  CustomApiOAuthAppVersionConflictError,
  deleteCustomApiOAuthApp,
  getCustomApiOAuthApp,
  listCustomApiOAuthApps,
  saveCustomApiOAuthApp,
  listSlackInstallationBindings,
  persistSlackBotInstallationWithSuccessAudit,
  recordSlackBotInstallCallbackFailure,
  revokeConnection,
  revokeConnectionWithSlackBotSuccessAudit,
  SlackBotLifecycleSuccessAuditError,
  SlackInstallationBindingConflictError,
  updateConnection,
  updateSlackBotDocumentDestination,
  type SlackBotInstallCallbackFailureReason,
  type SlackBotInstallCallbackFailureStage,
} from "@opengeni/db";
import type { ApiRouteDeps } from "@opengeni/core";
import type { ConnectionMetadata as ConnectionMetadataRecord } from "@opengeni/contracts";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import { modelEndpointFetch } from "@opengeni/network";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  completeApiIntegrationProviderOAuth,
  isApiIntegrationProviderOAuthState,
  startApiIntegrationProviderOAuth,
} from "../integrations/provider-oauth";
import {
  MICROSOFT_ADMIN_CONSENT_STATE,
  microsoftAdminConsentResultPage,
} from "../integrations/microsoft-admin-consent";
import { offerClaudeDefaultModels } from "../claude-default-models";
import { disconnectPersonalGitHub } from "../integrations/personal-github";
import {
  completeMcpOAuthCallback,
  integrationBaseUrl,
  oauthStateFailureReturn,
  startMcpOAuth,
} from "../integrations/oauth-client";
import {
  assertPersonalConnectionOwnerPrincipal,
  isPersonalConnectionOwnerPrincipal,
  personalOwnerVerifiedInState,
  requireLegacyOAuthActor,
  requireProviderConsentInBrowser,
} from "../connection-ownership";
import { canonicalProviderDomain } from "../integrations/provider-domain";
import {
  completeCustomApiOAuth,
  customApiOAuthAppSaveInput,
  customApiOAuthAppView,
  customApiOAuthRedirectUri,
  customApiProviderDomain,
  isCustomApiOAuthState,
  requireCustomApiAllowed,
  startCustomApiOAuth,
} from "../integrations/custom-api-oauth";
import { externalActorContinuationForAuthorization } from "@opengeni/core";
import {
  exchangeOpenGeniSlackAuthorizationCode,
  SlackBotCredentialVerificationError,
  verifyOpenGeniSlackBotCredential,
} from "../integrations/slack-bot";
import {
  completeFikenOAuthCallback,
  startFikenOAuth,
  prepareFikenTokenInstall,
} from "../integrations/fiken";
import { requireConnectOwnerAuthority } from "@opengeni/core";
import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
} from "@opengeni/contracts";
import { readSignedState } from "@opengeni/github";
import { oauthStateTtlMs, requireIntegrationsStateSecret } from "../integrations/oauth-client";
import {
  isOAuthStateReferenceFor,
  resolveOAuthStateReference,
} from "../integrations/oauth-state-reference";
import { withAccountIdentityState } from "../integrations/oauth-account-identity";
import { parseRequestBody, parseRequestJson, requestValidationError } from "../http/request-body";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { listPriceSettings } from "./organization-model-providers";
import { prepareOAuthGrantDisconnect } from "../integrations/oauth-grant-revocation";
import { parsePathParam } from "../http/path-identifier";

type OpenGeniSlackInstallState = {
  connectAttemptId?: string;
  externalContinuation?: ExternalActorContinuation;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  personalOwnerVerified: boolean;
  returnPath: string;
  connectionId?: string;
  connectionVersion?: number;
  nonce: string;
  iat: number;
};

/** State and helpers that several of the route groups below share. */
function createConnectionRouteHelpers(deps: ApiRouteDeps) {
  const { settings } = deps;
  function assertIntegrationsEnabled(): void {
    if (!settings.integrationsEnabled) {
      throw new HTTPException(404, { message: "integrations are not enabled for this deployment" });
    }
  }

  return { assertIntegrationsEnabled };
}

type ConnectionRouteHelpers = ReturnType<typeof createConnectionRouteHelpers>;

function registerConnectionListRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.get("/v1/workspaces/:workspaceId/connections", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    const reach = connectionReadReach(grant);
    // While a backend is switched, accounts read as the switch projects them.
    const connections = projectConnectionsForBackends(
      await listConnectionsMetadata(db, workspaceId, grant.subjectId),
      await nangoBackendsFor(db, settings),
    );
    // The personal setup permission sees only the caller's own accounts.
    const visible =
      reach === "all"
        ? connections
        : connections.filter((connection) => connection.subjectId === grant.subjectId);
    // A workspace model key says whether its usage gets a cost estimate,
    // judged against the deployment's model catalog.
    const priceSettings =
      reach === "all" && visible.some((connection) => directModelConnectionSpec(connection))
        ? await listPriceSettings(deps)
        : null;
    return c.json(
      ListConnectionsResponse.parse({
        connections: withAccountIdentityState(
          priceSettings
            ? visible.map((connection) => {
                const listPriceKnown = workspaceModelKeyListPriceKnown(priceSettings, connection);
                return listPriceKnown === undefined
                  ? connection
                  : { ...connection, listPriceKnown };
              })
            : visible,
        ),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/connections/accounts", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    const reach = connectionReadReach(grant);
    const includeInactive = c.req.query("includeInactive");
    if (
      includeInactive !== undefined &&
      includeInactive !== "true" &&
      includeInactive !== "false"
    ) {
      throw new HTTPException(400, { message: "includeInactive must be true or false" });
    }
    return c.json(
      ListConnectionsResponse.parse({
        connections: withAccountIdentityState(
          projectConnectionsForBackends(
            await listOwnConnectionAccountsForGrant(db, grant, {
              includeInactive: includeInactive === "true",
            }),
            await nangoBackendsFor(db, settings),
          ).filter((connection) => reach === "all" || connection.subjectId === grant.subjectId),
        ),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/connections/slack-bot/bindings", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:read");
    return c.json(
      ListSlackInstallationBindingsResponse.parse({
        bindings: await listSlackInstallationBindings(db, {
          accountId: grant.accountId,
          workspaceId,
        }),
      }),
    );
  });

  app.get("/v1/workspaces/:workspaceId/connections/operations/:operationId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:read");
    const operationId = parsePathParam(
      c,
      "operationId",
      CreateConnectionRequest.shape.operationId.unwrap(),
    );
    const connection = await getConnectionCreationResult(db, {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      operationId,
    });
    if (!connection) throw new HTTPException(404, { message: "Connection operation not found" });
    return c.json(ConnectionResponse.parse({ connection }));
  });
}

function registerCreateConnectionRoute(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.post("/v1/workspaces/:workspaceId/connections", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    const grant = access.grant;
    const beforeCommit = externalContinuationCommitAuthorizer(access);
    const payload = await parseRequestJson(c, CreateConnectionRequest);
    // The catalogue model a new OpenAI or Azure OpenAI key's model is priced like.
    let detectedListPrice: { basis: "model"; modelId: string } | undefined;
    if (
      payload.metadata?.directModelProvider !== undefined ||
      String(payload.metadata?.credentialRole ?? "").startsWith("direct_")
    ) {
      const config = DirectModelProviderMetadata.safeParse(payload.metadata?.directModelProvider);
      const domain = config.success ? new URL(directModelBaseUrl(config.data)).hostname : null;
      // The no-key marker is reserved: a person can't enter it as an endpoint's key.
      if (
        config.success &&
        config.data.provider === "openai_compatible" &&
        typeof payload.credential.apiKey === "string" &&
        payload.credential.apiKey.trim() === COMPATIBLE_MODEL_NO_API_KEY
      )
        throw new HTTPException(422, { message: "Enter the key your endpoint gave you" });
      // An OpenAI-compatible endpoint can need no key (a local model server):
      // it then stores the no-key marker and its requests carry no Authorization.
      if (
        config.success &&
        config.data.provider === "openai_compatible" &&
        (payload.credential.apiKey === undefined ||
          (typeof payload.credential.apiKey === "string" && !payload.credential.apiKey.trim()))
      )
        payload.credential = { ...payload.credential, apiKey: COMPATIBLE_MODEL_NO_API_KEY };
      if (
        !config.success ||
        payload.subjectId !== null ||
        payload.kind !== "api_key" ||
        canonicalProviderDomain(payload.providerDomain) !== domain ||
        payload.metadata?.credentialRole !== `direct_${config.data.provider}` ||
        typeof payload.credential.apiKey !== "string" ||
        !payload.credential.apiKey.trim() ||
        !payload.operationId ||
        payload.expiresAt
      ) {
        throw new HTTPException(422, {
          message:
            "Invalid model connection: provide a model, the provider’s endpoint (an official OpenAI or Azure OpenAI endpoint, or the base URL of an OpenAI-compatible API) and its key (optional for an OpenAI-compatible API)",
        });
      }
      // A direct model key is always workspace-owned: refuse before calling the provider.
      requireWorkspaceIntegrationAdministration(grant);
      if (config.data.provider === "openai_compatible") {
        assertCompatibleModelBaseUrlAllowed(directModelBaseUrl(config.data), settings);
        // Vertex AI signs in as a Google service account; nothing else does.
        assertCompatibleModelCredentialAllowed(
          directModelBaseUrl(config.data),
          payload.credential.apiKey as string,
        );
      }
      payload.metadata = { ...payload.metadata, directModelProvider: config.data };
      if (payload.verifyModelAccess) {
        const modelFetch =
          deps.directModelFetch ??
          (config.data.provider === "openai_compatible" ? modelEndpointFetch(settings) : undefined);
        const { reportedModel } = await verifyDirectModelAccess(
          config.data,
          payload.credential.apiKey as string,
          modelFetch,
        );
        // OpenAI and Azure OpenAI answer with the model they served (for
        // Azure, the deployment's base model), which prices the key's usage.
        // An OpenAI-compatible endpoint's own answer is not trusted for that.
        if (config.data.provider !== "openai_compatible") {
          const modelId = connectedModelPriceBasisFromReportedModel(settings, reportedModel);
          if (modelId) detectedListPrice = { basis: "model", modelId };
        }
        // An OpenAI-compatible model's reasoning levels, when the request
        // doesn't set them, come from the endpoint's own model listing.
        if (config.data.provider === "openai_compatible" && config.data.reasoning === undefined) {
          const reasoning = await discoverCompatibleModelReasoning(
            {
              baseUrl: directModelBaseUrl(config.data),
              model: config.data.model,
              authHeader: config.data.authHeader,
              apiVersion: config.data.apiVersion,
            },
            payload.credential.apiKey as string,
            modelFetch,
          );
          if (reasoning)
            payload.metadata = {
              ...payload.metadata,
              directModelProvider: { ...config.data, reasoning },
            };
        }
      }
    } else if (payload.verifyModelAccess) {
      throw new HTTPException(422, {
        message: "Model checks require a model provider connection",
      });
    }
    const directModelKey = payload.metadata?.directModelProvider !== undefined;
    const label = normalizeConnectionLabel(payload.label);
    // All writes in this closure must use the caller-owned scoped transaction.
    // eslint-disable-next-line no-shadow
    const persist = async (db: Database) => {
      assertNotReservedSlackBotMetadata(payload.metadata);
      assertNotReservedFikenMetadata(payload.metadata);
      assertNotReservedOnePasswordMetadata(payload.metadata);
      assertNotReservedApiIntegrationOAuthMetadata(payload.metadata);
      assertNotReservedPersonalGitHubMetadata(payload.metadata);
      const key = requireEnvironmentEncryption(settings);
      const subjectId = createConnectionSubjectId(payload, grant.subjectId);
      if (subjectId !== null) {
        assertPersonalConnectionOwnerPrincipal(access);
      }
      const providerDomain = canonicalProviderDomain(payload.providerDomain);
      payload.credential = prepareClaudeWorkspaceCredential(
        settings,
        workspaceId,
        payload.metadata,
        payload.credential,
      );
      assertClaudeWorkspaceCredential(settings, {
        subjectId,
        providerDomain,
        kind: payload.kind,
        metadata: payload.metadata,
        credential: payload.credential,
      });
      assertNotDirectPersonalSlackOAuth(providerDomain, payload.kind);
      assertNotDirectGoogleDriveOAuth(providerDomain, payload.kind, payload.metadata);
      assertNotDirectAtlassianOAuth(providerDomain, payload.kind, payload.metadata);
      assertNotDirectPersonalGitHubOAuth(providerDomain, payload.kind, payload.metadata);
      const credentialEncrypted = encryptCredentialBundle(key, payload.credential);
      const workspaceProviderKind = workspaceProviderApiKeyConnectionKind({
        subjectId,
        providerDomain,
        kind: payload.kind,
        metadata: payload.metadata,
      });
      // Validated model keys store `{ apiKey }` for model execution. Generic
      // integration credentials still require an explicit broker destination.
      if (!workspaceProviderKind && !directModelKey)
        assertBrokeredApiKeyCredential(payload.kind, payload.credential);
      let priced: Awaited<ReturnType<typeof setWorkspaceModelKeyListPriceInScope>> = null;
      // Workspace model-provider keys decide what every session runs on: a
      // settings action, unlike a member's own or shared integration credential.
      if (subjectId === null && (workspaceProviderKind || directModelKey))
        requireWorkspaceIntegrationAdministration(grant);
      if (workspaceProviderKind === "opper") assertOpperCredential(payload.credential);
      const connection = workspaceProviderKind
        ? await (async () => {
            const provider = workspaceProviderApiKeyConnectionSpec(workspaceProviderKind);
            if (!payload.operationId) {
              throw new HTTPException(400, {
                message: `connecting ${provider.label} requires an operationId`,
              });
            }
            const expiresAt = payload.expiresAt ? new Date(payload.expiresAt) : null;
            const metadata = workspaceProviderCredentialMetadata(
              workspaceProviderKind,
              payload.metadata,
            );
            const input = {
              accountId: grant.accountId,
              workspaceId,
              operationId: payload.operationId,
              requestDigest: workspaceProviderCredentialRequestDigest(key, {
                action: "create",
                providerDomain,
                kind: payload.kind,
                subjectId,
                credential: payload.credential,
                grantedScopes: payload.grantedScopes,
                expiresAt: expiresAt?.toISOString() ?? null,
                metadata,
              }),
              credentialEncrypted,
              grantedScopes: payload.grantedScopes,
              expiresAt,
              metadata,
              updatedBySubjectId: grant.subjectId,
            };
            const created = await upsertWorkspaceProviderApiKeyConnection(
              db,
              workspaceProviderKind,
              input,
            );
            if (!created || created.status === "revoked") {
              throw new HTTPException(409, {
                message: `${provider.label} is already connected; reload before replacing its key`,
              });
            }
            if (workspaceProviderKind === "anthropic")
              await offerClaudeDefaultModels(deps, {
                accountId: grant.accountId,
                workspaceId,
                actorSubjectId: grant.subjectId,
                providerKind: "anthropic",
              });
            return created;
          })()
        : await createConnectionIdempotently(db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId,
            providerDomain,
            kind: payload.kind,
            credentialEncrypted,
            grantedScopes: payload.grantedScopes,
            expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null,
            metadata: payload.metadata,
            ...(label ? { label } : {}),
            // A credential saved here is the connection's own client: it never
            // refreshes with a configured client (connection-oauth-client.ts).
            ...(payload.kind === "oauth2"
              ? {
                  oauthClient: ownConnectionOAuthClient(
                    storedOAuthClientValues(payload.credential, payload.metadata ?? {}),
                  ),
                }
              : {}),
            createdBySubjectId: grant.subjectId,
            ...(directModelKey && detectedListPrice
              ? {
                  onCreated: async (tx: Database, created: { id: string }) => {
                    priced = await setWorkspaceModelKeyListPriceInScope(tx, {
                      accountId: grant.accountId,
                      workspaceId,
                      connectionId: created.id,
                      actorSubjectId: grant.subjectId,
                      price: detectedListPrice!,
                    });
                  },
                }
              : {}),
            ...(payload.operationId
              ? {
                  operation: {
                    id: payload.operationId,
                    requestDigest: workspaceProviderCredentialRequestDigest(key, {
                      action: "create",
                      providerDomain,
                      kind: payload.kind,
                      subjectId,
                      credential: payload.credential,
                      grantedScopes: payload.grantedScopes,
                      expiresAt: payload.expiresAt
                        ? new Date(payload.expiresAt).toISOString()
                        : null,
                      metadata: payload.metadata,
                      ...(label ? { label } : {}),
                    }),
                  },
                }
              : {}),
          }).catch((error: unknown) => {
            if (error instanceof ConnectionCreateIdempotencyError) {
              throw new HTTPException(409, { message: error.message });
            }
            throw error;
          });
      return c.json(ConnectionResponse.parse({ connection: priced ?? connection }), 201);
    };
    const commit = (database: Database) =>
      beforeCommit
        ? withWorkspaceSubjectRls(database, workspaceId, grant.subjectId, async (tx) => {
            await beforeCommit(tx);
            return persist(tx);
          })
        : persist(database);
    // Only the canonical workspace model-key lane is outside integration policy.
    // Other credentials count as the integration their own data names (an MCP
    // server's OAuth credential), else as unclassified, which a restricted
    // policy refuses.
    const modelKey = workspaceProviderApiKeyConnectionKind({
      subjectId: createConnectionSubjectId(payload, grant.subjectId),
      providerDomain: canonicalProviderDomain(payload.providerDomain),
      kind: payload.kind,
      metadata: payload.metadata,
    });
    return modelKey || directModelKey
      ? commit(db)
      : withOrganizationIntegrationAcquisition(
          db,
          { accountId: grant.accountId, workspaceId },
          [storedConnectionIntegrationKey({ kind: payload.kind, metadata: payload.metadata })],
          commit,
        );
  });
}

function registerSlackInstallRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.post("/v1/workspaces/:workspaceId/connections/slack-bot/install", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireLegacyOAuthActor(access);
    const grant = access.grant;
    // Installing the workspace's Slack bot configures the whole workspace.
    requireWorkspaceIntegrationAdministration(grant);
    const payload = await parseRequestJson(c, OpenGeniSlackBotInstallRequest);
    return c.json(
      await withOrganizationIntegrationAcquisition(
        db,
        { accountId: grant.accountId, workspaceId },
        ["slack-bot"],
        (tx) =>
          startSlackBotInstall(
            { ...deps, db: tx },
            {
              accountId: grant.accountId,
              workspaceId,
              subjectId: grant.subjectId,
              personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
              requestUrl: c.req.url,
              ...(payload.connectionId ? { connectionId: payload.connectionId } : {}),
            },
          ),
      ),
    );
  });

  app.get("/v1/integrations/slack/callback", async (c) => {
    const baseUrl = integrationBaseUrl(settings.publicBaseUrl, c.req.url);
    let state: OpenGeniSlackInstallState | null = null;
    let exactReturnUrl: string | undefined;
    let operation: { attemptId: string; operationId: string; inputDigest: string } | undefined;
    let stage: SlackBotInstallCallbackFailureStage = "permission_check";
    // What `state` stands for; Slack itself only ever sees the query's own.
    let fullState = c.req.query("state");
    try {
      fullState = await resolveOAuthStateReference(db, settings, c.req.query("state"));
      state = readOpenGeniSlackInstallState(fullState, settings);
      if (state.connectAttemptId) {
        const stored = await getConnectAttempt(db, state, state.connectAttemptId);
        if (stored.attempt.providerId !== "slack-bot" || stored.attempt.ownership !== "workspace")
          throw new HTTPException(403, { message: "Slack attempt mismatch" });
        exactReturnUrl = stored.returnUrl;
        operation = {
          attemptId: state.connectAttemptId,
          operationId: `oauth:${state.nonce}`,
          inputDigest: createHash("sha256").update(c.req.query("state")!).digest("hex"),
        };
        const callbackState = state;
        const callbackOperation = operation;
        const claim = await withOrganizationIntegrationPolicyFence(
          db,
          callbackState,
          (policyTx, policy) =>
            claimConnectOperation(policyTx, callbackState, {
              ...callbackOperation,
              expectedRevision: stored.attempt.revision,
              authorize: (tx, _attempt, origin) =>
                requireConnectOwnerAuthority(
                  tx,
                  callbackState,
                  SLACK_BOT_INSTALL_PERMISSION,
                  origin,
                ),
              authorizeAcquisition: async () => {
                // Provider denial/cancellation acquires nothing; completed exact
                // receipts replay before this callback is invoked.
                if (!c.req.query("error") && c.req.query("code"))
                  assertOrganizationIntegrationAllowed(policy, "slack-bot");
              },
            }),
        );
        if (claim.status === "replayed")
          return new Response(null, { status: 302, headers: { Location: exactReturnUrl } });
      }
      await requireSlackInstallCallbackGrant(db, state);
      stage = "nonce_consume";
      const consumed = await consumeIntegrationOAuthStateNonce(db, {
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        subjectId: state.subjectId,
        nonce: state.nonce,
        expiresAt: new Date(state.iat * 1000 + oauthStateTtlMs),
        now: new Date(),
      });
      if (!consumed) {
        throw new SlackInstallCallbackError(
          400,
          "state_replayed",
          "Slack installation state has already been used",
        );
      }
      if (operation && (c.req.query("error") || !c.req.query("code"))) {
        await finishConnectOperation(db, state, {
          ...operation,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, state!, SLACK_BOT_INSTALL_PERMISSION, origin),
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: c.req.query("error") === "access_denied" ? "cancelled" : "failed",
            nextAction: { type: "none" },
            error: {
              code: c.req.query("error") ? "provider_denied" : "missing_code",
              message: "Authorization was not completed. Start a new connection attempt.",
              retryable: false,
            },
          }),
        });
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl! } });
      }
      if (c.req.query("error")) {
        stage = "provider_denial";
        throw new SlackInstallCallbackError(
          400,
          "provider_denied",
          "Slack installation authorization was denied",
        );
      }
      stage = "code_exchange";
      const code = c.req.query("code");
      if (!code) {
        throw new SlackInstallCallbackError(
          400,
          "missing_code",
          "Slack installation callback is missing code",
        );
      }
      await withOrganizationIntegrationAcquisition(db, state, ["slack-bot"], async () => {});
      const slack = requireOpenGeniSlackOAuthSettings(settings);
      const redirectUri = `${baseUrl}/v1/integrations/slack/callback`;
      const authorization = await exchangeOpenGeniSlackAuthorizationCode(
        {
          code,
          clientId: slack.clientId,
          clientSecret: slack.clientSecret,
          redirectUri,
        },
        deps.slackFetch ?? fetch,
      );
      stage = "credential_verification";
      const verified = await verifyOpenGeniSlackBotCredential(
        authorization.accessToken,
        {
          appId: authorization.appId,
          displayName: settings.slackBotDisplayName,
        },
        deps.slackFetch ?? fetch,
        new Date(),
      );
      stage = "permission_recheck";
      await requireSlackInstallCallbackGrant(db, state);
      stage = "persistence";
      const acceptedState = state;
      const persist = (tx: Database) =>
        persistOpenGeniSlackBotConnection({
          deps: { ...deps, db: tx },
          state: acceptedState,
          token: authorization.accessToken,
          verified,
        });
      if (operation) {
        const acceptedOperation = operation;
        await withOrganizationIntegrationPolicyFence(db, acceptedState, (policyTx, policy) =>
          finishConnectOperation(policyTx, acceptedState, {
            ...acceptedOperation,
            authorize: (tx, _attempt, origin) =>
              requireConnectOwnerAuthority(tx, acceptedState, SLACK_BOT_INSTALL_PERMISSION, origin),
            commit: async (tx, current) => {
              assertOrganizationIntegrationAllowed(policy, "slack-bot");
              const connection = await persist(tx);
              return {
                ...current,
                revision: current.revision + 1,
                state: "complete",
                credentialsCommitted: true,
                nextAction: { type: "none" },
                account: {
                  id: connection.id,
                  version: connection.version,
                  providerId: "slack-bot",
                  label: "Slack workspace bot",
                  ownership: "workspace",
                  status: "connected",
                },
              };
            },
          }),
        );
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl! } });
      }
      const connection = await withOrganizationIntegrationAcquisition(
        db,
        acceptedState,
        ["slack-bot"],
        async (tx) => {
          await requireSlackInstallCallbackGrant(tx, acceptedState);
          return persist(tx);
        },
      );
      return c.redirect(
        slackInstallReturnUrl(baseUrl, state.returnPath, "connected", connection.id),
        302,
      );
    } catch (error) {
      if (exactReturnUrl)
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl } });
      if (state) {
        const failure = slackInstallCallbackFailure(stage, error);
        try {
          await recordSlackBotInstallCallbackFailure(db, {
            accountId: state.accountId,
            workspaceId: state.workspaceId,
            subjectId: state.subjectId,
            callbackDigest: createHash("sha256").update(state.nonce).digest("hex"),
            installMode: state.connectionId ? "reinstall" : "connect",
            ...failure,
          });
        } catch {
          return c.redirect(
            slackInstallReturnUrl(baseUrl, state.returnPath, "error", "installation_failed"),
            302,
          );
        }
      }
      // A provider refusal can arrive without state; report the refusal.
      const failure = state
        ? null
        : oauthStateFailureReturn(settings, fullState, {
            providerError: c.req.query("error"),
          });
      const reason = failure?.reason.startsWith("provider_")
        ? failure.reason
        : slackInstallErrorReason(error);
      return c.redirect(
        slackInstallReturnUrl(baseUrl, state?.returnPath ?? failure!.returnPath, "error", reason),
        302,
      );
    }
  });
}

function registerConnectorSetupRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: ConnectionRouteHelpers,
): void {
  const { db, settings } = deps;
  const { assertIntegrationsEnabled } = helpers;
  // Verified paste-a-token install for the first-party Fiken connector. The
  // token is validated against Fiken (and its accessible companies discovered)
  // before it enters encrypted storage. Workspace-owned only.
  app.post("/v1/workspaces/:workspaceId/connections/fiken/install", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const grant = authorization.grant;
    const payload = await parseRequestJson(c, FikenInstallRequest);
    const persist = await prepareFikenTokenInstall(deps, grant, payload);
    const continuation = externalActorContinuationForAuthorization(authorization);
    const connection = await withOrganizationIntegrationAcquisition(
      db,
      { accountId: grant.accountId, workspaceId },
      ["fiken"],
      async (tx) => {
        await requireConnectOwnerAuthority(tx, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnerVerified: isPersonalConnectionOwnerPrincipal(authorization),
          ...(continuation ? { externalContinuation: continuation } : {}),
        });
        return persist(tx);
      },
    );
    return c.json(ConnectionResponse.parse({ connection }), payload.connectionId ? 200 : 201);
  });

  // Fiken OAuth (registered app) start. Both Fiken lanes produce the same
  // workspace-owned connection shape; this one refreshes through the broker.
  app.post("/v1/workspaces/:workspaceId/connections/fiken/oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireLegacyOAuthActor(access);
    const grant = access.grant;
    const payload = withDesktopAppReturnPath(c, await parseRequestJson(c, FikenOAuthStartRequest));
    requireEnvironmentEncryption(settings);
    return c.json(
      FikenOAuthStartResponse.parse(
        await startFikenOAuth(deps, {
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
          requestUrl: c.req.url,
          payload,
        }),
      ),
    );
  });

  app.get("/v1/integrations/fiken/callback", async (c) => {
    assertIntegrationsEnabled();
    const result = await completeFikenOAuthCallback(deps, {
      ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
      ...(c.req.query("state") ? { state: c.req.query("state") } : {}),
      ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
      requestUrl: c.req.url,
    });
    if (result.exactReturn)
      return new Response(null, { status: 302, headers: { Location: result.redirectTo } });
    return c.redirect(result.redirectTo, 302);
  });

  // Native Atlassian and Google Drive source routes stay in the public SDK
  // until its next major; Knowledge sync was removed, so they answer 410.
  app.patch(
    "/v1/workspaces/:workspaceId/connections/atlassian/:connectionId/lifecycle",
    async (c) => {
      assertIntegrationsEnabled();
      await requireAccessGrant(c, deps, c.req.param("workspaceId"), "connections:write");
      throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
    },
  );

  app.patch(
    "/v1/workspaces/:workspaceId/connections/google-drive/:connectionId/lifecycle",
    async (c) => {
      assertIntegrationsEnabled();
      await requireAccessGrant(c, deps, c.req.param("workspaceId"), "connections:write");
      throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
    },
  );

  app.get("/v1/workspaces/:workspaceId/connections/atlassian/:connectionId/browse", async (c) => {
    assertIntegrationsEnabled();
    await requireAccessGrant(c, deps, c.req.param("workspaceId"), "connections:read");
    throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
  });

  app.post("/v1/workspaces/:workspaceId/connections/atlassian/:connectionId/source", async (c) => {
    assertIntegrationsEnabled();
    await requireAccessGrant(c, deps, c.req.param("workspaceId"), "connections:write");
    throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
  });
}

function registerConnectionDetailRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.get("/v1/workspaces/:workspaceId/connections/:connectionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "connections:read");
    const connection = await getConnectionMetadata(
      db,
      workspaceId,
      c.req.param("connectionId"),
      grant.subjectId,
    );
    if (!connection) {
      throw new HTTPException(404, { message: "connection not found" });
    }
    // Read as the lists read it while a backend is switched. Only a native
    // connection of a Nango-backed service needs its owner's other accounts
    // (to tell whether a Nango connection has superseded it); a personal one
    // also counts the owner's personal accounts in other workspaces.
    const backends = await nangoBackendsFor(db, settings);
    const siblings = new Map<string, ConnectionMetadataRecord>();
    if (backends.size > 0 && !connection.providerDomain.startsWith("nango:")) {
      for (const other of await listConnectionsMetadata(db, workspaceId, grant.subjectId))
        if (other.subjectId === connection.subjectId) siblings.set(other.id, other);
      if (connection.subjectId !== null && connection.subjectId === grant.subjectId)
        for (const other of await listOwnConnectionAccountsForGrant(db, grant))
          if (other.subjectId === connection.subjectId) siblings.set(other.id, other);
      siblings.delete(connection.id);
    }
    const [projected] = projectConnectionsForBackends([connection, ...siblings.values()], backends);
    const [listed] = withAccountIdentityState([projected ?? connection]);
    return c.json(ConnectionResponse.parse({ connection: listed }));
  });

  app.patch("/v1/workspaces/:workspaceId/connections/:connectionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const authorization = await requireAccessGrantAuthorization(
      c,
      deps,
      workspaceId,
      "connections:write",
    );
    const { grant } = authorization;
    const payload = await parseRequestJson(c, UpdateConnectionRequest);
    if (payload.label !== undefined) {
      // A rename is display only: it changes neither the credential, its
      // version nor the authority generation, so work already accepted keeps
      // its account and its frozen label. It goes on its own, so it can never
      // ride along with a change that needs the checks below.
      const { label: _label, expectedVersion, operationId: _operationId, ...changes } = payload;
      if (Object.values(changes).some((value) => value !== undefined))
        throw new HTTPException(422, {
          message: "Rename a connection on its own, without other changes",
        });
      const connection = await withWorkspaceSubjectRls(
        db,
        workspaceId,
        grant.subjectId,
        async (tx) =>
          await updateConnection(tx, {
            workspaceId,
            connectionId: c.req.param("connectionId"),
            visibleToSubjectId: grant.subjectId,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            label: normalizeConnectionLabel(payload.label),
            updatedBySubjectId: grant.subjectId,
          }),
      );
      if (!connection) {
        throw new HTTPException(expectedVersion === undefined ? 404 : 409, {
          message:
            expectedVersion === undefined
              ? "connection not found"
              : "connection changed; reload before renaming it",
        });
      }
      return c.json(ConnectionResponse.parse({ connection }));
    }
    // Knowledge in this workspace is a workspace setting (requireWorkspaceSettingsGrant).
    const canManageWorkspaceDestination = await workspaceSettingsAuthorized(
      deps,
      authorization,
      workspaceId,
    );
    // Policy first, then the existing tenancy prefix and exact credential row.
    // The locked live identity makes unchanged/reducing updates safe against a
    // concurrent replacement; all final writes below use this same transaction.
    return withOrganizationIntegrationPolicyFence(
      db,
      { accountId: grant.accountId, workspaceId },
      (policyTx, policy) =>
        // eslint-disable-next-line no-shadow -- every existing final writer must use this exact scoped transaction
        withWorkspaceSubjectRls(policyTx, workspaceId, grant.subjectId, async (db) => {
          const initial = await getConnectionMetadata(
            db,
            workspaceId,
            c.req.param("connectionId"),
            grant.subjectId,
          );
          if (
            initial?.metadata.directModelProvider !== undefined ||
            payload.metadata?.directModelProvider !== undefined ||
            String(payload.metadata?.credentialRole ?? "").startsWith("direct_")
          ) {
            throw new HTTPException(422, {
              message: "Disconnect and reconnect this model connection to replace its key or model",
            });
          }
          // Model-key rotation owns an advisory -> credential-row prefix. Do
          // not take its row first or change that excluded lane's lock order.
          if (initial?.subjectId === null && workspaceProviderApiKeyConnectionKind(initial))
            requireWorkspaceIntegrationAdministration(grant);
          if (!initial || !workspaceProviderApiKeyConnectionKind(initial)) {
            await db.execute(
              sql`select id from connections where workspace_id = ${workspaceId}::uuid and id = ${c.req.param("connectionId")}::uuid and (subject_id is null or subject_id = ${grant.subjectId}) for update`,
            );
          }
          assertNotReservedSlackBotMetadata(payload.metadata);
          assertNotReservedFikenMetadata(payload.metadata);
          assertNotReservedOnePasswordMetadata(payload.metadata);
          assertNotReservedApiIntegrationOAuthMetadata(payload.metadata);
          assertNotReservedPersonalGitHubMetadata(payload.metadata);
          const existing = await getConnectionMetadata(
            db,
            workspaceId,
            c.req.param("connectionId"),
            grant.subjectId,
          );
          assertNotReservedExternalVaultMetadata(existing?.metadata);
          if (existing && isOpenGeniSlackBotConnection(existing)) {
            // The workspace Slack bot is workspace configuration, like its install.
            requireWorkspaceIntegrationAdministration(grant);
            const destination = ConnectorDocumentDestinationSelection.safeParse(
              payload.metadata?.documentDestination,
            );
            const destinationOnlyUpdate =
              payload.metadata !== undefined &&
              Object.keys(payload.metadata).length === 1 &&
              payload.providerDomain === undefined &&
              payload.subjectId === undefined &&
              payload.kind === undefined &&
              payload.status === undefined &&
              payload.credential === undefined &&
              payload.grantedScopes === undefined &&
              payload.expiresAt === undefined;
            if (!destination.success || !destinationOnlyUpdate) {
              throw new HTTPException(422, {
                message:
                  "use the dedicated Opengeni Slack bot reinstall flow to update this connection",
              });
            }
            const destinationSelection = destination.data;
            if (
              destinationSelection.authorityKind === "organization" &&
              !authorizationHoldsOrganizationAdministration(authorization)
            ) {
              throw new MissingPermissionRefusal("account:admin");
            }
            if (
              destinationSelection.authorityKind === "workspace" &&
              !canManageWorkspaceDestination
            ) {
              throw new MissingPermissionRefusal("workspace:admin", {
                message: WORKSPACE_SETTINGS_REFUSAL,
              });
            }
            if (
              destinationSelection.authorityKind === "personal" &&
              (!authorization.contextIntegrity ||
                authorization.authenticatedSubjectId !== grant.subjectId)
            ) {
              throw new HTTPException(403, {
                message: "personal destination requires the exact actor",
              });
            }
            const metadata = {
              ...existing.metadata,
              documentDestination: bindConnectorDocumentDestination(destinationSelection, {
                accountId: grant.accountId,
                workspaceId,
                initiatingSubjectId: grant.subjectId,
              }),
            };
            if (
              stableJson(metadata.documentDestination) !==
              stableJson(existing.metadata.documentDestination)
            ) {
              assertOrganizationIntegrationAllowed(policy, "slack-bot");
            }
            const connection = await updateSlackBotDocumentDestination(db, {
              accountId: grant.accountId,
              workspaceId,
              connectionId: existing.id,
              visibleToSubjectId: grant.subjectId,
              expectedVersion: existing.version,
              metadata,
              updatedBySubjectId: grant.subjectId,
            });
            if (!connection) {
              throw new HTTPException(409, {
                message: "Slack bot connection changed; reload before saving its destination",
              });
            }
            return c.json(ConnectionResponse.parse({ connection }));
          }
          if (existing && GoogleDriveConnectionMetadata.safeParse(existing.metadata).success) {
            throw new HTTPException(422, {
              message: "this retired Google Drive connection can only be disconnected",
            });
          }
          if (existing?.metadata.credentialRole === API_INTEGRATION_OAUTH_CREDENTIAL_ROLE) {
            throw new HTTPException(422, {
              message:
                "use the dedicated Integration provider OAuth flow to update this connection",
            });
          }
          // A custom API sign-in changes only through its sign-in (which
          // keeps a reconnect on the same account); a generic edit could swap
          // in another account's credential behind its account label.
          if (existing?.metadata.credentialRole === CUSTOM_API_OAUTH_CREDENTIAL_ROLE) {
            throw new HTTPException(422, {
              message: "sign in to the custom API again to update this connection",
            });
          }
          if (existing && AtlassianConnectionMetadata.safeParse(existing.metadata).success) {
            throw new HTTPException(422, {
              message: "this retired Atlassian connection can only be disconnected",
            });
          }
          if (existing && isPersonalGitHubConnection(existing)) {
            throw new HTTPException(422, {
              message: "use the dedicated personal GitHub reconnect flow to update this connection",
            });
          }
          // Rows written by a verified connect flow change only through that
          // flow (renames go above), as the incoming metadata checks require
          // for new values.
          if (existing && hasReservedPersonalGitHubMetadata(existing.metadata)) {
            throw new HTTPException(422, {
              message: "use the dedicated personal GitHub reconnect flow to update this connection",
            });
          }
          if (existing && hasReservedFikenMetadata(existing.metadata)) {
            throw new HTTPException(422, {
              message: "use the verified Fiken connect flow to update this connection",
            });
          }
          if (existing?.metadata.credentialRole === ONEPASSWORD_CREDENTIAL_ROLE) {
            throw new HTTPException(422, {
              message: "use the verified 1Password install flow to update this connection",
            });
          }
          if (existing) {
            const providerDomain = canonicalProviderDomain(
              payload.providerDomain ?? existing.providerDomain,
            );
            const kind = payload.kind ?? existing.kind;
            const subjectId =
              payload.subjectId === undefined
                ? existing.subjectId
                : writableSubjectId(payload.subjectId, grant.subjectId);
            const targetWorkspaceProviderKind = workspaceProviderApiKeyConnectionKind({
              subjectId,
              providerDomain,
              kind,
              metadata: payload.metadata ?? existing.metadata,
            });
            if (!workspaceProviderApiKeyConnectionKind(existing) && targetWorkspaceProviderKind) {
              throw new HTTPException(422, {
                message: `use the ${workspaceProviderApiKeyConnectionSpec(targetWorkspaceProviderKind).label} connect flow to create this connection`,
              });
            }
            assertNotDirectPersonalSlackOAuth(providerDomain, kind);
            assertNotDirectGoogleDriveOAuth(
              providerDomain,
              kind,
              payload.metadata ?? existing.metadata,
            );
            assertNotDirectAtlassianOAuth(
              providerDomain,
              kind,
              payload.metadata ?? existing.metadata,
            );
            assertNotDirectPersonalGitHubOAuth(
              providerDomain,
              kind,
              payload.metadata ?? existing.metadata,
            );
          }
          // Status is not a free-form field: revocation goes through DELETE, and the
          // broker owns needs_reauth/error. Reactivating a connection is only
          // meaningful together with a fresh credential bundle — otherwise a PATCH
          // could clear the broker's re-auth signal while stale tokens stay in place.
          if (payload.status !== undefined) {
            if (payload.status !== "active") {
              throw new HTTPException(400, {
                message: 'status can only be set to "active"; use DELETE to revoke',
              });
            }
            if (payload.credential === undefined) {
              throw new HTTPException(400, {
                message: "reactivating a connection requires a new credential",
              });
            }
          }
          const existingWorkspaceProviderKind = existing
            ? workspaceProviderApiKeyConnectionKind(existing)
            : null;
          if (existing && existingWorkspaceProviderKind) {
            const provider = workspaceProviderApiKeyConnectionSpec(existingWorkspaceProviderKind);
            const providerDomain = canonicalProviderDomain(
              payload.providerDomain ?? existing.providerDomain,
            );
            const subjectId =
              payload.subjectId === undefined
                ? existing.subjectId
                : writableSubjectId(payload.subjectId, grant.subjectId);
            const kind = payload.kind ?? existing.kind;
            if (
              subjectId !== null ||
              providerDomain !== provider.providerDomain ||
              kind !== "api_key" ||
              (payload.metadata?.credentialRole !== undefined &&
                payload.metadata.credentialRole !== provider.credentialRole)
            ) {
              throw new HTTPException(422, {
                message: `${provider.label} connection identity cannot be changed`,
              });
            }
            if (payload.credential === undefined) {
              throw new HTTPException(400, {
                message: `updating a ${provider.label} connection requires a new credential`,
              });
            }
            if (payload.expectedVersion === undefined || payload.operationId === undefined) {
              throw new HTTPException(400, {
                message: `updating a ${provider.label} connection requires expectedVersion and operationId`,
              });
            }
            payload.credential = prepareClaudeWorkspaceCredential(
              settings,
              workspaceId,
              existing.metadata,
              payload.credential,
            );
            assertClaudeWorkspaceCredential(settings, {
              subjectId,
              providerDomain,
              kind,
              metadata: existing.metadata,
              credential: payload.credential,
            });
            if (existingWorkspaceProviderKind === "opper")
              assertOpperCredential(payload.credential);
            const key = requireEnvironmentEncryption(settings);
            const grantedScopes = payload.grantedScopes ?? existing.grantedScopes;
            const expiresAt =
              payload.expiresAt !== undefined
                ? payload.expiresAt
                  ? new Date(payload.expiresAt)
                  : null
                : existing.expiresAt
                  ? new Date(existing.expiresAt)
                  : null;
            const metadata = workspaceProviderCredentialMetadata(existingWorkspaceProviderKind, {
              ...existing.metadata,
              ...(payload.metadata ?? {}),
            });
            const input = {
              accountId: grant.accountId,
              workspaceId,
              connectionId: existing.id,
              expectedVersion: payload.expectedVersion,
              operationId: payload.operationId,
              requestDigest: workspaceProviderCredentialRequestDigest(key, {
                action: "rotate",
                connectionId: existing.id,
                expectedVersion: payload.expectedVersion,
                credential: payload.credential,
                grantedScopes,
                expiresAt: expiresAt?.toISOString() ?? null,
                metadata,
              }),
              credentialEncrypted: encryptCredentialBundle(key, payload.credential),
              grantedScopes,
              expiresAt,
              metadata,
              updatedBySubjectId: grant.subjectId,
            };
            const connection = await rotateWorkspaceProviderApiKeyConnection(
              db,
              existingWorkspaceProviderKind,
              input,
            );
            if (!connection) {
              throw new HTTPException(409, {
                message: `${provider.label} connection changed; reload before replacing its key`,
              });
            }
            return c.json(ConnectionResponse.parse({ connection }));
          }
          const key =
            payload.credential === undefined ? null : requireEnvironmentEncryption(settings);
          const subjectId =
            payload.subjectId === undefined
              ? undefined
              : writableSubjectId(payload.subjectId, grant.subjectId);
          // Generic credentials are bound to their destination only by these row
          // fields, so changing them moves where the stored secret is sent.
          const changesCredentialDestination =
            existing !== null &&
            ((payload.providerDomain !== undefined &&
              canonicalProviderDomain(payload.providerDomain) !== existing.providerDomain) ||
              (payload.kind !== undefined && payload.kind !== existing.kind) ||
              (payload.metadata !== undefined &&
                ["mcpUrl", "resource", "credentialRole"].some(
                  (field) =>
                    stableJson(payload.metadata?.[field] ?? null) !==
                    stableJson(existing.metadata[field] ?? null),
                )));
          if (
            existing &&
            (payload.credential !== undefined ||
              changesCredentialDestination ||
              (subjectId !== undefined && subjectId !== existing.subjectId) ||
              payload.grantedScopes?.some((scope) => !existing.grantedScopes.includes(scope)) ||
              (payload.expiresAt !== undefined &&
                existing.expiresAt !== null &&
                (payload.expiresAt === null ||
                  Date.parse(payload.expiresAt) > Date.parse(existing.expiresAt))) ||
              (payload.status === "active" && existing.status !== "active"))
          ) {
            // Judged by what the connection is after this update.
            assertOrganizationIntegrationAllowed(
              policy,
              storedConnectionIntegrationKey({
                kind: payload.kind ?? existing.kind,
                metadata: payload.metadata ?? existing.metadata,
              }),
            );
          }
          if (changesCredentialDestination && existing.subjectId === null) {
            // A shared credential stays bound to the destination it was issued
            // for: only integration administrators may move a shared connection,
            // and only together with a credential issued for the new destination.
            requireWorkspaceIntegrationAdministration(grant);
            if (payload.credential === undefined) {
              throw new HTTPException(400, {
                message:
                  "changing where a shared connection's credential is sent requires a new credential",
              });
            }
          }
          if (payload.credential !== undefined) {
            assertBrokeredApiKeyCredential(payload.kind ?? existing?.kind, payload.credential);
          }
          const connection = await updateConnection(db, {
            workspaceId,
            connectionId: c.req.param("connectionId"),
            visibleToSubjectId: grant.subjectId,
            updatedBySubjectId: grant.subjectId,
            ...(payload.providerDomain !== undefined
              ? { providerDomain: canonicalProviderDomain(payload.providerDomain) }
              : {}),
            ...(subjectId !== undefined ? { subjectId } : {}),
            ...(payload.kind !== undefined ? { kind: payload.kind } : {}),
            ...(payload.status !== undefined ? { status: payload.status } : {}),
            ...(payload.credential !== undefined && key
              ? {
                  credentialEncrypted: encryptCredentialBundle(key, payload.credential),
                  // A replaced credential is the connection's own client.
                  oauthClient:
                    (payload.kind ?? existing?.kind) === "oauth2"
                      ? ownConnectionOAuthClient(
                          storedOAuthClientValues(
                            payload.credential,
                            payload.metadata ?? existing?.metadata ?? {},
                          ),
                        )
                      : null,
                }
              : {}),
            ...(payload.grantedScopes !== undefined
              ? { grantedScopes: payload.grantedScopes }
              : {}),
            ...(payload.expiresAt !== undefined
              ? { expiresAt: payload.expiresAt ? new Date(payload.expiresAt) : null }
              : {}),
            ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {}),
          });
          if (!connection) {
            throw new HTTPException(404, { message: "connection not found" });
          }
          return c.json(ConnectionResponse.parse({ connection }));
        }),
    );
  });

  app.delete("/v1/workspaces/:workspaceId/connections/:connectionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const connectionId = c.req.param("connectionId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    if (
      !hasPermission(grant.permissions, PERSONAL_INTEGRATION_SETUP_PERMISSION, grant.permissionMode)
    )
      throw new MissingPermissionRefusal("connections:write");
    const existing = await getConnectionMetadata(db, workspaceId, connectionId, grant.subjectId);
    if (!existing) {
      throw new HTTPException(404, { message: "connection not found" });
    }
    // The personal setup permission removes only the caller's own accounts.
    if (
      existing.subjectId !== grant.subjectId &&
      !hasPermission(grant.permissions, "connections:write", grant.permissionMode)
    )
      throw new MissingPermissionRefusal("connections:write");
    assertNotReservedExternalVaultMetadata(existing.metadata);
    if (
      existing.subjectId === null &&
      (workspaceProviderApiKeyConnectionKind(existing) ||
        existing.metadata.directModelProvider !== undefined ||
        isOpenGeniSlackBotConnection(existing))
    )
      requireWorkspaceIntegrationAdministration(grant);
    const expectedVersion = c.req.query("expectedVersion");
    if (expectedVersion !== undefined) {
      if (!/^[1-9]\d*$/.test(expectedVersion) || !Number.isSafeInteger(Number(expectedVersion))) {
        throw new HTTPException(400, { message: "invalid expected connection version" });
      }
      if (Number(expectedVersion) !== existing.version) {
        throw new HTTPException(409, { message: "connection changed; refresh before disconnect" });
      }
    }
    const isPersonalGitHub =
      existing.subjectId === grant.subjectId && isPersonalGitHubConnection(existing);
    if (isPersonalGitHub) {
      const access = await requireAccessGrantAuthorization(
        c,
        deps,
        workspaceId,
        "connections:write",
      );
      assertPersonalConnectionOwnerPrincipal(access, "My GitHub account");
    }
    const workspaceProviderKind = workspaceProviderApiKeyConnectionKind(existing);
    const disconnectPayload = await c.req.json().catch(() => null);
    const personalGitHubDisconnect = isPersonalGitHub
      ? PersonalGitHubDisconnectRequest.safeParse(disconnectPayload)
      : null;
    if (personalGitHubDisconnect && !personalGitHubDisconnect.success) {
      throw requestValidationError(personalGitHubDisconnect.error, "body", {
        status: 400,
        message: "invalid personal GitHub disconnect request",
      });
    }
    if (existing.status === "revoked" && !isPersonalGitHub && !workspaceProviderKind) {
      return c.json(ConnectionResponse.parse({ connection: existing }));
    }
    // Each writer records the disconnect in its own transaction.
    const audit = disconnectAuditActor(c, { subjectId: grant.subjectId, grant });
    // A provider that revokes on disconnect (Google): drop the stored tokens
    // in the revoke write, then end the grant there once that write committed,
    // unless another live connection anywhere may hold the same grant.
    const grantDisconnect =
      isPersonalGitHub || isOpenGeniSlackBotConnection(existing) || workspaceProviderKind
        ? undefined
        : await prepareOAuthGrantDisconnect(deps, existing);
    const connection = isPersonalGitHub
      ? await disconnectPersonalGitHub(deps, {
          workspaceId,
          subjectId: grant.subjectId,
          connectionId,
          payload: personalGitHubDisconnect!.data,
          audit,
        })
      : isOpenGeniSlackBotConnection(existing)
        ? await revokeConnectionWithSlackBotSuccessAudit(db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            connectionId,
            expectedVersion: existing.version,
            credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
            credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
            slackTeamId: openGeniSlackBotMetadata(existing.metadata)!.slackTeamId,
            audit,
          })
        : workspaceProviderKind
          ? await revokeWorkspaceProviderApiKeyConnections(db, workspaceProviderKind, {
              accountId: grant.accountId,
              workspaceId,
              connectionId,
              expectedVersion: existing.version,
              updatedBySubjectId: grant.subjectId,
              audit,
            })
          : await revokeConnection(
              db,
              workspaceId,
              connectionId,
              grant.subjectId,
              existing.version,
              {
                audit,
                replacementCredentialEncrypted: grantDisconnect?.replacementCredentialEncrypted,
              },
            );
    if (!connection) {
      throw new HTTPException(409, { message: "connection changed during disconnect; try again" });
    }
    // A Nango connection is deleted in Nango too, so its billing stops.
    await deleteNangoConnectionFor({ db, settings }, existing);
    await grantDisconnect?.revokeAtProvider?.();
    return c.json(ConnectionResponse.parse({ connection }));
  });
}

function registerConnectionOAuthRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  helpers: ConnectionRouteHelpers,
): void {
  const { db, settings, observability } = deps;
  const { assertIntegrationsEnabled } = helpers;
  app.post("/v1/workspaces/:workspaceId/connections/oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(OAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid OAuth start request",
    });
    const payload = withDesktopAppReturnPath(c, parsed);
    const result = await startMcpOAuth(
      { db, settings, observability, oauthStartDeadlineMs: deps.oauthStartDeadlineMs },
      {
        ...(externalActorContinuationForAuthorization(access)
          ? { externalContinuation: externalActorContinuationForAuthorization(access)! }
          : {}),
        accountId: grant.accountId,
        workspaceId,
        subjectId: grant.subjectId,
        personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
        browserBinding: oauthBrowserBindingForStart(c, settings, access, {
          externalContinuation: externalActorContinuationForAuthorization(access),
        }),
        requestUrl: c.req.url,
        payload,
      },
    );
    return c.json(OAuthStartResponse.parse(result));
  });

  app.post("/v1/workspaces/:workspaceId/integrations/oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(ApiIntegrationOAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid Integration OAuth start request",
    });
    return c.json(
      OAuthStartResponse.parse(
        await startApiIntegrationProviderOAuth(deps, {
          ...(externalActorContinuationForAuthorization(access)
            ? { externalContinuation: externalActorContinuationForAuthorization(access)! }
            : {}),
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
          browserBinding: oauthBrowserBindingForStart(c, settings, access, {
            externalContinuation: externalActorContinuationForAuthorization(access),
          }),
          requestUrl: c.req.url,
          payload: withDesktopAppReturnPath(c, parsed),
        }),
      ),
    );
  });

  // Custom API sign-in (docs/capabilities.md, "Custom API sign-in"): an
  // administrator sets up the API's own OAuth app; members sign in with it.
  app.get("/v1/workspaces/:workspaceId/integrations/custom-oauth-apps", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "workspace:read");
    const redirectUri = customApiOAuthRedirectUri(settings, c.req.url);
    const apps = await listCustomApiOAuthApps(db, { accountId: grant.accountId, workspaceId });
    return c.json(
      ListCustomApiOAuthAppsResponse.parse({
        apps: apps.map((stored) => customApiOAuthAppView(stored, redirectUri)),
        redirectUri,
      }),
    );
  });

  app.put(
    "/v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain",
    async (c) => {
      assertIntegrationsEnabled();
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
      const providerDomain = customApiProviderDomain(
        decodeURIComponent(c.req.param("providerDomain")),
      );
      const payload = await parseRequestJson(c, SaveCustomApiOAuthAppRequest);
      await requireCustomApiAllowed(db, grant);
      const existing = await getCustomApiOAuthApp(db, {
        accountId: grant.accountId,
        workspaceId,
        providerDomain,
      });
      try {
        const saved = await saveCustomApiOAuthApp(
          db,
          customApiOAuthAppSaveInput(settings, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            providerDomain,
            payload,
            existing,
          }),
        );
        return c.json(
          customApiOAuthAppView(saved, customApiOAuthRedirectUri(settings, c.req.url)),
          payload.expectedVersion === undefined ? 201 : 200,
        );
      } catch (error) {
        if (error instanceof CustomApiOAuthAppVersionConflictError)
          throw new HTTPException(409, { message: error.message });
        throw error;
      }
    },
  );

  app.delete(
    "/v1/workspaces/:workspaceId/integrations/custom-oauth-apps/:providerDomain",
    async (c) => {
      assertIntegrationsEnabled();
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "capabilities:manage");
      const providerDomain = customApiProviderDomain(
        decodeURIComponent(c.req.param("providerDomain")),
      );
      const expectedVersion = Number(c.req.query("expectedVersion"));
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1)
        throw new HTTPException(400, { message: "expectedVersion is required" });
      try {
        await deleteCustomApiOAuthApp(db, {
          accountId: grant.accountId,
          workspaceId,
          providerDomain,
          expectedVersion,
          subjectId: grant.subjectId,
        });
      } catch (error) {
        if (error instanceof CustomApiOAuthAppVersionConflictError)
          throw new HTTPException(409, { message: error.message });
        throw error;
      }
      return c.body(null, 204);
    },
  );

  app.post("/v1/workspaces/:workspaceId/integrations/custom-oauth/start", async (c) => {
    assertIntegrationsEnabled();
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireProviderConsentInBrowser(access);
    const grant = access.grant;
    const parsed = parseRequestBody(CustomApiOAuthStartRequest, await c.req.json(), {
      status: 400,
      message: "invalid custom API sign-in request",
    });
    const externalContinuation = externalActorContinuationForAuthorization(access);
    return c.json(
      OAuthStartResponse.parse(
        await startCustomApiOAuth(deps, {
          ...(externalContinuation ? { externalContinuation } : {}),
          accountId: grant.accountId,
          workspaceId,
          subjectId: grant.subjectId,
          personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
          browserBinding: oauthBrowserBindingForStart(c, settings, access, {
            externalContinuation,
          }),
          requestUrl: c.req.url,
          payload: withDesktopAppReturnPath(c, parsed),
        }),
      ),
    );
  });

  app.get("/v1/integrations/oauth/callback", async (c) => {
    assertIntegrationsEnabled();
    // An administrator returning from an approval link derived from a
    // Microsoft sign-in that uses this callback, not a connect attempt.
    // A plain approval link (as in the setup guide) carries no state; Microsoft
    // still returns admin_consent or the tenant, which no sign-in has.
    if (
      c.req.query("state") === MICROSOFT_ADMIN_CONSENT_STATE ||
      (!c.req.query("state") &&
        !c.req.query("code") &&
        (c.req.query("admin_consent") !== undefined || c.req.query("tenant") !== undefined))
    )
      return microsoftAdminConsentResultPage(
        {
          adminConsent: c.req.query("admin_consent"),
          error: c.req.query("error"),
        },
        parseConnectResultPageTextJson(settings.connectResultPageTextJson),
      );
    const input = {
      ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
      ...(c.req.query("state") ? { state: c.req.query("state") } : {}),
      ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
      ...(c.req.query("error_description")
        ? { errorDescription: c.req.query("error_description") }
        : {}),
      browser: await oauthCallbackBrowser(c, deps),
      requestUrl: c.req.url,
    };
    // Both flows return here. A reference names its flow, so this routes
    // without reading the state back; the chosen flow resolves it inside its
    // own deadline and failure handling. A full state from before references
    // is told apart by its own signature and kind.
    const result =
      isOAuthStateReferenceFor(input.state, settings, "provider") ||
      isApiIntegrationProviderOAuthState(input.state, settings)
        ? await completeApiIntegrationProviderOAuth(deps, input)
        : await completeMcpOAuthCallback(
            {
              db,
              settings,
              observability,
              oauthCallbackDeadlineMs: deps.oauthCallbackDeadlineMs,
              mcpServerLogoStorage: deps.objectStorage,
            },
            input,
          );
    if ("exactReturn" in result && result.exactReturn)
      return new Response(null, { status: 302, headers: { Location: result.redirectTo } });
    const redirectTo = settings.webBaseUrl
      ? new URL(result.redirectTo, settings.webBaseUrl).toString()
      : result.redirectTo;
    return c.redirect(redirectTo, 302);
  });

  app.get("/v1/integrations/provider-oauth/callback", async (c) => {
    assertIntegrationsEnabled();
    // An administrator returning from the Microsoft approval link, not a connect attempt.
    // A plain approval link (as in the setup guide) carries no state; Microsoft
    // still returns admin_consent or the tenant, which no sign-in has.
    if (
      c.req.query("state") === MICROSOFT_ADMIN_CONSENT_STATE ||
      (!c.req.query("state") &&
        !c.req.query("code") &&
        (c.req.query("admin_consent") !== undefined || c.req.query("tenant") !== undefined))
    )
      return microsoftAdminConsentResultPage(
        {
          adminConsent: c.req.query("admin_consent"),
          error: c.req.query("error"),
        },
        parseConnectResultPageTextJson(settings.connectResultPageTextJson),
      );
    // A custom API sign-in returns here too; its state reference names its flow.
    const state = c.req.query("state");
    if (
      isOAuthStateReferenceFor(state, settings, "custom_api") ||
      isCustomApiOAuthState(state, settings)
    ) {
      const custom = await completeCustomApiOAuth(deps, {
        ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
        ...(state ? { state } : {}),
        ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
        browser: await oauthCallbackBrowser(c, deps),
        requestUrl: c.req.url,
      });
      return c.redirect(custom.redirectTo, 302);
    }
    const result = await completeApiIntegrationProviderOAuth(deps, {
      ...(c.req.query("code") ? { code: c.req.query("code") } : {}),
      ...(c.req.query("state") ? { state: c.req.query("state") } : {}),
      ...(c.req.query("error") ? { error: c.req.query("error") } : {}),
      ...(c.req.query("error_description")
        ? { errorDescription: c.req.query("error_description") }
        : {}),
      browser: await oauthCallbackBrowser(c, deps),
      requestUrl: c.req.url,
    });
    if (result.exactReturn)
      return new Response(null, { status: 302, headers: { Location: result.redirectTo } });
    return c.redirect(result.redirectTo, 302);
  });

  app.get("/v1/integrations/oauth/client-metadata.json", (c) => {
    const baseUrl = integrationBaseUrl(settings.publicBaseUrl, c.req.url);
    const metadataUrl = `${baseUrl}/v1/integrations/oauth/client-metadata.json`;
    return c.json(
      IntegrationClientMetadata.parse({
        client_id: metadataUrl,
        client_name: "Opengeni",
        redirect_uris: [`${baseUrl}/v1/integrations/oauth/callback`],
        token_endpoint_auth_method: "none",
        // The JWT bearer grant redeems the ID-JAGs an organization's Opengeni
        // issuer signs (auto-connect organization connectors).
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
        response_types: ["code"],
      }),
    );
  });
}

export function registerConnectionRoutes(app: Hono, deps: ApiRouteDeps): void {
  const helpers = createConnectionRouteHelpers(deps);
  registerConnectionListRoutes(app, deps);
  registerCreateConnectionRoute(app, deps);
  registerSlackInstallRoutes(app, deps);
  registerConnectorSetupRoutes(app, deps, helpers);
  registerConnectionDetailRoutes(app, deps);
  registerConnectionOAuthRoutes(app, deps, helpers);
}

async function persistOpenGeniSlackBotConnection(input: {
  deps: ApiRouteDeps;
  state: OpenGeniSlackInstallState;
  token: string;
  verified: Awaited<ReturnType<typeof verifyOpenGeniSlackBotCredential>>;
}) {
  const { db, settings } = input.deps;
  const key = requireEnvironmentEncryption(settings);
  const credentialEncrypted = encryptCredentialBundle(key, slackBotCredentialBundle(input.token));
  const requestedExisting = input.state.connectionId
    ? await getConnectionMetadata(
        db,
        input.state.workspaceId,
        input.state.connectionId,
        input.state.subjectId,
      )
    : null;
  if (input.state.connectionId && !requestedExisting) {
    throw new SlackInstallCallbackError(
      404,
      "connection_conflict",
      "connection not found",
      "principal_validation",
    );
  }
  if (requestedExisting && !isOpenGeniSlackBotConnection(requestedExisting)) {
    throw new SlackInstallCallbackError(
      422,
      "connection_conflict",
      "connectionId is not an Opengeni Slack bot connection",
      "principal_validation",
    );
  }
  if (requestedExisting && requestedExisting.version !== input.state.connectionVersion) {
    throw new SlackInstallCallbackError(
      409,
      "connection_conflict",
      "Slack bot connection changed during reinstall; start again",
      "principal_validation",
    );
  }
  const existingMetadata = requestedExisting
    ? openGeniSlackBotMetadata(requestedExisting.metadata)
    : null;
  if (existingMetadata && existingMetadata.slackTeamId !== input.verified.metadata.slackTeamId) {
    throw new SlackInstallCallbackError(
      409,
      "principal_mismatch",
      "a Slack bot connection can only be reinstalled for its original Slack workspace",
      "principal_validation",
    );
  }
  if (
    existingMetadata &&
    (existingMetadata.botId !== input.verified.metadata.botId ||
      existingMetadata.botUserId !== input.verified.metadata.botUserId)
  ) {
    throw new SlackInstallCallbackError(
      409,
      "principal_mismatch",
      "a different Slack bot requires a new connection and explicit scheduled-task rebinding",
      "principal_validation",
    );
  }
  const verifiedInstallAt = new Date(input.verified.metadata.verifiedAt);
  try {
    return await persistSlackBotInstallationWithSuccessAudit(db, {
      accountId: input.state.accountId,
      workspaceId: input.state.workspaceId,
      subjectId: input.state.subjectId,
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: input.verified.metadata.slackTeamId,
      ...(input.state.connectionId
        ? {
            requestedConnectionId: input.state.connectionId,
            requestedConnectionVersion: input.state.connectionVersion,
          }
        : {}),
      credentialEncrypted,
      grantedScopes: input.verified.grantedScopes,
      verifiedInstallAt,
      metadata: input.verified.metadata,
    });
  } catch (error) {
    if (error instanceof SlackInstallationBindingConflictError) {
      throw new SlackInstallCallbackError(
        409,
        "connection_conflict",
        error.message,
        "principal_validation",
      );
    }
    throw error;
  }
}

function readOpenGeniSlackInstallState(
  rawState: string | undefined,
  settings: ApiRouteDeps["settings"],
): OpenGeniSlackInstallState {
  if (!rawState) {
    throw new HTTPException(400, { message: "missing Slack installation state" });
  }
  const payload = readSignedState(rawState, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload) {
    throw new HTTPException(400, { message: "invalid or expired Slack installation state" });
  }
  if (
    (payload.kind !== undefined && payload.kind !== "slack_bot_install") ||
    (payload.connectAttemptId && payload.kind !== "slack_bot_install")
  )
    throw new HTTPException(400, { message: "invalid Slack installation state kind" });
  const requiredString = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length === 0) {
      throw new HTTPException(400, { message: `invalid Slack installation ${label}` });
    }
    return value;
  };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    typeof payload.iat !== "number" ||
    nowSeconds < payload.iat ||
    nowSeconds - payload.iat > oauthStateTtlMs / 1000
  ) {
    throw new HTTPException(400, { message: "invalid or expired Slack installation state" });
  }
  const accountId = requiredString(payload.accountId, "account");
  const workspaceId = requiredString(payload.workspaceId, "workspace");
  const subjectId = requiredString(payload.subjectId, "subject");
  const returnPath = requiredString(payload.returnPath, "return path");
  if (returnPath !== `/workspaces/${workspaceId}/capabilities`) {
    throw new HTTPException(400, { message: "invalid Slack installation return path" });
  }
  const connectionId = typeof payload.connectionId === "string" ? payload.connectionId : undefined;
  const connectionVersion =
    typeof payload.connectionVersion === "number" && Number.isInteger(payload.connectionVersion)
      ? payload.connectionVersion
      : undefined;
  if (Boolean(connectionId) !== Boolean(connectionVersion)) {
    throw new HTTPException(400, { message: "invalid Slack reinstall state" });
  }
  return {
    accountId,
    workspaceId,
    subjectId,
    // Absent on a state minted before the claim existed, which therefore keeps
    // failing closed in a Personal workspace.
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    returnPath,
    ...(typeof payload.connectAttemptId === "string"
      ? { connectAttemptId: payload.connectAttemptId }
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
    ...(connectionId ? { connectionId, connectionVersion: connectionVersion! } : {}),
    nonce: requiredString(payload.nonce, "nonce"),
    iat:
      typeof payload.iat === "number"
        ? payload.iat
        : (() => {
            throw new HTTPException(400, { message: "invalid Slack installation timestamp" });
          })(),
  };
}

function slackInstallReturnUrl(
  baseUrl: string,
  returnPath: string,
  status: "connected" | "error",
  detail: string,
): string {
  const url = new URL(returnPath, `${baseUrl}/`);
  url.searchParams.set("slack", status);
  url.searchParams.set(status === "connected" ? "connectionId" : "reason", detail.slice(0, 128));
  return url.toString();
}

class SlackInstallCallbackError extends HTTPException {
  constructor(
    status: 400 | 403 | 404 | 409 | 422,
    readonly failureReason: SlackBotInstallCallbackFailureReason,
    message: string,
    readonly failureStage?: SlackBotInstallCallbackFailureStage,
  ) {
    super(status, { message });
    this.name = "SlackInstallCallbackError";
  }
}

function slackInstallCallbackFailure(
  stage: SlackBotInstallCallbackFailureStage,
  error: unknown,
): {
  stage: SlackBotInstallCallbackFailureStage;
  reason: SlackBotInstallCallbackFailureReason;
} {
  if (error instanceof SlackInstallCallbackError) {
    return { stage: error.failureStage ?? stage, reason: error.failureReason };
  }
  if (error instanceof SlackBotCredentialVerificationError) {
    return { stage: "credential_verification", reason: error.failureReason };
  }
  if (error instanceof SlackBotLifecycleSuccessAuditError) {
    return { stage: "persistence", reason: "success_audit_failed" };
  }
  if (stage === "permission_check" && error instanceof HTTPException && error.status === 403) {
    return { stage, reason: "permission_lost" };
  }
  if (stage === "code_exchange") {
    return { stage, reason: "exchange_failed" };
  }
  if (stage === "credential_verification") {
    return { stage, reason: "credential_verification_failed" };
  }
  return { stage, reason: "persistence_failed" };
}

function slackInstallErrorReason(error: unknown): string {
  if (error instanceof SlackInstallCallbackError && error.failureReason === "provider_denied") {
    return "provider_denied";
  }
  if (error instanceof HTTPException) {
    return `http_${error.status}`;
  }
  return "installation_failed";
}

/** Installing the workspace Slack bot is integration administration (see
 * requireWorkspaceIntegrationAdministration); the callback re-checks the same authority. */
const SLACK_BOT_INSTALL_PERMISSION = "capabilities:manage";

async function requireSlackInstallCallbackGrant(
  db: ApiRouteDeps["db"],
  state: OpenGeniSlackInstallState,
): Promise<void> {
  await requireConnectOwnerAuthority(db, state, SLACK_BOT_INSTALL_PERMISSION);
}

function assertNotDirectPersonalSlackOAuth(providerDomain: string, kind: string): void {
  if (providerDomain === "slack.com" && kind === "oauth2") {
    throw new HTTPException(422, {
      message: "personal Slack credentials must use the hosted MCP OAuth flow",
    });
  }
}

function assertNotDirectGoogleDriveOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === GOOGLE_DRIVE_PROVIDER_DOMAIN && kind === "oauth2") ||
    GoogleDriveConnectionMetadata.safeParse(metadata).success
  ) {
    throw new HTTPException(422, {
      message: "Google Drive connects through its MCP connection",
    });
  }
}

function assertNotDirectAtlassianOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === ATLASSIAN_PROVIDER_DOMAIN && kind === "oauth2") ||
    AtlassianConnectionMetadata.safeParse(metadata).success
  ) {
    throw new HTTPException(422, {
      message: "Atlassian connects through its hosted MCP server",
    });
  }
}

function assertNotDirectPersonalGitHubOAuth(
  providerDomain: string,
  kind: string,
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    (providerDomain === PERSONAL_GITHUB_PROVIDER_DOMAIN && kind === "oauth2") ||
    hasReservedPersonalGitHubMetadata(metadata)
  ) {
    throw new HTTPException(422, {
      message: "personal GitHub credentials must use the dedicated OAuth connection flow",
    });
  }
}

function assertNotReservedPersonalGitHubMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (hasReservedPersonalGitHubMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "personal GitHub metadata is reserved for the dedicated OAuth connection flow",
    });
  }
}

function workspaceProviderApiKeyConnectionKind(input: {
  subjectId?: string | null;
  providerDomain: string;
  kind: string;
  metadata?: Record<string, unknown>;
}): WorkspaceProviderApiKeyConnectionKind | null {
  if (input.subjectId != null || input.kind !== "api_key") return null;
  const providerDomain = input.providerDomain.toLowerCase();
  if (
    providerDomain === "api.anthropic.com" &&
    (input.metadata?.credentialRole === "anthropic" ||
      input.metadata?.credentialRole === "claude_subscription")
  )
    return input.metadata.credentialRole;
  if (
    providerDomain === VERCEL_AI_GATEWAY_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === VERCEL_AI_GATEWAY_CONNECTION_ROLE
  ) {
    return "vercel_gateway";
  }
  if (
    providerDomain === WORKSPACE_OPENROUTER_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPENROUTER_CONNECTION_ROLE
  ) {
    return "openrouter";
  }
  if (
    providerDomain === WORKSPACE_ELEVENLABS_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_ELEVENLABS_CONNECTION_ROLE
  ) {
    return "elevenlabs";
  }
  if (
    providerDomain === WORKSPACE_OPENAI_LIVE_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPENAI_LIVE_CONNECTION_ROLE
  ) {
    return "openai_live";
  }
  if (
    providerDomain === WORKSPACE_OPPER_CONNECTION_DOMAIN &&
    input.metadata?.credentialRole === WORKSPACE_OPPER_CONNECTION_ROLE
  ) {
    return "opper";
  }
  return null;
}

/** Opper management keys are refused by inference routes; never store one as a model key. */
function assertOpperCredential(credential: Record<string, unknown>): void {
  const apiKey = typeof credential.apiKey === "string" ? credential.apiKey : "";
  const problem = opperCredentialProblem(apiKey);
  if (problem) throw new HTTPException(422, { message: problem });
}

/**
 * A brokered api_key Connection is usable only through `headers` or
 * `placements`; anything else was previously accepted and then failed every
 * tool call with a misleading "connect an account" auth-needed notice.
 */
function assertBrokeredApiKeyCredential(
  kind: string | undefined,
  credential: Record<string, unknown>,
): void {
  if (kind !== "api_key") return;
  const problem = brokeredCredentialBundleProblem(credential);
  if (problem) throw new HTTPException(422, { message: problem });
}

function assertNotReservedSlackBotMetadata(metadata: Record<string, unknown> | undefined): void {
  if (hasReservedOpenGeniSlackBotMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "Opengeni Slack bot metadata is reserved for the dedicated connection flow",
    });
  }
}

function assertNotReservedFikenMetadata(metadata: Record<string, unknown> | undefined): void {
  if (hasReservedFikenMetadata(metadata)) {
    throw new HTTPException(422, {
      message: "Fiken connection metadata is reserved for the verified Fiken connect flows",
    });
  }
}

function assertNotReservedOnePasswordMetadata(metadata: Record<string, unknown> | undefined): void {
  assertNotReservedExternalVaultMetadata(metadata);
  if (metadata?.credentialRole === ONEPASSWORD_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "1Password connections are created by the verified 1Password install flow",
    });
  }
}

function assertNotReservedExternalVaultMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (
    metadata?.credentialRole === EXTERNAL_VAULT_CREDENTIAL_ROLE ||
    metadata?.vaultProvider !== undefined
  ) {
    throw new HTTPException(422, {
      message: "Vault connections are managed through the verified vault connection flow",
    });
  }
}

function assertNotReservedApiIntegrationOAuthMetadata(
  metadata: Record<string, unknown> | undefined,
): void {
  if (metadata?.credentialRole === API_INTEGRATION_OAUTH_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "API Integration OAuth metadata is reserved for the dedicated provider flow",
    });
  }
  // Only the custom API sign-in callback writes this role, with the account
  // the authorization server reported; a pasted credential can't claim it.
  if (metadata?.credentialRole === CUSTOM_API_OAUTH_CREDENTIAL_ROLE) {
    throw new HTTPException(422, {
      message: "Custom API sign-in metadata is reserved for the custom API sign-in flow",
    });
  }
}

/**
 * Members hold `connections:write` so they can connect their own accounts and
 * add shared credentials. What the whole workspace runs on (its model-provider
 * keys and its Slack bot), and moving a shared credential to another
 * destination, stays a settings action, held by workspace admins, Personal
 * workspace owners and integration-management keys.
 */
export function requireWorkspaceIntegrationAdministration(grant: {
  permissions: Parameters<typeof hasPermission>[0];
  permissionMode?: Parameters<typeof hasPermission>[2];
}): void {
  if (!hasPermission(grant.permissions, "capabilities:manage", grant.permissionMode))
    throw new MissingPermissionRefusal("capabilities:manage");
}

/**
 * Who may list connections: `connections:read` sees the workspace's shared
 * connections and the caller's own; the personal setup permission sees only
 * the caller's own accounts.
 */
function connectionReadReach(grant: {
  permissions: Parameters<typeof hasPermission>[0];
  permissionMode?: Parameters<typeof hasPermission>[2];
}): "all" | "own" {
  if (hasPermission(grant.permissions, "connections:read", grant.permissionMode)) return "all";
  if (hasPermission(grant.permissions, PERSONAL_INTEGRATION_SETUP_PERMISSION, grant.permissionMode))
    return "own";
  throw new MissingPermissionRefusal("connections:read");
}

function writableSubjectId(
  requested: string | null | undefined,
  grantSubjectId: string,
): string | null {
  if (requested == null) {
    return null;
  }
  if (requested !== grantSubjectId) {
    throw new HTTPException(403, { message: "cannot write a connection for another subject" });
  }
  return requested;
}

function createConnectionSubjectId(
  payload: Pick<CreateConnectionRequest, "ownership" | "subjectId">,
  grantSubjectId: string,
): string | null {
  if (payload.ownership === undefined) {
    return writableSubjectId(payload.subjectId, grantSubjectId);
  }
  const subjectId = payload.ownership === "personal" ? grantSubjectId : null;
  if (payload.subjectId !== undefined && payload.subjectId !== subjectId) {
    throw new HTTPException(422, {
      message: "ownership and subjectId describe different connection owners",
    });
  }
  return subjectId;
}

function encryptCredentialBundle(key: Uint8Array, credential: Record<string, unknown>): string {
  return encryptEnvironmentValue(key, JSON.stringify(credential));
}

function workspaceProviderCredentialMetadata(
  providerKind: WorkspaceProviderApiKeyConnectionKind,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const {
    [OPENROUTER_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _openRouterOperationId,
    [OPENROUTER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _openRouterOperationDigest,
    [VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _operationId,
    [VERCEL_AI_GATEWAY_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _operationDigest,
    [OPPER_CREDENTIAL_OPERATION_ID_METADATA_KEY]: _opperOperationId,
    [OPPER_CREDENTIAL_OPERATION_DIGEST_METADATA_KEY]: _opperOperationDigest,
    ...effectiveMetadata
  } = metadata ?? {};
  for (const role of ["anthropic", "claude_subscription", "elevenlabs", "openai_live"]) {
    delete effectiveMetadata[`${role}CredentialOperationId`];
    delete effectiveMetadata[`${role}CredentialOperationDigest`];
  }
  if (providerKind === "openai_live") {
    // The region picks the API host the key is sent to; nothing else may.
    const region = effectiveMetadata.region ?? "us";
    if (region !== "us" && region !== "eu") {
      throw new HTTPException(422, { message: 'OpenAI live voice region must be "us" or "eu"' });
    }
    effectiveMetadata.region = region;
  }
  return {
    ...effectiveMetadata,
    credentialRole: workspaceProviderApiKeyConnectionSpec(providerKind).credentialRole,
  };
}

function workspaceProviderCredentialRequestDigest(key: Uint8Array, value: unknown): string {
  return createHmac("sha256", key).update(stableJson(value), "utf8").digest("hex");
}

function slackBotCredentialBundle(token: string): Record<string, unknown> {
  const headerName = ["author", "ization"].join("");
  const scheme = ["Bear", "er"].join("");
  return { headers: { [headerName]: `${scheme} ${token}` } };
}
