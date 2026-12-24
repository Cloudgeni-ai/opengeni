import { createPinnedIntegrationTransport } from "@opengeni/capabilities";
import {
  VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
  WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
  WORKSPACE_OPPER_CONNECTION_DOMAIN,
} from "@opengeni/config";
import {
  InstallApiIntegrationRequest,
  OPENGENI_PERSONAL_SLACK_MCP_URL,
  VAULT_CREDENTIAL_SOURCE,
  credentialHeaderReferences,
  credentialHeadersHaveSecretReferences,
} from "@opengeni/contracts";
import {
  AdvanceConnectRequest,
  CONNECT_CONNECTION_LABEL_FIELD,
  preparedMcpHeaders,
} from "@opengeni/contracts/connect";
import {
  connectionAccountLabel,
  normalizeConnectionLabel,
} from "@opengeni/contracts/connection-account-label";
import {
  type ApiRouteDeps,
  MissingPermissionRefusal,
  ServiceConnectionCredentialError,
  assertMcpCredentialContentFlowAllowed,
  connectSetupPermission,
  executeConnectOperation,
  externalActorContinuationForAuthorization,
  hasIntegrationAdminPermission,
  hasPermission,
  prepareCapabilityEnable,
  prepareMcpConnectionActivation,
  requireAccessGrantAuthorization,
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
  requireMemberIntegrationSetupAllowed,
  resolveServiceConnectionHeaders,
} from "@opengeni/core";
import {
  IntegrationChangeRequiresAdminError,
  createConnection,
  encryptEnvironmentValue,
  getConnectAttempt,
  getConnectionMetadata,
  installApiIntegration,
  normalizedCredentialHeaders,
  updateConnection,
} from "@opengeni/db";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { isPersonalConnectionOwnerPrincipal } from "../../connection-ownership";
import { parseRequestJson } from "../../http/request-body";
import { isOwnAccountInstall } from "../../integrations/curated-connect-finish";
import { prepareFikenTokenInstall } from "../../integrations/fiken";
import { prepareGitHubAppConnectAction } from "../../integrations/github-app-connect";
import { oauthBrowserBindingForStart } from "../../integrations/oauth-browser-binding";
import { requireIntegrationsStateSecret } from "../../integrations/oauth-state-reference";
import { startMcpOAuth } from "../../integrations/oauth-client/start";
import {
  OFFICIAL_DRIVE_MCP_URL,
  OFFICIAL_GMAIL_MCP_URL,
  OFFICIAL_GOOGLE_CALENDAR_MCP_URL,
} from "../../integrations/oauth-profiles";
import { assertAgentPreparedConnect, connectRequestActor } from "../../prepared-mcp-actor";
import { resolveForRoute, validatedIntegrationInstallInput } from "../api-integrations";
import { vaultProviderRegistryFor } from "../vault-providers";
import { stableJson } from "@opengeni/contracts/values";

export function registerAdvanceConnectAttemptRoute(app: Hono, deps: ApiRouteDeps): void {
  const transport = createPinnedIntegrationTransport({
    network: deps.settings,
    ...(deps.apiIntegrationSourceFetch ? { fetchImpl: deps.apiIntegrationSourceFetch } : {}),
  });

  app.post("/v1/workspaces/:workspaceId/connect/attempts/:attemptId/advance", async (c) => {
    const input = await parseRequestJson(c, AdvanceConnectRequest);
    const action = input.action;
    const workspaceId = c.req.param("workspaceId");
    // Adding an MCP server or an API integration is member work
    // (INTEGRATION_SETUP_PERMISSION); auto-approval and changing what is
    // already on stay with integration admins.
    const permission =
      action.type === "install"
        ? "connections:write"
        : action.type === "credentials"
          ? "connections:write"
          : "workspace:read";
    // Resolve the authenticated workspace actor first, then enforce the exact
    // stored provider/action permission below. Setup managers need not also
    // carry the unrelated workspace metadata read permission.
    const authorization = await requireAccessGrantAuthorization(c, deps, workspaceId);
    const continuation = externalActorContinuationForAuthorization(authorization);
    if (!authorization.contextIntegrity)
      throw new HTTPException(403, { message: "Verified Connect authority required" });
    const actor = await connectRequestActor(deps, authorization);
    const scope = actor.scope;
    // Reject invalid caller selections before taking a durable operation claim.
    // Older revisions still go through the receipt-aware claim path for replay.
    const stored = await getConnectAttempt(deps.db, scope, c.req.param("attemptId"));
    const before = stored.attempt;
    assertAgentPreparedConnect(actor, before);
    const advancePermission =
      before.providerId === "mcp-install"
        ? "connections:write"
        : action.type === "credentials"
          ? connectSetupPermission(before)
          : action.type === "install" &&
              (await isOwnAccountInstall(deps.db, deps.settings, scope, before))
            ? "connections:personal"
            : permission;
    if (!hasPermission(authorization.grant.permissions, advancePermission))
      throw new MissingPermissionRefusal(advancePermission);
    // A member adding an MCP server or a workspace integration needs their
    // organization to let members turn on integrations.
    const memberSetup = !hasIntegrationAdminPermission(authorization.grant);
    if (
      memberSetup &&
      (before.providerId === "mcp-install" ||
        (action.type === "install" && advancePermission !== "connections:personal"))
    )
      await requireMemberIntegrationSetupAllowed(deps.db, scope);
    if (before.providerId === "mcp-install") {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "Choose an MCP capability" });
      const values = z
        .object({ capabilityId: z.string().min(1).max(512) })
        .strict()
        .parse(action.values);
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload MCP setup" });
            const prepared = await prepareCapabilityEnable({
              db: deps.db,
              settings: deps.settings,
              grant: authorization.grant,
              accountId: scope.accountId,
              workspaceId,
              capabilityId: values.capabilityId,
              // Members turn a server on only if it is not on yet.
              ...(memberSetup ? { memberSetup: true } : {}),
              payload: { config: {}, metadata: {}, headers: {} },
              mcpServerLogoStorage: deps.objectStorage,
            });
            return {
              commit: async (tx, current) => {
                await prepared.commit(tx);
                return {
                  ...current,
                  revision: current.revision + 1,
                  state: "complete",
                  completionRequirement: "provider_setup",
                  integrationInstalled: true,
                  nextAction: { type: "none" },
                };
              },
            };
          },
        }),
      );
    }
    if (before.providerId === "github-app") {
      const installationPermission = "github:manage";
      if (!hasPermission(authorization.grant.permissions, installationPermission))
        throw new HTTPException(403, { message: "Installation management permission required" });
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          authorize: async (tx, _attempt, origin) => {
            await requireConnectOwnerAuthority(tx, scope, installationPermission, origin);
          },
          execute: async (attempt) =>
            prepareGitHubAppConnectAction(
              deps,
              scope,
              c.req.url,
              oauthBrowserBindingForStart(c, deps.settings, authorization, {
                externalContinuation: continuation,
              }),
              attempt,
              action,
            ),
        }),
      );
    }
    if (["openapi", "graphql"].includes(before.providerId) && action.type === "credentials") {
      const values = z
        .object({
          url: z.string().url().max(2048),
          connectionId: z.string().uuid().or(z.literal("")).optional(),
        })
        .strict()
        .parse(action.values);
      const source =
        before.providerId === "openapi"
          ? { kind: "openapi" as const, url: values.url }
          : { kind: "graphql" as const, endpoint: values.url };
      const connectionId = values.connectionId || undefined;
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
          // Resolving the source only reads it; the preview is saved in commit.
          releaseClaimOnFailure: true,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload setup before changing the source" });
            const resolved = await resolveForRoute({
              deps,
              transport,
              accountId: scope.accountId,
              workspaceId,
              subjectId: scope.subjectId,
              payload: {
                source,
                ownership: attempt.ownership,
                ...(connectionId ? { connectionId } : {}),
              },
            });
            const account = connectionId
              ? await getConnectionMetadata(deps.db, workspaceId, connectionId, scope.subjectId)
              : null;
            if (
              connectionId &&
              (!account ||
                (account.subjectId === null ? "workspace" : "personal") !== attempt.ownership)
            )
              throw new HTTPException(404, {
                message: "Connection unavailable for the requested ownership",
              });
            if (!account && attempt.ownership === "personal")
              throw new HTTPException(422, {
                message: "Personal installation requires a personal connection",
              });
            if (!account && resolved.preview.auth.kind !== "none")
              throw new HTTPException(422, {
                message: "Select a connection for this authenticated service",
              });
            return {
              commit: async (_tx, current) => ({
                ...current,
                source,
                revision: current.revision + 1,
                state: "preview",
                credentialsCommitted: !!account,
                ...(account
                  ? {
                      account: {
                        id: account.id,
                        version: account.version,
                        providerId: attempt.providerId,
                        label: account.providerDomain,
                        ownership: attempt.ownership,
                        status: "connected" as const,
                      },
                    }
                  : {}),
                nextAction: {
                  type: "preview",
                  previewId: resolved.preview.revisionId,
                  contentHash: resolved.preview.contentSha256,
                  operations: resolved.preview.tools.map((tool) => ({
                    id: tool.id,
                    label: tool.name,
                    kind: tool.safety,
                  })),
                },
              }),
            };
          },
        }),
      );
    }
    if (before.providerId === "fiken-token") {
      if (action.type !== "credentials" || before.ownership !== "workspace")
        throw new HTTPException(422, { message: "Fiken requires workspace-owned token setup" });
      const values = z
        .object({
          apiToken: z.string().min(1).max(16_384),
          defaultCompanySlug: z.string().max(128).optional(),
        })
        .strict()
        .parse(action.values);
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", requireEnvironmentEncryption(deps.settings))
            .update(stableJson(input))
            .digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, "connections:write", origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload Fiken setup" });
            const persist = await prepareFikenTokenInstall(
              deps,
              scope,
              {
                apiToken: values.apiToken,
                ...(values.defaultCompanySlug
                  ? { defaultCompanySlug: values.defaultCompanySlug }
                  : {}),
                ...(attempt.account ? { connectionId: attempt.account.id } : {}),
              },
              attempt.account?.version,
            );
            return {
              commit: async (tx, current) => {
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
                    providerId: "fiken-token",
                    label: "Fiken",
                    ownership: "workspace",
                    status: "connected",
                  },
                };
              },
            };
          },
        }),
      );
    }
    if (["mcp-bearer", "mcp-headers"].includes(before.providerId)) {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "MCP credentials required" });
      // The optional name is not a credential: take it out before the
      // credential values are checked, and keep the current name when blank.
      const { [CONNECT_CONNECTION_LABEL_FIELD]: labelValue, ...credentialValues } = action.values;
      const label = normalizeConnectionLabel(labelValue);
      let values: { mcpUrl: string; headers: string } | { mcpUrl: string; token: string };
      if (before.mcpSetup) {
        try {
          values = {
            mcpUrl: before.mcpSetup.endpointUrl,
            headers: JSON.stringify(preparedMcpHeaders(before.mcpSetup, credentialValues)),
          };
        } catch {
          throw new HTTPException(422, { message: "Supply exactly the requested secret fields" });
        }
      } else {
        values =
          before.providerId === "mcp-headers"
            ? z
                .object({
                  mcpUrl: z.string().url().max(4096),
                  headers: z.string().min(2).max(65_536),
                })
                .strict()
                .parse(credentialValues)
            : z
                .object({
                  mcpUrl: z.string().url().max(4096),
                  token: z
                    .string()
                    .min(1)
                    .max(16_384)
                    .regex(/^[^\u0000-\u0020\u007f]+$/),
                })
                .strict()
                .parse(credentialValues);
      }
      let credentialHeaders: Record<string, string>;
      try {
        credentialHeaders =
          "headers" in values
            ? normalizedCredentialHeaders(
                z.record(z.string(), z.string()).parse(JSON.parse(values.headers)),
              )
            : { authorization: `Bearer ${values.token}` };
      } catch {
        throw new HTTPException(422, {
          message: "Supply a JSON object of valid credential headers",
        });
      }
      const destination = new URL(values.mcpUrl);
      if (
        [
          WORKSPACE_OPENROUTER_CONNECTION_DOMAIN,
          VERCEL_AI_GATEWAY_CONNECTION_DOMAIN,
          WORKSPACE_OPPER_CONNECTION_DOMAIN,
        ].some((domain) => domain === destination.hostname)
      )
        throw new HTTPException(422, {
          message: "Use the dedicated workspace provider credential flow",
        });
      if (
        destination.protocol !== "https:" ||
        destination.username ||
        destination.password ||
        destination.hash
      )
        throw new HTTPException(422, {
          message: "MCP credential destination requires HTTPS without userinfo or fragment",
        });
      const encryptionKey = requireEnvironmentEncryption(deps.settings);
      const mcpUrl = destination.toString();
      // A shared service connection: header values that are vault references
      // are stored as the references, and the server reads the values only
      // when it calls the tool. Only a connection shared with the workspace
      // may hold one; it resolves with the workspace's own vault reach.
      const vaultReferences = credentialHeadersHaveSecretReferences(credentialHeaders);
      let references: string[] = [];
      let requestHeaders = credentialHeaders;
      if (vaultReferences) {
        // An agent's prepared setup chooses the endpoint itself, so it never
        // binds a vault key: the connection's reach is wider than the agent's.
        if (actor.preparedOnly)
          throw new HTTPException(403, {
            message: "Only a workspace admin can add a shared key from a vault.",
          });
        if (before.ownership !== "workspace")
          throw new HTTPException(422, {
            message:
              "A key from a vault is for a connection shared with the workspace. Share the connection, or enter the key itself.",
          });
        if (
          !hasIntegrationAdminPermission(actor.grant) ||
          !hasPermission(actor.grant.permissions, "secrets:use", actor.grant.permissionMode)
        )
          throw new HTTPException(403, {
            message: "Only a workspace admin can add a shared key from a vault.",
          });
        try {
          references = credentialHeaderReferences(credentialHeaders);
        } catch {
          throw new HTTPException(422, { message: "Fix the vault reference in the headers." });
        }
        try {
          // Checked now as the connection will read it, so a key in someone's
          // Only me vault or a missing item fails here, not on first use.
          requestHeaders = await resolveServiceConnectionHeaders(
            {
              db: deps.db,
              settings: deps.settings,
              providers: (vaultWorkspaceId) =>
                vaultProviderRegistryFor(deps, { workspaceId: vaultWorkspaceId, subjectId: null }),
            },
            {
              connection: {
                id: null,
                accountId: actor.grant.accountId,
                workspaceId,
                providerDomain: destination.hostname,
              },
              headers: credentialHeaders,
              serverId: "connection_setup",
              toolName: "connection_setup",
              destinationUrl: mcpUrl,
            },
          );
        } catch (error) {
          throw new HTTPException(422, {
            message:
              error instanceof ServiceConnectionCredentialError
                ? error.message
                : "Couldn't read the key from the vault.",
          });
        }
      }
      // An Opengeni API key reads its organization: EU-only content stays in
      // EU-only workspaces.
      await assertMcpCredentialContentFlowAllowed(deps.db, {
        target: { accountId: actor.grant.accountId, workspaceId: actor.grant.workspaceId },
        url: mcpUrl,
        headers: requestHeaders,
      });
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", encryptionKey).update(stableJson(input)).digest("hex"),
          beforeOperation: actor.beforeOperation,
          authorize: async (tx, attempt, origin) => {
            // Finishing an agent-prepared key setup is member work: it saves a
            // credential and turns the server on only if it is not on yet.
            await requireConnectOwnerAuthority(tx, scope, "connections:write", origin);
          },
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload the current credential setup" });
            let activation: Awaited<ReturnType<typeof prepareMcpConnectionActivation>> | undefined;
            if (attempt.mcpSetup) {
              try {
                activation = await prepareMcpConnectionActivation({
                  grant: actor.grant,
                  settings: deps.settings,
                  setup: attempt.mcpSetup,
                  ownership: attempt.ownership,
                  headers: requestHeaders,
                  ...(deps.mcpCapabilityProbe ? { probe: deps.mcpCapabilityProbe } : {}),
                  logoStorage: deps.objectStorage,
                });
              } catch {
                // No credential/catalog write has occurred. Settle this exact
                // operation without recording provider text or secret values.
                return {
                  commit: async (_tx, current) => ({
                    ...current,
                    revision: current.revision + 1,
                    error: {
                      code: "mcp_verification_failed",
                      message:
                        "Could not verify the MCP connection. Check the key and server, then submit again.",
                      retryable: false,
                    },
                  }),
                };
              }
            }
            const credentialEncrypted = encryptEnvironmentValue(
              encryptionKey,
              JSON.stringify({ headers: credentialHeaders }),
            );
            return {
              commit: async (tx, current) => {
                const existing = current.account
                  ? await getConnectionMetadata(
                      tx,
                      workspaceId,
                      current.account.id,
                      scope.subjectId,
                    )
                  : null;
                if (
                  current.account &&
                  (!existing ||
                    existing.metadata.connectAdapter !== current.providerId ||
                    existing.metadata.mcpUrl !== mcpUrl ||
                    existing.version !== current.account.version ||
                    (existing.subjectId === null ? "workspace" : "personal") !== current.ownership)
                )
                  throw new HTTPException(409, {
                    message: "MCP account changed; reload before replacing credentials",
                  });
                const metadata = {
                  connectAdapter: current.providerId,
                  mcpUrl,
                  resource: mcpUrl,
                  // References only, never a value: shown to admins as the key it uses.
                  ...(vaultReferences
                    ? {
                        credentialSource: VAULT_CREDENTIAL_SOURCE,
                        credentialReferences: references,
                      }
                    : {}),
                };
                const subjectId = current.ownership === "personal" ? scope.subjectId : null;
                const connection = existing
                  ? await updateConnection(tx, {
                      workspaceId,
                      connectionId: existing.id,
                      expectedVersion: existing.version,
                      visibleToSubjectId: scope.subjectId,
                      subjectId,
                      providerDomain: destination.hostname,
                      kind: "api_key",
                      status: "active",
                      credentialEncrypted,
                      grantedScopes: [],
                      expiresAt: null,
                      metadata,
                      ...(label ? { label } : {}),
                      updatedBySubjectId: scope.subjectId,
                    })
                  : await createConnection(tx, {
                      accountId: scope.accountId,
                      workspaceId,
                      subjectId,
                      providerDomain: destination.hostname,
                      kind: "api_key",
                      credentialEncrypted,
                      grantedScopes: [],
                      expiresAt: null,
                      metadata,
                      ...(label ? { label } : {}),
                      createdBySubjectId: scope.subjectId,
                    });
                if (!connection) throw new HTTPException(409, { message: "MCP account changed" });
                if (activation) await activation.commit(tx, connection);
                const { error: _error, ...settled } = current;
                return {
                  ...settled,
                  revision: current.revision + 1,
                  state: "complete",
                  credentialsCommitted: true,
                  ...(activation
                    ? {
                        integrationInstalled: true,
                        completionRequirement: "integration" as const,
                        mcpCapabilityId: activation.capabilityId,
                      }
                    : {}),
                  nextAction: { type: "none" },
                  account: {
                    id: connection.id,
                    version: connection.version,
                    providerId: current.providerId,
                    label: connectionAccountLabel(connection, connection.providerDomain).slice(
                      0,
                      256,
                    ),
                    ownership: current.ownership,
                    status: "connected",
                  },
                };
              },
            };
          },
        }),
      );
    }
    if (
      ["mcp-oauth", "slack-personal", "gmail", "google-drive", "google-calendar"].includes(
        before.providerId,
      )
    ) {
      if (action.type !== "credentials")
        throw new HTTPException(422, { message: "MCP OAuth requires a server URL" });
      // A reconnect asks for no address: it goes back to the account's own.
      const reconnectAddress =
        before.providerId === "mcp-oauth" &&
        before.account &&
        Object.keys(action.values).length === 0
          ? (await getConnectionMetadata(deps.db, workspaceId, before.account.id, scope.subjectId))
              ?.metadata.mcpUrl
          : undefined;
      const values =
        before.providerId === "slack-personal"
          ? { mcpUrl: OPENGENI_PERSONAL_SLACK_MCP_URL }
          : before.providerId === "gmail"
            ? { mcpUrl: OFFICIAL_GMAIL_MCP_URL }
            : before.providerId === "google-drive"
              ? { mcpUrl: OFFICIAL_DRIVE_MCP_URL }
              : before.providerId === "google-calendar"
                ? { mcpUrl: OFFICIAL_GOOGLE_CALENDAR_MCP_URL }
                : z
                    .object({ mcpUrl: z.string().url().max(4096) })
                    .strict()
                    .parse(
                      typeof reconnectAddress === "string"
                        ? { mcpUrl: reconnectAddress }
                        : action.values,
                    );
      return c.json(
        await executeConnectOperation({
          db: deps.db,
          scope,
          attemptId: before.id,
          expectedRevision: input.expectedRevision,
          operationId: input.idempotencyKey,
          inputDigest: createHmac("sha256", requireIntegrationsStateSecret(deps.settings))
            .update(stableJson(input))
            .digest("hex"),
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, scope, connectSetupPermission(before), origin),
          execute: async (attempt) => {
            if (attempt.state !== "credential_input")
              throw new HTTPException(409, { message: "Reload the current connection setup" });
            const started = await startMcpOAuth(deps, {
              ...scope,
              ...(before.providerId === "gmail" ||
              before.providerId === "google-drive" ||
              before.providerId === "google-calendar" ||
              before.providerId === "slack-personal"
                ? { integrationKey: before.providerId }
                : {}),
              ...(continuation ? { externalContinuation: continuation } : {}),
              connectAttemptId: attempt.id,
              personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(authorization),
              browserBinding: oauthBrowserBindingForStart(c, deps.settings, authorization, {
                externalContinuation: continuation,
              }),
              requestUrl: c.req.url,
              payload: {
                requestedScopes: attempt.requestedScopes ? [...attempt.requestedScopes] : [],
                mcpUrl: values.mcpUrl,
                ownership: attempt.ownership,
                returnUrl: stored.returnUrl,
                ...(attempt.account
                  ? { connectionId: attempt.account.id }
                  : { newAccount: true as const }),
              },
            });
            const authorizationUrl = started.authorizationUrl;
            if (!authorizationUrl)
              throw new HTTPException(502, {
                message: "provider did not return an authorization URL",
              });
            return {
              commit: async (_tx, current) => ({
                ...current,
                revision: current.revision + 1,
                state: "requires_user_action",
                nextAction: { type: "authorize", url: authorizationUrl },
              }),
            };
          },
        }),
      );
    }
    if (action.type !== "retry" && action.type !== "install")
      throw new HTTPException(422, {
        message: "this provider action is not supported by curated OAuth",
      });
    if (before.revision === input.expectedRevision) {
      if (
        (!before.source && (!before.credentialsCommitted || !before.account)) ||
        !["connected_but_incomplete", "preview"].includes(before.state)
      )
        throw new HTTPException(409, { message: "connection is not ready for preview or install" });
      if (action.type === "install") {
        const preview = before.nextAction;
        if (
          preview.type !== "preview" ||
          preview.previewId !== action.previewId ||
          preview.contentHash !== action.contentHash ||
          action.operationIds.some(
            (id) => !preview.operations.some((operation) => operation.id === id),
          )
        )
          throw new HTTPException(409, {
            message: "review the current preview before installation",
          });
      }
    }
    return c.json(
      await executeConnectOperation({
        db: deps.db,
        scope,
        attemptId: c.req.param("attemptId"),
        expectedRevision: input.expectedRevision,
        operationId: input.idempotencyKey,
        inputDigest: createHash("sha256").update(stableJson(input)).digest("hex"),
        // Preview and install have no non-repeatable remote effects (they read
        // the source and may refresh the saved account's token); the install
        // is written in commit's one transaction. A failure (for example the
        // install refused by the database) leaves the attempt ready to advance
        // again rather than refused as in flight.
        releaseClaimOnFailure: true,
        authorize: (tx, _attempt, origin) =>
          requireConnectOwnerAuthority(tx, scope, advancePermission, origin),
        execute: async (attempt) => {
          if (
            (!attempt.source && (!attempt.credentialsCommitted || !attempt.account)) ||
            !["connected_but_incomplete", "preview"].includes(attempt.state)
          )
            throw new HTTPException(409, {
              message: "connection is not ready for preview or install",
            });
          if (
            action.type === "install" &&
            (attempt.nextAction.type !== "preview" ||
              attempt.nextAction.previewId !== action.previewId ||
              attempt.nextAction.contentHash !== action.contentHash)
          )
            throw new HTTPException(409, {
              message: "review the current preview before installation",
            });
          const previewRequest = {
            source: attempt.source ?? {
              kind: "definition" as const,
              definitionId: attempt.providerId,
            },
            ...(attempt.account ? { connectionId: attempt.account.id } : {}),
            ownership: attempt.ownership,
          };
          const resolved = await resolveForRoute({
            deps,
            transport,
            accountId: scope.accountId,
            workspaceId,
            subjectId: scope.subjectId,
            payload: previewRequest,
          });
          const preparedPreview = (changed = false) => ({
            commit: async () => ({
              ...attempt,
              error: changed
                ? {
                    code: "source_changed",
                    message: "The source changed; review the new operations before installing.",
                    retryable: true,
                  }
                : undefined,
              revision: attempt.revision + 1,
              state: "preview" as const,
              nextAction: {
                type: "preview" as const,
                previewId: resolved.preview.revisionId,
                contentHash: resolved.preview.contentSha256,
                operations: resolved.preview.tools.map((tool) => ({
                  id: tool.id,
                  label: tool.name,
                  kind: tool.safety,
                })),
              },
            }),
          });
          if (action.type === "retry") return preparedPreview();
          // Always pass the explicit selection; omission must never select all tools.
          const payload = InstallApiIntegrationRequest.parse({
            ...previewRequest,
            expectedRevisionId: action.previewId,
            expectedContentSha256: action.contentHash,
            allowedTools: action.operationIds,
            ...attempt.installationTarget,
          });
          let installation: ReturnType<typeof validatedIntegrationInstallInput>;
          try {
            installation = {
              ...validatedIntegrationInstallInput(
                authorization.grant,
                workspaceId,
                payload,
                resolved,
              ),
              // A member's add is create only. Reconnecting one's own account
              // (connections:personal) keeps its own rules.
              ...(memberSetup && advancePermission !== "connections:personal"
                ? { memberCreate: true }
                : {}),
            };
          } catch (error) {
            // The shared validator's 409 means the reviewed source changed.
            // No installation write has run; persist a fresh, unselected preview.
            if (error instanceof HTTPException && error.status === 409)
              return preparedPreview(true);
            throw error;
          }
          return {
            commit: async (tx) => {
              await installApiIntegration(tx, installation).catch((error: unknown) => {
                if (error instanceof IntegrationChangeRequiresAdminError)
                  throw new MissingPermissionRefusal("capabilities:manage", {
                    message: error.message,
                  });
                throw error;
              });
              return {
                ...attempt,
                error: undefined,
                revision: attempt.revision + 1,
                state: "complete" as const,
                integrationInstalled: true,
                nextAction: { type: "none" as const },
              };
            },
          };
        },
      }),
    );
  });
}
