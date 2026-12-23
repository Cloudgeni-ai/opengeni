import { slackRestMcpToolsForScopes } from "@opengeni/contracts/slack-rest-mcp";
import { connectionAccountLabel } from "@opengeni/contracts/connection-account-label";
import { bindMcpTelemetry, recordToolCatalogLimit } from "@opengeni/observability";
import { mcpAccountBindingsFromVisibleConnections } from "./mcp-account-bindings";
import { serviceConnectionCredentialReferences } from "./vaults/service-connection-credentials";
import { personalWorkspaceExtensionApiIntegrations } from "./personal-workspace-connectors";
import {
  boundMcpResponseBody,
  MCP_MAX_RESPONSE_BYTES,
  assertMcpToolListWithinBounds,
} from "@opengeni/runtime/mcp-network";
import {
  legacyMcpClientError,
  withMcpStreamableHttpClient,
  type McpStreamableHttpClient,
} from "./mcp-streamable-http-client";
import { createPinnedIntegrationTransport } from "@opengeni/capabilities";
import type { Settings } from "@opengeni/config";
import type {
  AccessGrant,
  ConnectorToolPermissionEntry,
  ConnectorToolPermissionsResponse,
  UpdateConnectorToolPermissionsRequest,
  ConnectionMetadata,
  McpServerConnectionRef,
  SessionMcpToolPermissionsQuery,
  SessionMcpToolPermissionsResponse,
  UpdateSessionMcpToolPermissionsRequest,
} from "@opengeni/contracts";
import { mcpToolRecommendsApproval } from "@opengeni/contracts";
import {
  buildConnectionTokenResolver,
  getConnectionMetadata,
  listEnabledMcpCapabilityServers,
  listConnectorToolPermissionPolicies,
  listChangedConnectorToolPermissions,
  updateConnectorToolPermissionPolicies,
  projectConnectorToolPermission,
  connectorToolPolicyRevision,
  ConnectorToolPermissionConflictError,
  listInstalledApiIntegrations,
  type Database,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import {
  fixedBridgeConnectorTools,
  GMAIL_REST_MCP_TOOLS,
  GOOGLE_CALENDAR_REST_MCP_TOOLS,
  gmailToolAvailableOnDeployment,
  gmailToolSupportsScopes,
  googleCalendarToolSupportsScopes,
  isOfficialGmailMcpConfig,
  isOfficialGoogleCalendarMcpConfig,
  isOfficialSlackMcpConfig,
  isOfficialDriveMcpConfig,
  isNangoDriveConfig,
  mergeDriveMcpTools,
  nangoDriveTools,
  sessionMcpApprovalConnectionId,
} from "@opengeni/runtime";
import { hasPermission } from "../access";
import {
  personalConnectionDelegationSourceForGrant,
  visibleMcpAccountConnections,
} from "./personal-connection-delegations";
import { buildCapabilityCatalog } from "./capabilities/catalog";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities/runtime-servers";
import { settingsWithApiIntegrationServers } from "./capabilities/api-integration-servers";
import {
  carryConnectorToolChoices,
  mirrorConnectorToolChoices,
} from "./connector-tool-choice-accounts";

export class ConnectorConnectionRequiredError extends HTTPException {
  constructor() {
    super(409, { message: "Connect an account to manage its tool permissions" });
  }
}

type Input = {
  db: Database;
  settings: Settings;
  workspaceId: string;
  grant: AccessGrant;
  capabilityId: string;
  personalOwnerVerified: boolean;
  connectionId?: string;
  instanceKey?: string;
};
type ListedTool = {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  annotations?:
    | {
        readOnlyHint?: boolean | undefined;
        destructiveHint?: boolean | undefined;
        title?: string | undefined;
      }
    | undefined;
  _meta?: Record<string, unknown> | undefined;
};

export function connectorToolGroup(tool: ListedTool): "read" | "write" | "other" {
  if (tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false)
    return "write";
  if (tool.annotations?.readOnlyHint === true) return "read";
  return "other";
}

/** A selector can supply discovery credentials only when one visible account
 * matches. Never apply one account's approval choices to an arbitrary sibling. */
export function unpinnedConnectorToolPermissionAccount<T extends ConnectionMetadata>(
  ref: McpServerConnectionRef,
  visible: T[],
  subjectId: string,
): T | null {
  const matches = visible.filter(
    (candidate) =>
      candidate.subjectId === (ref.subjectScope === "subject" ? subjectId : null) &&
      candidate.providerDomain === ref.providerDomain &&
      (!ref.kind || candidate.kind === ref.kind) &&
      candidate.status === "active",
  );
  if (matches.length > 1)
    throw new HTTPException(409, {
      message: "Choose one account to manage its tool permissions",
    });
  return matches[0] ?? null;
}

export function connectorToolPermissionReference(
  ref: McpServerConnectionRef,
  connectionId: string,
): McpServerConnectionRef {
  return { ...ref, accountSelection: undefined, connectionId };
}

async function resolveTarget(input: Input) {
  if (input.capabilityId.startsWith("api:")) {
    const own = await listInstalledApiIntegrations(
      input.db,
      input.workspaceId,
      input.personalOwnerVerified ? input.grant.subjectId : undefined,
    );
    // An API Integration a Personal workspace carries for its verified owner
    // is configured here like its own, with the same derived instance the
    // session runs with. Its account stays in its origin workspace.
    const carried = input.personalOwnerVerified
      ? await personalWorkspaceExtensionApiIntegrations(input.db, {
          workspaceId: input.workspaceId,
          accountId: input.grant.accountId,
          subjectId: input.grant.subjectId,
          ownIntegrations: own,
          takenServerIds: async () => [
            ...input.settings.mcpServers.map((server) => server.id),
            ...(await listEnabledMcpCapabilityServers(input.db, input.workspaceId)).map(
              (server) => server.id,
            ),
            ...own.map((integration) => integration.serverId),
          ],
        })
      : [];
    const originWorkspaceIdByServerId = new Map(
      carried.map((integration) => [
        integration.serverId,
        integration.personalExtension.originWorkspaceId,
      ]),
    );
    const integrations = [...own, ...carried].filter(
      (integration) => integration.capabilityId === input.capabilityId,
    );
    const accountId = (integration: (typeof integrations)[number]) =>
      integration.connectionRef?.connectionId ??
      sessionMcpApprovalConnectionId(integration.serverId, integration.baseUrl);
    const integration = integrations.find(
      (candidate) =>
        (!input.instanceKey || candidate.instanceKey === input.instanceKey) &&
        (!input.connectionId || accountId(candidate) === input.connectionId),
    );
    if (!integration) throw new HTTPException(404, { message: "Integration account unavailable" });
    const server = settingsWithApiIntegrationServers(
      { ...input.settings, mcpServers: [] },
      [integration],
      input.workspaceId,
    ).mcpServers[0];
    if (!server) throw new HTTPException(404, { message: "Integration account unavailable" });
    const connection = integration.connectionRef?.connectionId
      ? await getConnectionMetadata(
          input.db,
          originWorkspaceIdByServerId.get(integration.serverId) ?? input.workspaceId,
          integration.connectionRef.connectionId,
          input.grant.subjectId,
        )
      : null;
    const accounts = integrations.map((candidate) => ({
      connectionId: accountId(candidate),
      label: candidate.displayName,
      scope:
        candidate.connectionRef?.subjectScope === "subject"
          ? ("personal" as const)
          : candidate.connectionRef
            ? ("workspace" as const)
            : ("none" as const),
      instanceKey: candidate.instanceKey,
    }));
    return {
      server,
      connection,
      connectionId: accountId(integration),
      accountLabel: connection
        ? connectionAccountLabel(connection, integration.displayName)
        : integration.displayName,
      accounts,
      instanceKey: integration.instanceKey,
      listedTools: integration.revision.tools
        .filter((tool) => integration.allowedTools.includes(tool.id))
        .map((tool): ListedTool => ({
          name: tool.id,
          title: tool.name,
          description: tool.description,
          annotations: {
            readOnlyHint: tool.safety === "read",
            destructiveHint: tool.safety === "destructive",
          },
        })),
    };
  }
  const catalog = await buildCapabilityCatalog({
    db: input.db,
    workspaceId: input.workspaceId,
    settings: input.settings,
    accountId: input.grant.accountId,
    // Only the verified owner sees connectors carried into their Personal workspace.
    subjectId: input.personalOwnerVerified ? input.grant.subjectId : null,
  });
  const item = catalog.items.find((candidate) => candidate.id === input.capabilityId);
  if (
    !item ||
    !item.enabled ||
    item.kind !== "mcp" ||
    !item.runtime.mcpServerId ||
    item.source === "built_in" ||
    // A carried connector whose account stopped working is listed, not run.
    (item.metadata.personalExtension !== undefined && !item.runtime.available)
  ) {
    throw new HTTPException(404, { message: "Connected MCP connector not found" });
  }
  // Exactly the definition a session runs with: the same resolution,
  // including a connector a Personal workspace carries for its owner and the
  // integration backend switch, so the account whose choices are managed here
  // is the account a turn binds and enforces them for.
  const settings = await settingsWithEnabledCapabilityMcpServers(
    input.db,
    input.workspaceId,
    input.settings,
    {
      ...(input.personalOwnerVerified ? { subjectId: input.grant.subjectId } : {}),
      accountId: input.grant.accountId,
    },
  );
  const server = settings.mcpServers.find((candidate) => candidate.id === item.runtime.mcpServerId);
  if (!server || server.url !== item.endpointUrl)
    throw new HTTPException(409, { message: "Connector configuration is unavailable" });
  const ref = server.connectionRef;
  if (
    ref?.subjectScope === "subject" &&
    ref.accountSelection !== "all_eligible" &&
    !input.personalOwnerVerified
  )
    throw new HTTPException(403, {
      message: "Only the authenticated connection owner may manage personal tool permissions",
    });
  const source = personalConnectionDelegationSourceForGrant(input.grant);
  const visible = ref
    ? await visibleMcpAccountConnections(input.db, {
        accountId: input.grant.accountId,
        workspaceId: input.workspaceId,
        source:
          input.personalOwnerVerified && source.kind === "subject" ? source : { kind: "none" },
      })
    : [];
  const bindings = mcpAccountBindingsFromVisibleConnections({
    accountId: input.grant.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.personalOwnerVerified ? input.grant.subjectId : null,
    servers: [server],
    // Runtime admission can enumerate every eligible account. A permission
    // selector must also preserve the installation's explicit owner scope.
    connections:
      ref?.accountSelection === "all_eligible"
        ? visible
        : visible.filter((candidate) =>
            ref?.subjectScope === "subject"
              ? candidate.subjectId === input.grant.subjectId
              : candidate.subjectId === null,
          ),
  });
  const binding = bindings.find(
    (candidate) => !input.connectionId || candidate.connectionId === input.connectionId,
  );
  const connection = visible.find((candidate) => candidate.id === binding?.connectionId) ?? null;
  if (ref && !connection) {
    throw new ConnectorConnectionRequiredError();
  }
  if (connection?.subjectId && !input.personalOwnerVerified)
    throw new HTTPException(403, {
      message: "Only the authenticated connection owner may manage personal tool permissions",
    });
  const connectionId = connection?.id ?? sessionMcpApprovalConnectionId(server.id, server.url);
  if (input.connectionId && input.connectionId !== connectionId)
    throw new HTTPException(409, {
      message: "Connector account unavailable. Reload its permissions.",
    });
  return {
    server: binding ? { ...server, connectionRef: binding.connectionRef } : server,
    connection,
    connectionId,
    accountLabel: binding?.accountLabel ?? server.name ?? server.id,
    accounts: bindings.map((candidate) => ({
      connectionId: candidate.connectionId,
      label: candidate.accountLabel,
      scope: candidate.subjectScope === "subject" ? ("personal" as const) : ("workspace" as const),
    })),
    instanceKey: undefined,
    listedTools: null,
  };
}

/** Use the same adapter-owned identities as execution for reviewed local catalogs. */
export function reviewedConnectorToolCatalog(
  server: Pick<Settings["mcpServers"][number], "url" | "connectionRef" | "allowedTools">,
  grantedScopes: readonly string[],
  deployment: Pick<Settings, "gmailWatchTopicName">,
): ListedTool[] | null {
  const tools = isOfficialGmailMcpConfig(server.url, server.connectionRef)
    ? GMAIL_REST_MCP_TOOLS.filter(
        (tool) =>
          gmailToolSupportsScopes(tool.name, grantedScopes) &&
          gmailToolAvailableOnDeployment(tool.name, {
            watchTopicName: deployment.gmailWatchTopicName,
          }),
      )
    : isOfficialGoogleCalendarMcpConfig(server.url, server.connectionRef)
      ? GOOGLE_CALENDAR_REST_MCP_TOOLS.filter((tool) =>
          googleCalendarToolSupportsScopes(tool.name, grantedScopes),
        )
      : isOfficialSlackMcpConfig(server.url, server.connectionRef)
        ? slackRestMcpToolsForScopes(grantedScopes)
        : // Drive through Nango is served from Drive REST, never its hosted server.
          isNangoDriveConfig(server)
          ? nangoDriveTools().map((tool): ListedTool => ({
              name: tool.name,
              description: tool.description,
              annotations: {
                readOnlyHint: tool.annotations.readOnlyHint,
                destructiveHint: tool.annotations.destructiveHint,
              },
            }))
          : // A bridge's fixed tools: its hosted server is never what agents call.
            (fixedBridgeConnectorTools(server.url, server.connectionRef)?.map(
              (tool): ListedTool => ({
                name: tool.name,
                ...(tool.description ? { description: tool.description } : {}),
                ...(tool.annotations
                  ? {
                      annotations: {
                        readOnlyHint: tool.annotations.readOnlyHint,
                        destructiveHint: tool.annotations.destructiveHint,
                      },
                    }
                  : {}),
                ...(tool._meta ? { _meta: tool._meta } : {}),
              }),
            ) ?? null);
  return (
    tools?.filter((tool) => !server.allowedTools || server.allowedTools.includes(tool.name)) ?? null
  );
}

async function listTools(
  input: Input,
  target: Awaited<ReturnType<typeof resolveTarget>>,
): Promise<ListedTool[]> {
  if (target.listedTools !== null) return target.listedTools;
  const reviewed = reviewedConnectorToolCatalog(
    target.server,
    target.connection?.grantedScopes ?? [],
    input.settings,
  );
  if (reviewed !== null) return reviewed;
  let headers = { ...target.server.headers };
  if (target.server.connectionRef) {
    const result = await buildConnectionTokenResolver(input.db, input.settings, undefined, {
      // A shared key in an Opengeni vault lists its tools like any key.
      resolveCredentialReferences: serviceConnectionCredentialReferences({
        db: input.db,
        settings: input.settings,
      }),
    })({
      // The selected account's credentials remain in its origin workspace;
      // approval preferences remain scoped to the workspace being configured.
      workspaceId: target.connection?.workspaceId ?? input.workspaceId,
      ...(target.connection?.subjectId ? { subjectId: input.grant.subjectId } : {}),
      serverId: target.server.id,
      toolName: "tools/list",
      connectionRef: connectorToolPermissionReference(
        target.server.connectionRef,
        target.connectionId,
      ),
      destinationUrl: target.server.url,
    });
    if (result.status !== "ok") throw new Error("Reconnect this connector to load its tools.");
    headers = { ...headers, ...result.headers };
  }
  const pinned = createPinnedIntegrationTransport({ network: input.settings });
  const deadline = AbortSignal.timeout(15_000);
  const tools = await withMcpStreamableHttpClient(
    {
      url: target.server.url,
      clientName: "opengeni-tool-permissions",
      clientVersion: "0.1.0",
      timeoutMs: 15_000,
      requestInit: { headers },
      fetch: async (url, init) =>
        boundMcpResponseBody(
          await pinned.fetch(url.toString(), {
            ...init,
            signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
          }),
          MCP_MAX_RESPONSE_BYTES,
          bindMcpTelemetry(() => recordToolCatalogLimit("response_byte_limit", "rejected")),
        ),
    },
    (client) =>
      collectConnectorToolPages(client, deadline).catch((error: unknown) => {
        throw legacyMcpClientError(error);
      }),
  );
  const completeTools = isOfficialDriveMcpConfig(target.server) ? mergeDriveMcpTools(tools) : tools;
  return completeTools.filter(
    (tool) => !target.server.allowedTools || target.server.allowedTools.includes(tool.name),
  );
}

/** Collect discovery pages without changing the caller's connection or authority. */
export async function collectConnectorToolPages(
  client: Pick<McpStreamableHttpClient, "listTools">,
  deadline: AbortSignal,
): Promise<ListedTool[]> {
  const tools: ListedTool[] = [];
  const names = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined, {
      timeout: 15_000,
      maxTotalTimeout: 15_000,
      signal: deadline,
    });
    // Keep the first of a repeated name, as turns do, instead of losing the list.
    for (const tool of page.tools) {
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
    assertMcpToolListWithinBounds(tools);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor))
      throw new Error("The connector returned an invalid or oversized tool catalog.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return tools;
}

export async function getConnectorToolPermissions(
  input: Input,
): Promise<ConnectorToolPermissionsResponse> {
  const target = await resolveTarget(input);
  // An account first seen under this backend starts with the choices its
  // owner made for it under the other one.
  if (target.connection?.subjectId && input.personalOwnerVerified)
    await carryConnectorToolChoices(input.db, target.connection).catch((error: unknown) =>
      console.warn("[connectors] carrying tool choices to an account failed", {
        connectionId: target.connectionId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  const policyWorkspaceId = connectorToolPolicyWorkspaceId(input, target.connection);
  const policies = await listConnectorToolPermissionPolicies(input.db, {
    accountId: input.grant.accountId,
    workspaceId: policyWorkspaceId,
    connectionId: target.connectionId,
  });
  const changedTools = new Set(
    await listChangedConnectorToolPermissions(input.db, {
      accountId: input.grant.accountId,
      workspaceId: policyWorkspaceId,
      connectionId: target.connectionId,
      serverId: target.server.id,
    }),
  );
  const defaultPolicy = policies.find(
    (row) => row.serverId === target.server.id && row.toolName === "*" && row.actionName === "*",
  );
  let tools: ListedTool[] = [];
  let discoveryError: string | null = null;
  try {
    tools = await listTools(input, target);
    if (tools.some((tool) => tool.name === "*" || tool.name !== tool.name.trim())) {
      tools = tools.filter((tool) => tool.name !== "*" && tool.name === tool.name.trim());
      discoveryError =
        "The connector exposes a reserved or whitespace-padded tool name. Individual permissions for these names are unsupported, so they are omitted from tool groups. The connector default still applies.";
    }
  } catch {
    discoveryError =
      "Could not load the connector's tools. Try again or reconnect. Your saved permissions still apply.";
  }
  return {
    connectionId: target.connectionId,
    serverId: target.server.id,
    defaultPermission: defaultPolicy?.policy ?? null,
    tools: tools.map((tool): ConnectorToolPermissionEntry => ({
      name: tool.name,
      ...(changedTools.has(tool.name) ? { resetReason: "operation_changed" as const } : {}),
      ...((tool.title ?? tool.annotations?.title)
        ? { title: tool.title ?? tool.annotations?.title }
        : {}),
      ...(tool.description ? { description: tool.description } : {}),
      group: connectorToolGroup(tool),
      ...projectConnectorToolPermission(policies, {
        connectionId: target.connectionId,
        serverId: target.server.id,
        toolName: tool.name,
        defaultDecision:
          target.server.requireApproval === true ||
          (Array.isArray(target.server.requireApproval) &&
            target.server.requireApproval.includes(tool.name)) ||
          mcpToolRecommendsApproval(tool)
            ? "ask"
            : "allow",
      }),
    })),
    discoveryError,
    canManage: canManageConnectorPermissions(input.grant),
    appliesTo: "next_attempt",
    revision: connectorToolPolicyRevision(policies, target.connectionId, target.server.id),
    accountLabel: target.accountLabel,
    accounts: target.accounts,
    ...(target.instanceKey ? { instanceKey: target.instanceKey } : {}),
  };
}

/**
 * Where a login's tool choices are kept. A personal login's choices belong to
 * the login, so they live in the workspace it was connected from and follow
 * it to every workspace where its owner uses it. A workspace login's, or a
 * credential-free server's, belong to this workspace.
 */
function connectorToolPolicyWorkspaceId(
  input: Pick<Input, "workspaceId">,
  connection: { workspaceId: string; subjectId: string | null } | null,
): string {
  return connection?.subjectId ? connection.workspaceId : input.workspaceId;
}

function canManageConnectorPermissions(grant: AccessGrant): boolean {
  return (
    hasPermission(grant.permissions, "capabilities:manage") &&
    grant.principalKind !== "agent_attempt" &&
    grant.principalKind !== "service" &&
    !grant.serviceInitiator &&
    !grant.serviceInitiatorContext
  );
}

export async function updateConnectorToolPermissions(
  input: Input & { payload: UpdateConnectorToolPermissionsRequest },
): Promise<void> {
  if (!canManageConnectorPermissions(input.grant))
    throw new HTTPException(403, { message: "Connector management permission required" });
  if (
    input.payload.target === "tools" &&
    input.payload.toolNames.some((name) => name === "*" || name !== name.trim())
  )
    throw new HTTPException(400, {
      message: "Tool names must be exact and cannot use the connector-default wildcard.",
    });
  const target = await resolveTarget({
    ...input,
    connectionId: input.payload.connectionId,
    ...(input.payload.instanceKey ? { instanceKey: input.payload.instanceKey } : {}),
  });
  // Prevent a reconnect while the sheet is open from applying old choices to a new account.
  if (target.connectionId !== input.payload.connectionId)
    throw new HTTPException(409, {
      message: "The connector account changed. Reload its permissions.",
    });
  // A change never starts from a reset copy of the account's choices. If they
  // can't be brought over, nothing changes: an edit to an empty set would then
  // be mirrored over the other backend's account.
  if (target.connection?.subjectId)
    await carryConnectorToolChoices(input.db, target.connection).catch((error: unknown) => {
      console.warn("[connectors] carrying tool choices to an account failed", {
        connectionId: target.connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new HTTPException(409, {
        message: "This account's choices could not be loaded. Reload its permissions.",
      });
    });
  try {
    await updateConnectorToolPermissionPolicies(input.db, {
      accountId: input.grant.accountId,
      workspaceId: connectorToolPolicyWorkspaceId(input, target.connection),
      subjectId: input.grant.subjectId,
      connectionId: target.connectionId,
      serverId: target.server.id,
      toolNames:
        input.payload.target === "default"
          ? ["*"]
          : input.payload.target === "action"
            ? [input.payload.toolName]
            : input.payload.toolNames,
      ...(input.payload.target === "action" ? { actionName: input.payload.actionName } : {}),
      ...(input.payload.expectedRevision
        ? { expectedRevision: input.payload.expectedRevision }
        : {}),
      policy: input.payload.permission,
    });
  } catch (error) {
    if (error instanceof ConnectorToolPermissionConflictError)
      throw new HTTPException(409, { message: error.message });
    throw error;
  }
  // The same provider account under the other backend keeps the same choices.
  // A failure leaves them to the next change, which mirrors the whole set.
  if (target.connection?.subjectId)
    await mirrorConnectorToolChoices(input.db, target.connection, target.server.id).catch(
      (error: unknown) =>
        console.warn("[connectors] mirroring tool choices to an account failed", {
          connectionId: target.connectionId,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
}

/**
 * Same secret-free identity the runtime derives for a credential-free session MCP server.
 * Keyed to the exact URL: a different URL string gets different rules.
 */
export function sessionMcpToolPermissionConnectionId(serverId: string, url: string): string {
  return sessionMcpApprovalConnectionId(serverId, url);
}

type SessionMcpInput = {
  db: Database;
  workspaceId: string;
  grant: AccessGrant;
};

/**
 * Saved Allow/Ask/Block choices for a host-attached session MCP server. The
 * host owns the tool catalog; Opengeni owns the rules and enforces them on the
 * next attempt of every session in this workspace that attaches the same
 * server id and exact URL.
 */
export async function getSessionMcpToolPermissions(
  input: SessionMcpInput & { query: SessionMcpToolPermissionsQuery },
): Promise<SessionMcpToolPermissionsResponse> {
  const { serverId, url } = input.query;
  const connectionId = sessionMcpToolPermissionConnectionId(serverId, url);
  const policies = await listConnectorToolPermissionPolicies(input.db, {
    accountId: input.grant.accountId,
    workspaceId: input.workspaceId,
    connectionId,
  });
  const serverPolicies = policies.filter(
    (row) => row.serverId === serverId && row.actionName === "*",
  );
  return {
    connectionId,
    serverId,
    defaultPermission: serverPolicies.find((row) => row.toolName === "*")?.policy ?? null,
    tools: serverPolicies
      .filter((row) => row.toolName !== "*")
      .map((row) => ({ toolName: row.toolName, permission: row.policy }))
      .sort((left, right) => left.toolName.localeCompare(right.toolName)),
    revision: connectorToolPolicyRevision(policies, connectionId, serverId),
    canManage: canManageConnectorPermissions(input.grant),
    appliesTo: "next_attempt",
  };
}

/** Agents and service principals cannot change the permissions that bound them. */
export async function updateSessionMcpToolPermissions(
  input: SessionMcpInput & { payload: UpdateSessionMcpToolPermissionsRequest },
): Promise<void> {
  if (!canManageConnectorPermissions(input.grant))
    throw new HTTPException(403, { message: "Connector management permission required" });
  const { payload } = input;
  try {
    await updateConnectorToolPermissionPolicies(input.db, {
      accountId: input.grant.accountId,
      workspaceId: input.workspaceId,
      subjectId: input.grant.subjectId,
      connectionId: sessionMcpToolPermissionConnectionId(payload.serverId, payload.url),
      serverId: payload.serverId,
      toolNames: payload.target === "default" ? ["*"] : payload.toolNames,
      ...(payload.expectedRevision ? { expectedRevision: payload.expectedRevision } : {}),
      policy: payload.permission,
    });
  } catch (error) {
    if (error instanceof ConnectorToolPermissionConflictError)
      throw new HTTPException(409, { message: error.message });
    throw error;
  }
}
