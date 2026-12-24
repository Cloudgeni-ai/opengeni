import { CORE_INTEGRATION_DEFINITIONS } from "@opengeni/capabilities";
import {
  OPENGENI_DESKTOP_APP_HEADER,
  OPENGENI_PERSONAL_SLACK_MCP_URL,
  assertOrganizationIntegrationAllowed,
  desktopAppReturnUrl,
} from "@opengeni/contracts";
import {
  BeginConnectRequest,
  CONNECT_CONNECTION_LABEL_FIELD,
  connectProviderAcceptsRequestedScopes,
} from "@opengeni/contracts/connect";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import { KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE } from "@opengeni/contracts/knowledge-source-sync-retirement";
import {
  type ApiRouteDeps,
  buildCapabilityCatalog,
  connectSetupPermission,
  externalActorContinuationForAuthorization,
  hasIntegrationAdminPermission,
  hasPermission,
  integrationKeyForConnectProvider,
  isFikenConnection,
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
} from "@opengeni/core";
import {
  beginConnectAttempt as persistConnectAttempt,
  getConnectionMetadata,
  getSocialConnection,
  listConnectionsMetadata,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { getConnectBeginReplay } from "@opengeni/db/connect-attempts";
import { withOrganizationIntegrationPolicyFence } from "@opengeni/db/organization-integration-policy";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { isPersonalConnectionOwnerPrincipal } from "../../connection-ownership";
import { parseRequestJson } from "../../http/request-body";
import { CONNECT_FINISHED_PATH } from "../../integrations/connect-finished-page";
import { requireConnectReturnUrl } from "../../integrations/connect-return-url";
import { curatedConnectFinishPermissions } from "../../integrations/curated-connect-finish";
import { startFikenOAuth } from "../../integrations/fiken";
import {
  githubAppConnectNavigation,
  githubAppRepairNavigation,
} from "../../integrations/github-app-connect";
import { nangoIntegrationForConnectTarget } from "../../integrations/nango-connect";
import { oauthBrowserBindingForStart } from "../../integrations/oauth-browser-binding";
import { integrationBaseUrl } from "../../integrations/oauth-client/state";
import { requireIntegrationsStateSecret } from "../../integrations/oauth-state-reference";
import {
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
} from "../../integrations/oauth-profiles";
import {
  personalGitHubBrowserBinding,
  startPersonalGitHubOAuth,
} from "../../integrations/personal-github";
import {
  microsoftOrganizationApprovalUrlForWorkspace,
  startApiIntegrationProviderOAuth,
} from "../../integrations/provider-oauth";
import { startSlackBotInstall } from "../../integrations/slack-install";
import { startSocialOAuth } from "../../integrations/social-oauth";
import { assertAgentPreparedConnect, connectRequestActor } from "../../prepared-mcp-actor";
import { PERSONAL_OWNER_SETTINGS, requireConnectAuthorization } from "./authorization";
import { stableJson } from "@opengeni/contracts/values";

export function registerCreateConnectAttemptRoute(app: Hono, deps: ApiRouteDeps): void {
  app.post("/v1/workspaces/:workspaceId/connect/attempts", async (c) => {
    if (!deps.settings.integrationsEnabled)
      throw new HTTPException(403, { message: "integrations disabled" });
    const workspaceId = c.req.param("workspaceId");
    const { finishInPopup, ...requested } = await parseRequestJson(c, BeginConnectRequest);
    // A sign-in started in the desktop app finishes in the person's browser;
    // return that browser to the console's hand-back page, which reopens the
    // app. The browser's Origin names the console that made this request. A
    // sign-in in a popup ends on a page that closes the popup, never on a
    // second copy of the host page.
    const input = c.req.header(OPENGENI_DESKTOP_APP_HEADER)
      ? {
          ...requested,
          returnUrl: desktopAppReturnUrl(requested.returnUrl, c.req.header("origin") ?? null),
        }
      : finishInPopup
        ? {
            ...requested,
            returnUrl: `${integrationBaseUrl(deps.settings.publicBaseUrl, c.req.url)}${CONNECT_FINISHED_PATH}`,
          }
        : requested;
    const setupPermission =
      input.providerId === "mcp-install"
        ? "connections:write"
        : ["x", "reddit"].includes(input.providerId)
          ? input.ownership === "workspace"
            ? "workspace:admin"
            : "workspace:read"
          : input.providerId === "github-app"
            ? "github:manage"
            : // The workspace Slack bot configures the whole workspace, so installing it is
              // integration administration even though Members hold connections:write.
              input.providerId === "slack-bot"
              ? "capabilities:manage"
              : connectSetupPermission(input);
    const authorization = await requireConnectAuthorization(c, deps, workspaceId, setupPermission);
    // requireConnectAuthorization ran the full settings check for workspace:admin.
    const setupOwnerOptions = setupPermission === "workspace:admin" ? PERSONAL_OWNER_SETTINGS : {};
    const continuation = externalActorContinuationForAuthorization(authorization);
    if (!authorization.contextIntegrity)
      throw new HTTPException(403, {
        message: "Verified Connect authority required",
      });
    // The native Atlassian and Google Drive source connectors were removed with
    // Integration Knowledge sync; their provider ids stay accepted until the
    // next SDK major. Atlassian and Google Drive connect through MCP.
    if (["atlassian", "google-drive-knowledge", "google-drive-publish"].includes(input.providerId))
      throw new HTTPException(410, { message: KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE });
    if (
      ["gmail", "google-drive", "google-calendar"].includes(input.providerId) &&
      input.ownership !== "personal"
    )
      throw new HTTPException(422, { message: "Google connections must be personal-owned" });
    // Additional access is asked for only by reconnecting an OAuth MCP account;
    // the OAuth start bounds it by the reviewed connector's permission list.
    if (input.requestedScopes && !connectProviderAcceptsRequestedScopes(input.providerId))
      throw new HTTPException(422, {
        message: "This connector cannot ask for additional access when reconnecting",
      });
    let target: URL;
    try {
      target = new URL(input.returnUrl);
    } catch {
      throw new HTTPException(400, { message: "invalid return URL" });
    }
    if (
      !["https:", "http:"].includes(target.protocol) ||
      target.username ||
      target.password ||
      /[\u0000-\u0020\u007f]/.test(input.returnUrl)
    )
      throw new HTTPException(400, { message: "invalid return URL" });
    requireConnectReturnUrl(c, deps.settings, authorization, target);
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    assertAgentPreparedConnect(actor, input);
    return c.json(
      await (async () => {
        // Remote setup preparation stays outside the policy and actor transactions.
        // Repeat both admissions when persisting the resulting attempt.
        const tx = deps.db;
        const admit = () =>
          withOrganizationIntegrationPolicyFence(deps.db, scope, async (policyTx, policy) => {
            await actor.beforeOperation?.(policyTx);
            return withWorkspaceSubjectRls(
              policyTx,
              workspaceId,
              scope.subjectId,
              async (actorTx) => {
                await requireConnectOwnerAuthority(
                  actorTx,
                  scope,
                  setupPermission,
                  null,
                  setupOwnerOptions,
                );
                const replay = await getConnectBeginReplay(actorTx, scope, {
                  idempotencyKey: input.idempotencyKey,
                  requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
                  returnUrl: input.returnUrl,
                  ...(continuation ? { externalContinuation: continuation } : {}),
                });
                if (replay) return replay;
                assertOrganizationIntegrationAllowed(
                  policy,
                  integrationKeyForConnectProvider(input.providerId),
                );
                return null;
              },
            );
          });
        const replay = await admit();
        if (replay) return replay;
        const beginConnectAttempt = async (
          _db: Parameters<typeof persistConnectAttempt>[0],
          _scope: Parameters<typeof persistConnectAttempt>[1],
          attemptInput: Parameters<typeof persistConnectAttempt>[2],
        ) =>
          withOrganizationIntegrationPolicyFence(deps.db, scope, async (policyTx, policy) => {
            await actor.beforeOperation?.(policyTx);
            return withWorkspaceSubjectRls(
              policyTx,
              workspaceId,
              scope.subjectId,
              async (actorTx) => {
                await requireConnectOwnerAuthority(
                  actorTx,
                  scope,
                  setupPermission,
                  null,
                  setupOwnerOptions,
                );
                return persistConnectAttempt(actorTx, scope, {
                  ...attemptInput,
                  authorizeAcquisition: async () => {
                    assertOrganizationIntegrationAllowed(
                      policy,
                      integrationKeyForConnectProvider(input.providerId),
                    );
                  },
                });
              },
            );
          });
        const id = randomUUID();
        if (input.providerId === "mcp-install") {
          if (
            input.ownership !== "workspace" ||
            input.reconnectAccountId ||
            input.installationTarget
          )
            throw new HTTPException(422, {
              message: "MCP capabilities are workspace installations, not credential accounts",
            });
          const catalog = await buildCapabilityCatalog({
            db: tx,
            workspaceId,
            settings: deps.settings,
            subjectId: scope.subjectId,
          });
          const options = catalog.items
            .filter(
              (item) =>
                item.kind === "mcp" &&
                item.surfaceType !== "codex_apps" &&
                item.runtime.available &&
                item.authKind === "none",
            )
            .map((item) => ({ value: item.id, label: item.name }));
          if (options.length > 1000)
            throw new HTTPException(422, {
              message: "MCP catalog exceeds the setup chooser limit",
            });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: "workspace",
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "provider_setup",
              nextAction: {
                type: "credentials",
                fields: [
                  {
                    name: "capabilityId",
                    label: "MCP capability",
                    required: true,
                    secret: false,
                    options,
                  },
                ],
              },
              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            },
          });
        }
        if (input.providerId === "x" || input.providerId === "reddit") {
          if (input.installationTarget)
            throw new HTTPException(422, {
              message: "Social setup does not create an API installation",
            });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "Personal ownership unavailable" });
          const reconnectId = input.reconnectAccountId?.startsWith("social:")
            ? input.reconnectAccountId.slice("social:".length)
            : null;
          const existing =
            reconnectId && z.string().uuid().safeParse(reconnectId).success
              ? await getSocialConnection(tx, workspaceId, reconnectId, scope.subjectId)
              : null;
          if (
            input.reconnectAccountId &&
            (!existing ||
              existing.provider !== input.providerId ||
              existing.ownership !== input.ownership ||
              !existing.version ||
              !existing.externalAccountId)
          )
            throw new HTTPException(409, {
              message: "Social account changed or cannot be safely reconnected",
            });
          const started = await startSocialOAuth(
            { db: tx, settings: deps.settings, observability: deps.observability },
            {
              accountId: scope.accountId,
              workspaceId,
              subjectId: scope.subjectId,
              personalOwnershipAllowed: scope.personalOwnerVerified,
              connectAttemptId: id,
              requestUrl: c.req.url,
              payload: { provider: input.providerId, ownership: input.ownership },
              browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                externalContinuation: continuation,
              }),
            },
          );
          if (!started.authorizationUrl)
            throw new HTTPException(503, { message: "Social authorization is unavailable" });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "requires_user_action",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "connection",
              ...(existing
                ? {
                    account: {
                      id: `social:${existing.id}`,
                      version: existing.version!,
                      providerId: input.providerId,
                      label: existing.accountHandle,
                      ownership: input.ownership,
                      status: "auth_needed" as const,
                    },
                  }
                : {}),
              nextAction: { type: "authorize", url: started.authorizationUrl },
              expiresAt: started.expiresAt,
            },
          });
        }
        if (input.providerId === "github-app") {
          if (input.ownership !== "workspace" || input.installationTarget)
            throw new HTTPException(422, {
              message:
                "GitHub App setup requires workspace ownership and explicit installation selection",
            });
          // Repairing a linked installation goes straight to its fix.
          const browserBinding = oauthBrowserBindingForStart(c, deps.settings, authorization, {
            externalContinuation: continuation,
          });
          const navigation = input.reconnectAccountId
            ? await githubAppRepairNavigation(
                deps,
                scope,
                id,
                c.req.url,
                browserBinding,
                input.reconnectAccountId,
              )
            : {
                ...githubAppConnectNavigation(deps, scope, id, c.req.url, browserBinding),
                account: undefined,
              };
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: "workspace",
              revision: 1,
              state: "requires_user_action",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "provider_setup",
              ...(navigation.account ? { account: navigation.account } : {}),
              nextAction: { type: "authorize", url: navigation.authorizationUrl },
              expiresAt: navigation.expiresAt,
            },
          });
        }
        if (["openapi", "graphql"].includes(input.providerId)) {
          if (input.reconnectAccountId)
            throw new HTTPException(422, { message: "Select the service connection during setup" });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "personal ownership unavailable" });
          const choices = hasPermission(authorization.grant.permissions, "connections:read")
            ? (await listConnectionsMetadata(tx, workspaceId, scope.subjectId))
                .filter(
                  (connection) =>
                    connection.status === "active" &&
                    (input.ownership === "workspace"
                      ? connection.subjectId === null
                      : connection.subjectId === scope.subjectId),
                )
                .map((connection) => ({
                  value: connection.id,
                  label: `${connection.providerDomain} · ${connection.id}`,
                }))
            : [];
          if (choices.length > 1000)
            throw new HTTPException(422, {
              message: "Account inventory exceeds the setup chooser limit",
            });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: "integration",
              installationTarget: input.installationTarget ?? {
                instanceKey: `account-${id}`,
                displayName: input.providerId === "openapi" ? "OpenAPI service" : "GraphQL service",
              },
              nextAction: {
                type: "credentials",
                fields: [
                  {
                    name: "url",
                    label:
                      input.providerId === "openapi"
                        ? "OpenAPI document URL"
                        : "GraphQL endpoint URL",
                    required: true,
                    secret: false,
                  },
                  {
                    name: "connectionId",
                    label: "Service account (optional for public services)",
                    required: false,
                    secret: false,
                    options: choices,
                  },
                ],
              },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            },
          });
        }
        if (
          input.installationTarget &&
          [
            "mcp-oauth",
            "slack-personal",
            "gmail",
            "google-drive",
            "google-calendar",
            "mcp-bearer",
            "mcp-headers",
            "fiken-token",
            "fiken-oauth",
            "slack-bot",
            "github-personal",
          ].includes(input.providerId)
        )
          throw new HTTPException(422, {
            message: "MCP credential setup does not install an API integration instance",
          });
        if (
          [
            "mcp-oauth",
            "slack-personal",
            "gmail",
            "google-drive",
            "google-calendar",
            "mcp-bearer",
            "mcp-headers",
            "fiken-token",
          ].includes(input.providerId)
        ) {
          if (input.providerId === "fiken-token" && input.ownership !== "workspace")
            throw new HTTPException(422, { message: "Fiken is workspace-owned" });
          requireEnvironmentEncryption(deps.settings);
          if (
            ["mcp-oauth", "slack-personal", "gmail", "google-drive", "google-calendar"].includes(
              input.providerId,
            )
          )
            requireIntegrationsStateSecret(deps.settings);
          const existing = input.reconnectAccountId
            ? await getConnectionMetadata(
                tx,
                workspaceId,
                input.reconnectAccountId,
                scope.subjectId,
              )
            : null;
          // A Nango row reconnects only while its integration is still served
          // through Nango; after a switch back to native it is not this
          // connector's account any more.
          const nangoBacked =
            existing?.metadata.integrationBackend === "nango" &&
            typeof existing.metadata.mcpUrl === "string" &&
            (
              await nangoIntegrationForConnectTarget(
                { db: deps.db, settings: deps.settings },
                existing.metadata.mcpUrl,
              )
            )?.integrationKey === existing.metadata.nangoIntegrationKey;
          if (
            input.reconnectAccountId &&
            (!existing ||
              (input.providerId === "fiken-token"
                ? !isFikenConnection(existing)
                : [
                      "mcp-oauth",
                      "slack-personal",
                      "gmail",
                      "google-drive",
                      "google-calendar",
                    ].includes(input.providerId)
                  ? existing.kind !== "oauth2" ||
                    // A Nango-backed account has no OAuth discovery of its own;
                    // startMcpOAuth reconnects it through Nango Connect.
                    (!existing.metadata.oauthDiscovery && !nangoBacked) ||
                    (input.providerId === "slack-personal" &&
                      existing.metadata.mcpUrl !== OPENGENI_PERSONAL_SLACK_MCP_URL) ||
                    (input.providerId === "gmail" &&
                      existing.metadata.mcpUrl !== OFFICIAL_GMAIL_MCP_URL) ||
                    (input.providerId === "google-drive" &&
                      existing.metadata.mcpUrl !== OFFICIAL_DRIVE_MCP_URL) ||
                    (input.providerId === "google-calendar" &&
                      existing.metadata.mcpUrl !== OFFICIAL_GOOGLE_CALENDAR_MCP_URL)
                  : existing.kind !== "api_key" ||
                    existing.metadata.connectAdapter !== input.providerId) ||
              (existing.subjectId === null ? "workspace" : "personal") !== input.ownership)
          )
            throw new HTTPException(404, { message: "MCP account not found for this ownership" });
          if (input.ownership === "personal" && !scope.personalOwnerVerified)
            throw new HTTPException(403, { message: "personal ownership unavailable" });
          return beginConnectAttempt(tx, scope, {
            ...(continuation ? { externalContinuation: continuation } : {}),
            idempotencyKey: input.idempotencyKey,
            requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
            returnUrl: input.returnUrl,
            attempt: {
              id,
              workspaceId,
              providerId: input.providerId,
              ownership: input.ownership,
              revision: 1,
              state: "credential_input",
              credentialsCommitted: false,
              integrationInstalled: false,
              completionRequirement: input.mcpSetup ? "integration" : "connection",
              ...(input.mcpSetup ? { mcpSetup: input.mcpSetup } : {}),
              ...(input.requestedScopes ? { requestedScopes: [...input.requestedScopes] } : {}),
              ...(existing
                ? {
                    account: {
                      id: existing.id,
                      version: existing.version,
                      providerId: input.providerId,
                      label: connectionAccountLabel(existing, existing.providerDomain).slice(
                        0,
                        256,
                      ),
                      ownership: input.ownership,
                      status: "auth_needed" as const,
                    },
                  }
                : {}),
              nextAction: {
                type: "credentials",
                fields: [
                  ...(input.mcpSetup
                    ? input.mcpSetup.secretFields.map((field) => ({
                        name: field.id,
                        label: field.label,
                        required: true,
                        secret: true,
                      }))
                    : ["slack-personal", "gmail", "google-drive", "google-calendar"].includes(
                          input.providerId,
                        ) ||
                        // A reconnect goes back to the account's own server:
                        // nobody is asked for an address Opengeni has.
                        (input.providerId === "mcp-oauth" &&
                          typeof existing?.metadata.mcpUrl === "string")
                      ? []
                      : input.providerId === "fiken-token"
                        ? [
                            {
                              name: "apiToken",
                              label: "Fiken API token",
                              required: true,
                              secret: true,
                            },
                            {
                              name: "defaultCompanySlug",
                              label: "Default company slug (optional)",
                              required: false,
                              secret: false,
                            },
                          ]
                        : [
                            {
                              name: "mcpUrl",
                              label: "MCP server URL",
                              required: true,
                              secret: false,
                            },
                            ...(input.providerId === "mcp-bearer"
                              ? [
                                  {
                                    name: "token",
                                    label: "Bearer credential",
                                    required: true,
                                    secret: true,
                                  },
                                ]
                              : input.providerId === "mcp-headers"
                                ? [
                                    {
                                      name: "headers",
                                      label: "Credential headers (JSON)",
                                      required: true,
                                      secret: true,
                                    },
                                  ]
                                : []),
                          ]),
                  // A key tells nobody which account it is, so the person
                  // may name it: people and agents then tell it apart from
                  // another key for the same server.
                  ...(["mcp-bearer", "mcp-headers"].includes(input.providerId)
                    ? [
                        {
                          name: CONNECT_CONNECTION_LABEL_FIELD,
                          label: existing
                            ? "Name (optional, keeps the current one)"
                            : "Name (optional)",
                          required: false,
                          secret: false,
                        },
                      ]
                    : []),
                ],
              },
              expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            },
          });
        }
        if (
          ["fiken-oauth", "slack-bot"].includes(input.providerId) &&
          input.ownership !== "workspace"
        )
          throw new HTTPException(422, { message: "This connector is workspace-owned" });
        if (
          ["github-personal"].includes(input.providerId) &&
          (input.ownership !== "personal" || !isPersonalConnectionOwnerPrincipal(authorization))
        )
          throw new HTTPException(422, { message: "This connector requires personal ownership" });
        const started =
          input.providerId === "github-personal"
            ? await startPersonalGitHubOAuth(
                { ...deps, db: tx },
                {
                  access: authorization,
                  workspaceId,
                  connectAttemptId: id,
                  ...(input.reconnectAccountId ? { connectionId: input.reconnectAccountId } : {}),
                  browserBinding: personalGitHubBrowserBinding(c, deps.settings, authorization),
                },
              )
            : input.providerId === "slack-bot"
              ? await startSlackBotInstall(
                  { ...deps, db: tx },
                  {
                    ...scope,
                    personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                    requestUrl: c.req.url,
                    connectAttemptId: id,
                    browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                      externalContinuation: continuation,
                    }),
                    ...(input.reconnectAccountId ? { connectionId: input.reconnectAccountId } : {}),
                  },
                )
              : input.providerId === "fiken-oauth"
                ? await startFikenOAuth(
                    { ...deps, db: tx },
                    {
                      ...scope,
                      personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                      requestUrl: c.req.url,
                      connectAttemptId: id,
                      browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                        externalContinuation: continuation,
                      }),
                      payload: input.reconnectAccountId
                        ? { connectionId: input.reconnectAccountId }
                        : {},
                    },
                  )
                : await startApiIntegrationProviderOAuth(
                    { ...deps, db: tx },
                    {
                      ...scope,
                      personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
                      browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                        externalContinuation: continuation,
                      }),
                      ...(continuation ? { externalContinuation: continuation } : {}),
                      connectAttemptId: id,
                      // Lets the callback finish setup with exactly this request's rights.
                      finishPermissions: curatedConnectFinishPermissions((permission) =>
                        permission === "capabilities:manage"
                          ? hasIntegrationAdminPermission(authorization.grant)
                          : hasPermission(
                              authorization.grant.permissions,
                              permission,
                              authorization.grant.permissionMode,
                            ),
                      ),
                      requestUrl: c.req.url,
                      payload: {
                        definitionId: input.providerId,
                        ownership: input.ownership,
                        ...(input.reconnectAccountId
                          ? { connectionId: input.reconnectAccountId }
                          : {}),
                      },
                    },
                  );
        if (!started.authorizationUrl)
          throw new HTTPException(502, { message: "provider did not return an authorization URL" });
        const reconnect = input.reconnectAccountId
          ? await getConnectionMetadata(tx, workspaceId, input.reconnectAccountId, scope.subjectId)
          : null;
        // One organization approval for every Microsoft service this workspace offers.
        const definition = CORE_INTEGRATION_DEFINITIONS.find(
          (candidate) => candidate.id === input.providerId,
        );
        const organizationApprovalUrl = definition
          ? await microsoftOrganizationApprovalUrlForWorkspace(
              deps,
              { accountId: scope.accountId, workspaceId },
              definition,
              integrationBaseUrl(deps.settings.publicBaseUrl, c.req.url),
            )
          : null;
        return beginConnectAttempt(tx, scope, {
          ...(continuation ? { externalContinuation: continuation } : {}),
          idempotencyKey: input.idempotencyKey,
          requestDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          returnUrl: input.returnUrl,
          attempt: {
            id,
            workspaceId,
            providerId: input.providerId,
            ownership: input.ownership,
            revision: 1,
            state: "requires_user_action",
            credentialsCommitted: false,
            integrationInstalled: false,
            completionRequirement: ["github-personal", "slack-bot", "fiken-oauth"].includes(
              input.providerId,
            )
              ? "connection"
              : "integration",
            ...(["github-personal", "slack-bot", "fiken-oauth"].includes(input.providerId)
              ? {}
              : {
                  installationTarget: input.installationTarget ?? {
                    instanceKey: `account-${id}`,
                    displayName: definition?.name ?? input.providerId,
                  },
                }),
            ...(reconnect
              ? {
                  account: {
                    id: reconnect.id,
                    version: reconnect.version,
                    providerId: input.providerId,
                    label: connectionAccountLabel(reconnect, reconnect.providerDomain),
                    ownership: input.ownership,
                    status: "auth_needed" as const,
                  },
                }
              : {}),
            nextAction: {
              type: "authorize",
              url: started.authorizationUrl,
              ...(organizationApprovalUrl ? { organizationApprovalUrl } : {}),
            },
            expiresAt: started.expiresAt,
          },
        });
      })(),
    );
  });
}
