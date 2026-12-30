import { OPENGENI_API_CONTRACT_REVISION } from "@opengeni/sdk";
import { OPENGENI_SLACK_BOT_REQUESTED_SCOPES } from "@opengeni/contracts/slack-bot-scopes";
export const workspaceId = "00000000-0000-4000-8000-000000000811";
export const siblingId = "00000000-0000-4000-8000-000000000812";
export const accountId = "00000000-0000-4000-8000-000000000813";
export const connectionId = "00000000-0000-4000-8000-000000000814";
export const now = "2026-09-07T00:00:00.000Z";
export type SlackFixtureState = {
  installed: boolean; routingSaves: number; disconnects: number; connectionsReady?: Promise<void>; multiple?: boolean;
  access?: Record<string, { enabled: boolean; generation: number; workspaceIds: string[] | null }>;
  routes?: Record<string, unknown[]>;
  machines?: unknown[];
  sessions?: Array<Record<string, unknown>>;
  draft?: Record<string, unknown>;
  defaultExecutionTarget?: { kind: "managed" } | { kind: "machine"; targetSandboxId: string };
  /** Signs in as a member who may manage connections but not the workspace. */
  member?: boolean;
  /** This person's own Slack accounts; `multiple` alone gives them one. */
  accounts?: ReturnType<typeof personalAccount>[];
  /** Offers the hosted Slack tools in the catalog and records what turns them on. */
  slackTools?: { enabled: boolean; enableRequests: unknown[] };
  /** Connect attempts this browser starts, and how the provider answered the last one. */
  connect?: { starts: Record<string, unknown>[]; attempt: Record<string, unknown> | null };
  deletedAccounts?: string[];
};
export const slackConsentUrl = "https://slack.com/oauth/v2/authorize?client_id=fixture&state=fixture";
const slackToolsId = "mcp:slack-personal-browser-fixture";
export async function slackFixtureResponse(request: Request, state: SlackFixtureState): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { "content-type": "application/json", "x-opengeni-api-contract": OPENGENI_API_CONTRACT_REVISION },
    });
    if (path.endsWith("/memory-slack-publications/configuration")) return json({ current: { enabled: false, revision: 1, connectionId, slackChannelId: "CDEV", slackChannelName: "#dev", autoImportances: ["major"], reviewImportances: ["normal"] } });
    if (path === "/v1/inbox" && request.method === "GET")
      return json({ items: [], needsYouCount: 0, unreadCount: 0 });
    if (path === "/v1/config/client")
      return json({
        deploymentRevision: "slack-settings-test",
        apiContractRevision: OPENGENI_API_CONTRACT_REVISION,
        defaultModel: "gpt-5.6-sol",
        defaultSandboxBackend: "docker",
        allowedModels: ["gpt-5.6-sol"],
        models: [],
        defaultReasoningEffort: "low",
        allowedReasoningEfforts: ["low"],
        mcpServers: [],
        fileUploads: { enabled: false, maxSizeBytes: 1_048_576 },
        // A local single-person deployment, whose person owns the
        // organization: sharing the Slack bot needs an organization admin.
        productAccessMode: "local",
        auth: { mode: "none" },
        structuredServices: { fileSystem: false, git: false, terminalEvents: false },
      });
    if (path === "/v1/access/me")
      return json({
        mode: "local",
        subjectId: "slack-test",
        subjectLabel: "Slack test",
        accountGrants: [state.member ? { accountId, role: "member", permissions: ["account:read"] } : { accountId, role: "owner", permissions: ["account:admin", "account:read"] }],
        workspaceGrants: [workspaceId, siblingId].map((id) => ({
          workspaceId: id,
          accountId,
          subjectId: "slack-test",
          permissions: [
            ...(state.member ? [] : ["workspace:admin", "capabilities:manage"]), "enrollments:read", "workspace:read",
            "connections:read",
            "connections:write",
            "capabilities:read",
            "sessions:create", "sessions:read", "scheduled_tasks:manage", "scheduled_tasks:run",
          ],
        })),
        defaultAccountId: accountId,
        defaultWorkspaceId: workspaceId,
      });
    if (path === "/v1/workspaces")
      return json([workspace(workspaceId, "Cloudgeni"), { ...workspace(siblingId, "Analytics"), settings: { defaultExecutionTarget: state.defaultExecutionTarget ?? { kind: "managed" } } }]);
    if (path.endsWith("/settings") && request.method === "PATCH") {
      const body = await request.json() as { defaultExecutionTarget?: SlackFixtureState["defaultExecutionTarget"] };
      if (body.defaultExecutionTarget) state.defaultExecutionTarget = body.defaultExecutionTarget;
      return json({ ...workspace(siblingId, "Analytics"), settings: { defaultExecutionTarget: state.defaultExecutionTarget } });
    }
    // Keep provider readiness independent of the connection lookup held during reload.
    if (path.endsWith("/connect/catalog"))
      return json([
        {
          id: "slack-bot",
          label: "Opengeni Slack bot",
          family: "slack",
          readiness: "available",
          ownership: ["workspace"],
          setup: ["oauth"],
        },
        {
          id: "slack-personal",
          label: "Slack account",
          family: "slack",
          readiness: "available",
          ownership: ["personal"],
          setup: ["oauth"],
        },
      ]);
    if (path.endsWith("/connect/attempts") && request.method === "GET") return json([]);
    if (path.endsWith("/connect/attempts") && request.method === "POST" && state.connect) {
      const input = await request.json() as Record<string, unknown>;
      state.connect.starts.push(input);
      state.connect.attempt = {
        id: `slack-attempt-${state.connect.starts.length}`, workspaceId: path.split("/")[3],
        providerId: input.providerId, ownership: input.ownership, revision: 1,
        state: "requires_user_action", credentialsCommitted: false, integrationInstalled: false,
        completionRequirement: "connection", expiresAt: new Date(Date.now() + 600_000).toISOString(),
        nextAction: { type: "authorize", url: slackConsentUrl },
      };
      return json(state.connect.attempt);
    }
    if (path.includes("/connect/attempts/") && state.connect?.attempt) return json(state.connect.attempt);
    if (path.endsWith(`/capabilities/${encodeURIComponent(slackToolsId)}/enable`) && state.slackTools) {
      state.slackTools.enableRequests.push(await request.json());
      state.slackTools.enabled = true;
      return json({ id: "00000000-0000-4000-8000-000000000821", accountId, workspaceId, capabilityId: slackToolsId, kind: "mcp", status: "active", config: {}, enabledBySubjectId: "slack-test", createdAt: now, updatedAt: now });
    }
    if (path.endsWith("/session-tenancy/capabilities")) return json({ activated: true, canCreatePrivate: false, reason: "not_activated", defaultVisibility: "workspace" });
    if (path.endsWith("/usage/me")) return json({ error: { code: "not_found", message: "Usage is not configured in this preview." } }, 404);
    if (path.endsWith("/new-session-draft")) {
      state.draft ??= { revision: 0, text: "", resources: [], tools: [], toolsProvided: false, model: "gpt-5.6-sol", reasoningEffort: "low", latencyMode: "standard", options: {}, selectionHistory: { projects: [{ channelId: null, targetSandboxId: "00000000-0000-4000-8000-000000000839", machines: [] }] }, updatedAt: null };
      if (request.method === "PUT") state.draft = { ...state.draft, ...await request.json() as object, revision: Number(state.draft.revision) + 1, updatedAt: now };
      return json(state.draft);
    }
    if (path.endsWith("/sessions")) return json(url.searchParams.get("view") === "page" ? { sessions: state.sessions ?? [], pinned: [], nextCursor: null } : state.sessions ?? []);
    const sampleSession = state.sessions?.find((item) => path.endsWith(`/sessions/${item.id}`));
    if (sampleSession) return json(sampleSession);
    if (path.endsWith("/realtime-model-catalog")) return json({ models: [] });
    if (path.endsWith("/model-catalog")) return json({ models: [], defaultSelection: null, creditsSelection: null });
    if (path.endsWith("/agent-learning/read")) return json({ settings: {}, version: 1, ownerKey: `workspace:${workspaceId}` });
    if (path.endsWith("/scheduled-tasks/hidden-chat")) return json({ schedules: [] });
    if (path.endsWith("/scheduled-tasks/private-summaries")) return json({ items: [], nextCursor: null });
    if (path.endsWith("/scheduled-tasks/attention")) return json({ items: [] });
    if (path.endsWith("/scheduled-tasks")) return json([]);
    if (path.endsWith("/video-generation")) return json({ policy: { enabledModelIds: [], fundingSource: "workspace_gateway", revision: 1 }, fundingOptions: [], availableModels: [] });
    if (path.endsWith("/sandbox-images")) return json({ images: [], selected: null });
    if (path.endsWith("/machines")) return json({ machines: state.machines ?? [] });
    if (path.endsWith("/vaults")) return json([]);
    const accounts = state.accounts ?? (state.multiple ? [personalAccount()] : []);
    if (path.endsWith("/connections/accounts")) return json({ connections: accounts });
    if (path.endsWith("/capabilities")) return json({ items: state.slackTools ? [slackToolsCapability(state.slackTools.enabled)] : [], installations: [] });
    if (path.endsWith("/connections")) {
      await state.connectionsReady;
      return json({ connections: [...(state.installed && path.includes(workspaceId) ? [bot(), ...(state.multiple ? [communityBot()] : [])] : []), ...accounts] });
    }
    if (path.endsWith("/connections/slack-bot/available"))
      return json({ connections: state.installed ? [bot(), ...(state.multiple ? [communityBot()] : [])] : [], organizationSharedConnectionIds: state.installed ? [connectionId, ...(state.multiple ? [communityBot().id] : [])] : [] });
    if (path.endsWith("/slack-bot/organization-access")) {
      const id = path.split("/").at(-3)!;
      const access = (state.access ??= {});
      if (request.method === "PUT") access[id] = { ...await request.json(), generation: (access[id]?.generation ?? 1) + 1 };
      return json(access[id] ?? { enabled: true, generation: 1, workspaceIds: null });
    }
    if (path.endsWith("/connections/slack-bot/bindings"))
      return json({ bindings: state.installed && path.includes(workspaceId) ? [binding(), ...(state.multiple ? [{ ...binding(), id: "00000000-0000-4000-8000-000000000819", connectionId: communityBot().id, slackTeamId: "TCOMMUNITY", slackTeamName: "Community", botId: "BCOMMUNITY", botUserId: "UCOMMUNITY" }] : [])] : [] });
    if (path.endsWith("/channel-routes")) {
      if (request.method === "PUT") {
        state.routingSaves++;
        const body = await request.json();
        (state.routes ??= {})[body.connectionId] = body.routes;
        return json({ routes: body.routes, routingEnabled: true });
      }
      return json({ routes: state.routes?.[url.searchParams.get("connectionId") ?? connectionId] ?? [], routingEnabled: true });
    }
    if (path.endsWith("/reaction-channels"))
      return json({ channels: [{ id: "CDEV", name: "dev", isPrivate: false }], nextCursor: null });
    if (request.method === "DELETE" && path.endsWith(connectionId)) {
      state.disconnects++;
      return json({});
    }
    if (request.method === "DELETE" && path.includes("/connections/") && state.accounts) {
      const id = path.split("/").at(-1)!;
      (state.deletedAccounts ??= []).push(id);
      state.accounts = state.accounts.filter((account) => account.id !== id);
      return json({});
    }

    if (path.endsWith("/tool-permissions"))
      return json({
        connectionId: url.searchParams.get("connectionId") ?? connectionId,
        serverId: "slack",
        defaultPermission: "ask",
        tools: [],
        discoveryError: null,
        canManage: true,
      });
    if (path.endsWith("/skills/search")) return json({ items: [], nextCursor: null });
    if (path.endsWith("/skills")) return json({ skills: [] });
    if (path.endsWith("/skills/content")) return json({ skills: [], nextCursor: null });
    if (path.endsWith("/capabilities/discovery/plugins"))
      return json({ items: [], total: 0, nextOffset: null });
    if (path.endsWith("/plugins")) return json({ plugins: [] });
    if (path.endsWith("/integrations/definitions")) return json({ definitions: [] });
    if (path.endsWith("/integrations")) return json({ integrations: [] });
    if (path.endsWith("/sessions"))
      return json({
        sessions: [],
        pinned: [],
        pinnedTruncated: false,
        nextCursor: null,
        filtersApplied: true,
        sortBy: url.searchParams.get("sortBy") ?? "updatedAt",
        archiveStatus: url.searchParams.get("archiveStatus") ?? "active",
        ...(url.searchParams.get("needsYouOnly") === "true" ? { needsYouOnly: true } : {}),
        ...(url.searchParams.get("includeTotals") === "true"
          ? { totals: { needsYouCount: 0, groups: [] } }
          : {}),
      });
    if (path.endsWith("/channels") || path.endsWith("/rigs") || path.endsWith("/variable-sets"))
      return json([]);
    if (path.endsWith("/github/app"))
      return json({ configured: false, status: "disabled", missing: [], installUrl: null, installations: [] });
    return json({});
}

function workspace(id: string, name: string) {
  return {
    id,
    accountId,
    kind: "shared",
    name,
    slug: name.toLowerCase(),
    externalSource: null,
    externalId: null,
    agentInstructions: null,
    settings: {},
    inferenceControl: {
      state: "active",
      revision: 0,
      reason: null,
      changedBy: null,
      changedAt: null,
    },
    defaultRigId: null,
    createdAt: now,
    updatedAt: now,
  };
}
function bot() {
  return {
    id: connectionId,
    accountId,
    workspaceId,
    subjectId: null,
    providerDomain: "slack.com",
    kind: "app_install",
    status: "active",
    grantedScopes: [...OPENGENI_SLACK_BOT_REQUESTED_SCOPES],
    expiresAt: null,
    lastRefreshAt: now,
    lastUsedAt: now,
    lastError: null,
    version: 1,
    verifiedInstallAt: now,
    verifiedInstallVersion: 1,
    metadata: {
      credentialRole: "opengeni_slack_bot",
      credentialLabel: "OpenGeni Slack bot",
      slackTeamId: "TACME",
      slackTeamName: "Cloudgeni",
      botId: "BACME",
      botUserId: "UACME",
      botDisplayName: "Opengeni",
    },
    createdBySubjectId: "slack-test",
    updatedBySubjectId: "slack-test",
    createdAt: now,
    updatedAt: now,
  };
}
function binding() {
  return {
    id: "00000000-0000-4000-8000-000000000815",
    accountId,
    accountName: "Cloudgeni",
    workspaceId,
    workspaceName: "Cloudgeni",
    connectionId,
    connectionStatus: "active",
    connectionVersion: 1,
    slackTeamId: "TACME",
    slackTeamName: "Cloudgeni",
    botId: "BACME",
    botUserId: "UACME",
    botDisplayName: "Opengeni",
    state: "active",
    quarantineReason: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function communityBot() {
  const row = bot();
  return { ...row, id: "00000000-0000-4000-8000-000000000818", metadata: { ...row.metadata, slackTeamId: "TCOMMUNITY", slackTeamName: "Community", botId: "BCOMMUNITY", botUserId: "UCOMMUNITY" } };
}
/** One of this person's own Slack accounts. */
export function personalAccount(id = "00000000-0000-4000-8000-000000000820", slackTeamName = "Cloudgeni") {
  return { ...bot(), id, kind: "oauth2", subjectId: "slack-test", metadata: { slackUserName: "Alex", slackUserId: "UALEX", slackTeamId: `T${slackTeamName.toUpperCase()}`, slackTeamName, mcpUrl: "https://mcp.slack.com/mcp" } };
}
function slackToolsCapability(enabled: boolean) {
  return {
    id: slackToolsId, kind: "mcp", source: "registry", name: "Slack personal",
    description: "Use your own Slack account.", category: "integrations", tags: ["slack"],
    homepageUrl: "https://slack.com", endpointUrl: "https://mcp.slack.com/mcp", installUrl: null,
    authModel: "credential_ref", providerDomain: "slack.com", surfaceType: "mcp", transport: "streamable-http",
    mcpUrl: "https://mcp.slack.com/mcp", authKind: "oauth2", credentialFacts: [], tier: "verified",
    provenance: "browser-fixture", logoAssetPath: null, importBatchId: null, stale: false, staleAt: null, tools: [],
    runtime: { available: true, mcpServerId: "slack-personal-browser-fixture", transport: "streamable-http", notes: null, catalogTrust: { state: "trusted", reason: "browser_fixture" } },
    actions: enabled ? ["configure", "repair", "disconnect", "inspect"] : ["connect", "inspect"],
    enabled, enabledReason: null, connectionRef: null,
    metadata: { providerDomain: "slack.com", connectionOwnership: "personal_only" }, createdAt: now, updatedAt: now,
  };
}
