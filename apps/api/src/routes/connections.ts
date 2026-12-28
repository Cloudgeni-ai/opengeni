import { workspaceModelKeyListPriceKnown } from "@opengeni/config";
import {
  API_INTEGRATION_OAUTH_CREDENTIAL_ROLE,
  CUSTOM_API_OAUTH_CREDENTIAL_ROLE,
  type ConnectionMetadata as ConnectionMetadataRecord,
  ConnectionResponse,
  CreateConnectionRequest,
  FikenInstallRequest,
  FikenOAuthStartRequest,
  FikenOAuthStartResponse,
  ListConnectionsResponse,
  ListSlackInstallationBindingsResponse,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  UpdateConnectionRequest,
  assertOrganizationIntegrationAllowed,
  directModelConnectionSpec,
  stableJson,
} from "@opengeni/contracts";
import { AtlassianConnectionMetadata } from "@opengeni/contracts/atlassian";
import { normalizeConnectionLabel } from "@opengeni/contracts/connection-account-label";
import {
  ConnectorDocumentDestinationSelection,
  bindConnectorDocumentDestination,
} from "@opengeni/contracts/connector-destinations";
import { GoogleDriveConnectionMetadata } from "@opengeni/contracts/google-drive";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import {
  PersonalGitHubDisconnectRequest,
  hasReservedPersonalGitHubMetadata,
  isPersonalGitHubConnection,
} from "@opengeni/contracts/personal-github";
import { PERSONAL_INTEGRATION_SETUP_PERMISSION } from "@opengeni/contracts/personal-integration-setup";
import {
  type ApiRouteDeps,
  MissingPermissionRefusal,
  ONEPASSWORD_CREDENTIAL_ROLE,
  WORKSPACE_SETTINGS_REFUSAL,
  authorizationHoldsOrganizationAdministration,
  authorizationWorkspaceLimit,
  externalActorContinuationForAuthorization,
  hasPermission,
  hasReservedFikenMetadata,
  isOnePasswordConnection,
  isOpenGeniSlackBotConnection,
  listOwnConnectionAccountsForGrant,
  nangoBackendsFor,
  openGeniSlackBotMetadata,
  projectConnectionsForBackends,
  requireAccessGrant,
  requireAccessGrantAuthorization,
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
  workspaceSettingsAuthorized,
} from "@opengeni/core";
import {
  getConnectionCreationResult,
  getConnectionMetadata,
  listConnectionsMetadata,
  listSlackInstallationBindings,
  ownConnectionOAuthClient,
  revokeConnection,
  revokeConnectionWithSlackBotSuccessAudit,
  revokeWorkspaceProviderApiKeyConnections,
  rotateWorkspaceProviderApiKeyConnection,
  storedOAuthClientValues,
  updateConnection,
  updateSlackBotDocumentDestination,
  withWorkspaceSubjectRls,
  workspaceProviderApiKeyConnectionSpec,
} from "@opengeni/db";
import {
  withOrganizationIntegrationAcquisition,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  assertClaudeWorkspaceCredential,
  prepareClaudeWorkspaceCredential,
} from "../claude-workspace-connection";
import {
  assertPersonalConnectionOwnerPrincipal,
  isPersonalConnectionOwnerPrincipal,
  requireLegacyOAuthActor,
} from "../connection-ownership";
import { withDesktopAppReturnPath } from "../desktop-app-return";
import { disconnectAuditActor } from "../http/disconnect-audit-actor";
import { parsePathParam } from "../http/path-identifier";
import { parseRequestJson, requestValidationError } from "../http/request-body";
import {
  completeFikenOAuthCallback,
  prepareFikenTokenInstall,
  startFikenOAuth,
} from "../integrations/fiken";
import { deleteNangoConnectionFor } from "../integrations/nango-connect";
import { withAccountIdentityState } from "../integrations/oauth-account-identity";
import { prepareOAuthGrantDisconnect } from "../integrations/oauth-grant-revocation";
import {
  oauthBrowserBindingForStart,
  oauthCallbackBrowser,
} from "../integrations/oauth-browser-binding";
import { disconnectPersonalGitHub } from "../integrations/personal-github";
import { canonicalProviderDomain } from "../integrations/provider-domain";
import { storedConnectionIntegrationKey } from "../integrations/stored-connection-integration-key";
import { registerCreateConnectionRoute } from "./connections/create";
import { registerConnectionOAuthRoutes } from "./connections/oauth";
import {
  type ConnectionRouteHelpers,
  assertBrokeredApiKeyCredential,
  assertNotDirectAtlassianOAuth,
  assertNotDirectGoogleDriveOAuth,
  assertNotDirectPersonalGitHubOAuth,
  assertNotDirectPersonalSlackOAuth,
  assertNotReservedApiIntegrationOAuthMetadata,
  assertNotReservedExternalVaultMetadata,
  assertNotReservedFikenMetadata,
  assertNotReservedOnePasswordMetadata,
  assertNotReservedPersonalGitHubMetadata,
  assertNotReservedSlackBotMetadata,
  assertOpperCredential,
  connectionWriteReach,
  createConnectionRouteHelpers,
  encryptCredentialBundle,
  requireWorkspaceIntegrationAdministration,
  workspaceProviderApiKeyConnectionKind,
  workspaceProviderCredentialMetadata,
  workspaceProviderCredentialRequestDigest,
  writableSubjectId,
} from "./connections/rules";
import { registerSlackInstallRoutes } from "./connections/slack-install";
import { listPriceSettings } from "./organization-model-providers";
import {
  disconnectOnePasswordVaults,
  requireOnePasswordDisconnectAuthority,
} from "./vault-providers";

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
    const grant = await requireAccessGrant(c, deps, workspaceId);
    const reach = connectionReadReach(grant);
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
    if (!connection || (reach === "own" && connection.subjectId !== grant.subjectId))
      throw new HTTPException(404, { message: "Connection operation not found" });
    return c.json(ConnectionResponse.parse({ connection }));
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
          browserBinding: oauthBrowserBindingForStart(c, settings, access, {
            externalContinuation: externalActorContinuationForAuthorization(access),
          }),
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
      browser: await oauthCallbackBrowser(c, deps),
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
    const grant = await requireAccessGrant(c, deps, workspaceId);
    const reach = connectionReadReach(grant);
    const connection = await getConnectionMetadata(
      db,
      workspaceId,
      c.req.param("connectionId"),
      grant.subjectId,
    );
    if (!connection || (reach === "own" && connection.subjectId !== grant.subjectId)) {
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
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const { grant } = authorization;
    const reach = connectionWriteReach(grant);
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
        async (tx) => {
          if (reach === "own") {
            const renamed = await getConnectionMetadata(
              tx,
              workspaceId,
              c.req.param("connectionId"),
              grant.subjectId,
            );
            if (renamed && renamed.subjectId !== grant.subjectId)
              throw new MissingPermissionRefusal("connections:write");
          }
          return await updateConnection(tx, {
            workspaceId,
            connectionId: c.req.param("connectionId"),
            visibleToSubjectId: grant.subjectId,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            label: normalizeConnectionLabel(payload.label),
            updatedBySubjectId: grant.subjectId,
          });
        },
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
          // The personal permission renews the caller's own sign-in: it stays
          // theirs, and it keeps being sent where it was.
          if (
            reach === "own" &&
            existing &&
            (existing.subjectId !== grant.subjectId ||
              existing.kind !== "oauth2" ||
              (payload.subjectId !== undefined && payload.subjectId !== grant.subjectId) ||
              movesCredential(existing, payload))
          )
            throw new MissingPermissionRefusal("connections:write");
          // The row is locked, so a caller who read an older version is told
          // instead of overwriting the newer one. Model keys check their own.
          if (
            existing &&
            payload.expectedVersion !== undefined &&
            payload.expectedVersion !== existing.version &&
            !workspaceProviderApiKeyConnectionKind(existing)
          ) {
            throw new HTTPException(409, {
              message: "connection changed; reload before updating it",
            });
          }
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
              !(
                authorizationHoldsOrganizationAdministration(authorization) &&
                authorizationWorkspaceLimit(authorization).kind === "all"
              )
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
          const changesCredentialDestination =
            existing !== null && movesCredential(existing, payload);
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
    if (existing.status !== "revoked" && isOnePasswordConnection(existing))
      await requireOnePasswordDisconnectAuthority(
        deps,
        await requireAccessGrantAuthorization(c, deps, workspaceId),
        workspaceId,
        existing,
      );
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
      const access = await requireAccessGrantAuthorization(c, deps, workspaceId);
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
    if (isOnePasswordConnection(existing)) {
      const disconnected = await disconnectOnePasswordVaults(
        c,
        deps,
        await requireAccessGrantAuthorization(c, deps, workspaceId),
        workspaceId,
        existing,
      );
      if (disconnected) return disconnected;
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

export function registerConnectionRoutes(app: Hono, deps: ApiRouteDeps): void {
  const helpers = createConnectionRouteHelpers(deps);
  registerConnectionListRoutes(app, deps);
  registerCreateConnectionRoute(app, deps);
  registerSlackInstallRoutes(app, deps);
  registerConnectorSetupRoutes(app, deps, helpers);
  registerConnectionDetailRoutes(app, deps);
  registerConnectionOAuthRoutes(app, deps, helpers);
}

/**
 * Generic credentials are bound to their destination only by these row fields,
 * so changing them moves where the stored secret is sent.
 */
function movesCredential(
  existing: Pick<ConnectionMetadataRecord, "providerDomain" | "kind" | "metadata">,
  update: Pick<UpdateConnectionRequest, "providerDomain" | "kind" | "metadata">,
): boolean {
  return (
    (update.providerDomain !== undefined &&
      canonicalProviderDomain(update.providerDomain) !== existing.providerDomain) ||
    (update.kind !== undefined && update.kind !== existing.kind) ||
    (update.metadata !== undefined &&
      ["mcpUrl", "resource", "credentialRole"].some(
        (field) =>
          stableJson(update.metadata?.[field] ?? null) !==
          stableJson(existing.metadata[field] ?? null),
      )) ||
    // A stored refresh token and client secret go to this address.
    (update.metadata !== undefined && movesStoredTokenEndpoint(existing.metadata, update.metadata))
  );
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

/**
 * Whether new metadata names another token endpoint, the address a stored
 * refresh token and client secret are sent to. Leaving the address out names
 * no new one.
 */
function movesStoredTokenEndpoint(
  stored: Record<string, unknown>,
  next: Record<string, unknown>,
): boolean {
  const endpoint = (metadata: Record<string, unknown>) =>
    [metadata.tokenEndpoint, metadata.token_endpoint].find((value) => typeof value === "string") ??
    null;
  const to = endpoint(next);
  return to !== null && to !== endpoint(stored);
}
