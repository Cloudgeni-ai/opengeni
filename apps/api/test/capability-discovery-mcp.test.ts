import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import {
  FIKEN_CREDENTIAL_LABEL,
  FIKEN_CREDENTIAL_ROLE,
  TOOL_DISCOVERY_CARD_META_KEY,
  type AccessGrant,
  type FirstPartyMcpToolName,
  type SessionToolPolicy,
} from "@opengeni/contracts";
import {
  createCatalogItem,
  expandMcpAccountRoutes,
  mcpAccountRouteId,
  settingsWithEnabledCapabilityMcpServers,
  type ApiRouteDeps,
} from "@opengeni/core";
import {
  createImportBatch,
  enableCapabilityInstallation,
  upsertCapabilityCatalogItem,
  upsertRegistryCapabilityCatalogItem,
  persistAttemptToolCatalog,
  bootstrapWorkspace,
  createDb,
  createConnection,
  ensureManagedAccessForUser,
  getConnectionMetadata,
  setConnectionStatus,
  createSession,
  deleteWorkspace,
  finalizeEnrollmentByToken,
  installApiIntegration,
  listInstalledApiIntegrations,
  listGitHubInstallationsForWorkspace,
  listSessionEvents,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let workspace: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("capability-discovery-mcp");
  if (!shared) {
    console.warn("[capability-discovery-mcp] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "capability-discovery-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Capability discovery test",
    workspaceExternalSource: "capability-discovery-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Capability discovery test",
    subjectId: `subject-${suffix}`,
  });
  workspace = access.workspaceGrants[0]!;
}, 180_000);

afterAll(async () => {
  if (client && workspace) await deleteWorkspace(client.db, workspace.workspaceId);
  await client?.close();
  await shared?.release();
}, 60_000);

describe("agent capability discovery MCP (real PostgreSQL)", () => {
  test("unconnected 1Password is discoverable and can post a protected human setup card", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const selection: FirstPartyMcpToolName[] = [
      "capability_catalog_search",
      "capability_authorization_request",
    ];
    const attempt = await seedAttempt(false, selection);
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: selection },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "onepassword-discovery-test", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      const search = await mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query: "1Password" },
      });
      expect(search.isError).not.toBe(true);
      const body = mcpJson(search) as { matches: Array<{ capabilityId: string; setup: unknown }> };
      expect(
        body.matches.find((entry) => entry.capabilityId === "api:1password")?.setup,
      ).toMatchObject({
        status: "authorization_required",
        action: "connect",
        nextAction: { toolName: "capability_authorization_request", capabilityId: "api:1password" },
      });
      const request = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:1password",
          rationale: "Use the requested vaults.",
        },
      });
      expect(request.isError).not.toBe(true);
      const events = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(events).toHaveLength(1);
      expect(mcpJson(request)).toMatchObject({
        status: "authorization_requested",
        cardShown: true,
        eventId: events[0]!.id,
      });
      expect(events[0]?.payload).toMatchObject({
        capability: { id: "api:1password", action: "connect" },
      });
    } finally {
      await mcp.close();
      await server.close();
    }
  });
  test("a card tool discovery shows is not posted again until the person writes; a model call is unchanged", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const selection: FirstPartyMcpToolName[] = [
      "capability_catalog_search",
      "capability_authorization_request",
    ];
    const attempt = await seedAttempt(false, selection);
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: selection },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "discovery-card-once", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    const cards = async () =>
      (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
        (event) => event.type === "tool.auth_needed",
      );
    const request = (fromDiscovery: boolean) =>
      mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: "api:1password", rationale: "Connect 1Password." },
        ...(fromDiscovery ? { _meta: { [TOOL_DISCOVERY_CARD_META_KEY]: true } } : {}),
      });
    try {
      const first = await request(true);
      expect(first.isError).not.toBe(true);
      const shown = await cards();
      expect(shown).toHaveLength(1);
      expect(mcpJson(first)).toMatchObject({
        status: "authorization_requested",
        cardShown: true,
        eventId: shown[0]!.id,
      });
      expect(mcpJson(first)).not.toHaveProperty("alreadyShown");
      expect((mcpJson(first) as { message: string }).message).toContain(
        "you get an update and continue then",
      );
      // A repeated search names the card already in the chat, keeping the
      // status and guidance of a posted card.
      const again = await request(true);
      expect(mcpJson(again)).toMatchObject({
        status: "authorization_requested",
        action: "connect",
        cardShown: true,
        alreadyShown: true,
        eventId: shown[0]!.id,
        message: `${(mcpJson(first) as { message: string }).message.replace(" was posted", " is already in this chat")} It was not posted again.`,
      });
      expect(await cards()).toHaveLength(1);
      // The model's own call still posts its card, as before.
      const model = await request(false);
      expect(mcpJson(model)).toMatchObject({ cardShown: true });
      expect(mcpJson(model)).not.toHaveProperty("alreadyShown");
      expect(await cards()).toHaveLength(2);
    } finally {
      await mcp.close();
      await server.close();
    }
  });
  test("custom MCP proposal only posts an attempt-fenced human review event", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const attempt = await seedAttempt(false, ["custom_mcp_setup_request"]);
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: ["custom_mcp_setup_request"] },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "custom-mcp-proposal", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      const invalid = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Internal Tools",
          endpointUrl: "http://localhost:8000/mcp",
          rationale: "Read the internal tools.",
        },
      });
      expect(invalid.isError).toBe(true);
      const secret = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Internal Tools",
          endpointUrl: "https://mcp.example.test/mcp?token=secret",
          rationale: "Read the internal tools.",
        },
      });
      expect(secret.isError).toBe(true);
      const result = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Internal Tools",
          endpointUrl: "https://mcp.example.test/mcp",
          rationale: "Use the server to find the requested records.",
        },
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(mcpJson(result)).toMatchObject({ status: "setup_requested" });
      // The chat continues on its own once the person finishes the card.
      expect((mcpJson(result) as { message: string }).message).toContain(
        "don't ask them to tell you when they're done",
      );
      const notices = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        turnId: attempt.turnId,
        turnAttemptId: attempt.attemptId,
        payload: {
          serverId: "opengeni",
          toolName: "custom_mcp_setup_request",
          providerDomain: "mcp.example.test",
          setupRequest: {
            kind: "mcp",
            name: "Internal Tools",
            endpointUrl: "https://mcp.example.test/mcp",
          },
        },
      });
      const prepared = {
        name: "Prepared Records",
        endpointUrl: "https://records.example.test/mcp",
        headers: [
          { name: "X-Region", value: "north" },
          { name: "Authorization", secret: "key", prefix: "Bearer " },
        ],
        secretFields: [{ id: "key", label: "API key" }],
      };
      for (const ownership of ["personal", "workspace"]) {
        const preparedResult = await mcp.callTool({
          name: "custom_mcp_setup_request",
          arguments: {
            name: prepared.name,
            endpointUrl: prepared.endpointUrl,
            rationale: "Find records.",
            ownership,
            mcpSetup: prepared,
          },
        });
        expect(preparedResult.isError).not.toBe(true);
        const posted = (
          await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
        )
          .filter((event) => event.type === "tool.auth_needed")
          .at(-1);
        expect(posted?.payload).toMatchObject({ setupRequest: { ownership, mcpSetup: prepared } });
      }
      for (const change of [
        { ownership: undefined },
        { endpointUrl: "https://different.example.test/mcp" },
        {
          mcpSetup: {
            ...prepared,
            headers: [{ name: "Authorization", value: "bad-literal" }],
            secretFields: [],
          },
        },
      ]) {
        const invalidResult = await mcp.callTool({
          name: "custom_mcp_setup_request",
          arguments: {
            name: prepared.name,
            endpointUrl: prepared.endpointUrl,
            rationale: "Find records.",
            ownership: "personal",
            mcpSetup: prepared,
            ...change,
          },
        });
        expect(invalidResult.isError).toBe(true);
      }
      expect(
        (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
          (event) => event.type === "tool.auth_needed",
        ),
      ).toHaveLength(3);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test.each([
    ["personal", true],
    ["workspace", true],
    ["personal", false],
    ["workspace", false],
  ] as const)(
    "prepared MCP reuses the existing %s scope without another key (tools available: %s)",
    async (ownership, available) => {
      if (!shared) throw new Error("Real PostgreSQL fixture required");
      const endpointUrl = `https://reuse-${crypto.randomUUID()}.example.test/mcp`;
      const ownId = `reuse-${crypto.randomUUID()}`;
      const createdIds: string[] = [];
      for (const candidate of ["other", "own"] as const) {
        const serverId = candidate === "own" ? ownId : `other-${crypto.randomUUID()}`;
        createdIds.push(`mcp:${serverId}`);
        const personal = (ownership === "personal") === (candidate === "own");
        await upsertCapabilityCatalogItem(client.db, {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          id: `mcp:${serverId}`,
          kind: "mcp",
          source: "manual",
          name: candidate === "other" ? "A different scope" : "Z requested scope",
          endpointUrl,
          authModel: "native_connection",
          metadata: { mcpServerId: serverId },
        });
        await enableCapabilityInstallation(client.db, {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          capabilityId: `mcp:${serverId}`,
          kind: "mcp",
          metadata: { mcpConnectivity: { status: "ok" } },
          config: {
            connectionRef: {
              providerDomain: new URL(endpointUrl).hostname,
              kind: "api_key",
              subjectScope: personal ? "subject" : "workspace",
              accountSelection: "all_eligible",
              resource: endpointUrl,
            },
          },
        });
      }
      const attempt = await seedAttempt(false, ["custom_mcp_setup_request"]);
      await persistAttemptToolCatalog(
        client.db,
        createAttemptToolEnvironment({
          scope: { ...attempt, accountId: workspace.accountId, workspaceId: workspace.workspaceId },
          generation: 1,
          definitions: available
            ? [
                {
                  identity: { serverId: ownId, toolName: "read_records" },
                  modelName: `${ownId}__read_records`,
                  description: "Read records",
                  inputSchema: { type: "object" },
                  source: "mcp",
                  approval: "none",
                  execute: async () => ({ content: [] }),
                },
              ]
            : [],
        }).catalog,
      );
      const server = buildOpenGeniMcpServer(
        { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: { ...attempt, firstPartyMcpTools: ["custom_mcp_setup_request"] },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "prepared-reuse", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      try {
        const result = await mcp.callTool({
          name: "custom_mcp_setup_request",
          arguments: {
            name: "Records",
            endpointUrl,
            ownership,
            rationale: "Read records",
            mcpSetup: {
              name: "Records",
              endpointUrl,
              headers: [{ name: "Authorization", secret: "key", prefix: "Bearer " }],
              secretFields: [{ id: "key", label: "API key" }],
            },
          },
        });
        expect(result.isError).not.toBe(true);
        expect(mcpJson(result)).toMatchObject({
          status: "already_in_catalog",
          capabilityId: `mcp:${ownId}`,
          setup: { status: available ? "ready" : "unavailable" },
        });
        expect(
          (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
            (event) => event.type === "tool.auth_needed",
          ),
        ).toHaveLength(0);
      } finally {
        await Promise.all([mcp.close(), server.close()]);
        for (const id of createdIds) {
          await shared.admin`DELETE FROM capability_installations WHERE workspace_id=${workspace.workspaceId} AND capability_id=${id}`;
          await shared.admin`DELETE FROM capability_catalog_items WHERE workspace_id=${workspace.workspaceId} AND id=${id}`;
        }
      }
    },
  );

  test("Fiken setup distinguishes connection health, human tool selection, and exact attempt availability", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const connection = await createConnection(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      providerDomain: "fiken.no",
      kind: "oauth2",
      credentialEncrypted: "unused-test-credential",
      metadata: {
        credentialRole: FIKEN_CREDENTIAL_ROLE,
        credentialLabel: FIKEN_CREDENTIAL_LABEL,
        companies: [],
        defaultCompanySlug: null,
        verifiedAt: new Date().toISOString(),
      },
    });
    for (const scenario of [
      {
        connection: "active",
        selected: false,
        exposed: "session_get",
        status: "authorization_required",
        action: "enable",
      },
      {
        connection: "active",
        selected: true,
        exposed: "session_get",
        status: "unavailable",
        action: null,
      },
      {
        connection: "active",
        selected: true,
        exposed: "fiken_companies_list",
        status: "ready",
        action: null,
      },
      {
        connection: "needs_reauth",
        selected: true,
        exposed: "fiken_companies_list",
        status: "authorization_required",
        action: "connect",
      },
      {
        connection: "revoked",
        selected: false,
        exposed: "session_get",
        status: "authorization_required",
        action: "connect",
      },
    ] as const) {
      const current = await getConnectionMetadata(
        client.db,
        workspace.workspaceId,
        connection.id,
        null,
      );
      expect(current).not.toBeNull();
      expect(
        await setConnectionStatus(client.db, workspace.workspaceId, scenario.connection, null, {
          id: connection.id,
          version: current!.version,
          subjectId: null,
        }),
      ).toBe(true);
      const selection: FirstPartyMcpToolName[] = [
        "capability_catalog_search",
        "capability_authorization_request",
        ...(scenario.selected ? ["fiken_companies_list" as const] : []),
      ];
      const attempt = await seedAttempt(false, selection);
      await persistAttemptToolCatalog(
        client.db,
        createAttemptToolEnvironment({
          scope: { ...attempt, accountId: workspace.accountId, workspaceId: workspace.workspaceId },
          generation: 1,
          definitions: [
            {
              identity: { serverId: "opengeni", toolName: scenario.exposed },
              modelName: `opengeni__${scenario.exposed}`,
              description: "Fixture tool",
              inputSchema: { type: "object" },
              source: "mcp",
              approval: "none",
              execute: async () => ({ content: [] }),
            },
          ],
        }).catalog,
      );
      const server = buildOpenGeniMcpServer(
        { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read", "connections:read"],
          principalKind: "agent_attempt",
          metadata: { ...attempt, firstPartyMcpTools: selection },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "fiken-discovery-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      try {
        const search = await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query: "Fiken" },
        });
        expect(search.isError).not.toBe(true);
        const body = mcpJson(search) as {
          matches: Array<{ capabilityId: string; setup: { detail: string } }>;
        };
        const match = body.matches.find((entry) => entry.capabilityId === "api:fiken");
        expect(match?.setup).toMatchObject({
          status: scenario.status,
          action: scenario.action,
          nextAction: scenario.action
            ? { toolName: "capability_authorization_request", capabilityId: "api:fiken" }
            : null,
        });
        if (scenario.action === "enable")
          expect(match?.setup.detail).toContain("Fiken is connected");
        const request = await mcp.callTool({
          name: "capability_authorization_request",
          arguments: {
            capabilityId: "api:fiken",
            rationale: "Read the requested accounting data.",
          },
        });
        expect(request.isError).not.toBe(true);
        expect(mcpJson(request)).toMatchObject({
          status: scenario.action ? "authorization_requested" : scenario.status,
        });
        const events = (
          await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
        ).filter((event) => event.type === "tool.auth_needed");
        expect(events).toHaveLength(scenario.action ? 1 : 0);
        if (scenario.action)
          expect(events[0]?.payload).toMatchObject({
            capability: { id: "api:fiken", action: scenario.action },
          });
        // Discovery and the setup card never widen the agent's own selection.
        const tools = await mcp.listTools();
        expect(tools.tools.some((tool) => tool.name === "fiken_companies_list")).toBe(
          scenario.selected,
        );
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    }
  }, 60_000);
  test("finds GitHub, requests human authorization, and persists no grant", async () => {
    if (!shared) return;
    const attempt = await seedAttempt();
    const bus = new MemoryEventBus();
    const agentGrant: AccessGrant = {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: ["workspace:read"],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        executionGeneration: attempt.executionGeneration,
        firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
      },
    };
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings({
          githubAppId: "12345",
          githubClientId: "github-client",
          githubClientSecret: "github-secret",
          githubAppSlug: "opengeni-test",
          githubAppPrivateKey: "test-private-key",
        }),
        db: client.db,
        bus,
        githubStateSecret: "capability-discovery-state-secret",
      } as ApiRouteDeps,
      agentGrant,
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "capability-discovery-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      const search = await mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query: "GitHub repositories" },
      });
      expect(search.isError).not.toBe(true);
      const searchBody = mcpJson(search) as {
        matches: Array<{
          capabilityId: string;
          providerDomain: string | null;
          setup: { status: string; action: string | null };
        }>;
      };
      expect(searchBody.matches[0]).toMatchObject({
        capabilityId: "api:github-app",
        providerDomain: "github.com",
        setup: {
          status: "authorization_required",
          action: "connect",
          nextAction: {
            toolName: "capability_authorization_request",
            capabilityId: "api:github-app",
          },
        },
      });

      const request = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:github-app",
          rationale: "Repository access is needed to inspect and update the requested code.",
        },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toMatchObject({
        capabilityId: "api:github-app",
        status: "authorization_requested",
        action: "connect",
      });

      const events = await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId);
      const authEvent = events.find((event) => event.type === "tool.auth_needed");
      expect(authEvent).toMatchObject({
        turnId: attempt.turnId,
        turnAttemptId: attempt.attemptId,
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: "github.com",
          capability: {
            id: "api:github-app",
            action: "connect",
          },
        },
      });
      expect(bus.published.flat().some((event) => event.id === authEvent?.id)).toBe(true);
      expect(await listGitHubInstallationsForWorkspace(client.db, workspace.workspaceId)).toEqual(
        [],
      );
      const [installationCount] = await shared.admin<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM capability_installations
        WHERE workspace_id = ${workspace.workspaceId}`;
      expect(installationCount?.count).toBe(0);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);
  test("finds a marketplace plugin and posts its install card", async () => {
    if (!shared) return;
    const selection: FirstPartyMcpToolName[] = [
      "capability_catalog_search",
      "capability_authorization_request",
    ];
    const attempt = await seedAttempt(false, selection);
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: selection },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "plugin-discovery-test", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      const pluginId = "plugin:marketplace/anthropic/sentry";
      const search = await mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query: "Sentry plugin", limit: 20 },
      });
      expect(search.isError).not.toBe(true);
      const body = mcpJson(search) as {
        matches: Array<{ capabilityId: string; kind: string; setup: unknown }>;
      };
      expect(body.matches.find((entry) => entry.capabilityId === pluginId)).toMatchObject({
        kind: "plugin",
        setup: {
          status: "authorization_required",
          action: "enable",
          nextAction: { toolName: "capability_authorization_request", capabilityId: pluginId },
        },
      });
      const request = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: pluginId, rationale: "Triage the errors you asked about." },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toMatchObject({
        capabilityId: pluginId,
        status: "authorization_requested",
        action: "enable",
      });
      expect(JSON.stringify(mcpJson(request))).toContain("plugin card was posted");
      const events = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(events.at(-1)?.payload).toMatchObject({
        capability: { id: pluginId, action: "enable" },
      });
      // Asking is all it does: nothing is installed.
      const [installs] = await shared.admin<{ count: number }[]>`
        SELECT count(*)::int AS count FROM capability_plugin_installations
        WHERE workspace_id = ${workspace.workspaceId}`;
      expect(installs?.count).toBe(0);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);
  test("without public Skill sources, a plugin that imports Skills is neither found nor carded", async () => {
    if (!shared) return;
    const selection: FirstPartyMcpToolName[] = [
      "capability_catalog_search",
      "capability_authorization_request",
    ];
    const attempt = await seedAttempt(false, selection);
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings({ publicSkillSourcesEnabled: false }),
        db: client.db,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: selection },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "plugin-discovery-off-test", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      const sentry = "plugin:marketplace/anthropic/sentry";
      const search = async (query: string) =>
        (
          mcpJson(
            await mcp.callTool({
              name: "capability_catalog_search",
              arguments: { query, limit: 20 },
            }),
          ) as { matches: Array<{ capabilityId: string }> }
        ).matches.map((match) => match.capabilityId);
      expect(await search("Sentry plugin")).not.toContain(sentry);
      // A plugin with only MCP servers is still offered.
      expect(await search("Gmail plugin")).toContain("plugin:marketplace/openai/gmail");
      const request = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: sentry, rationale: "Triage the errors you asked about." },
      });
      expect(request.isError).toBe(true);
      expect(
        (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).some(
          (event) => event.type === "tool.auth_needed",
        ),
      ).toBe(false);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("a plugin whose MCP server the catalog also offers as a connection names that connection", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const connectionId = `mcp:personal-mail-${crypto.randomUUID()}`;
    await upsertCapabilityCatalogItem(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      id: connectionId,
      kind: "mcp",
      source: "manual",
      name: "Personal mail",
      endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1/",
      authModel: "oauth2",
      metadata: { mcpServerId: `personal-mail-${crypto.randomUUID()}` },
    });
    const search = async (settings: ReturnType<typeof testSettings>, query: string) => {
      const attempt = await seedAttempt();
      const server = buildOpenGeniMcpServer(
        { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "plugin-connection-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      try {
        const result = await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query, limit: 20 },
        });
        expect(result.isError).not.toBe(true);
        return mcpJson(result) as {
          matches: Array<{ capabilityId: string; setup: { status: string; detail: string } }>;
        };
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    };
    const plugin = (body: Awaited<ReturnType<typeof search>>, id: string) =>
      body.matches.find((match) => match.capabilityId === id)!;

    const gmail = plugin(
      await search(testSettings({ googleConnectorSetupEnabled: true }), "email"),
      "plugin:marketplace/openai/gmail",
    );
    expect(gmail.setup.status).toBe("authorization_required");
    expect(gmail.setup.detail).toContain(
      `For the person's own account, offer the Personal mail connection (${connectionId}) instead: call capability_authorization_request with its capabilityId. Installing the plugin is for everyone in the workspace.`,
    );
    // The named connection is offered on its own with a setup the person can start.
    const own = plugin(
      await search(testSettings({ googleConnectorSetupEnabled: true }), "Personal mail"),
      connectionId,
    );
    expect(own.setup.status).toBe("authorization_required");
    // Plugins without such a connection keep the plain install text.
    const sentry = plugin(
      await search(testSettings({ googleConnectorSetupEnabled: true }), "Sentry plugin"),
      "plugin:marketplace/anthropic/sentry",
    );
    expect(sentry.setup.detail).toBe(
      "Not installed. The person can review what the sentry plugin adds and install it for the workspace from its card.",
    );
    // Later tests search the same workspace for Gmail.
    await shared.admin`delete from capability_catalog_items where id = ${connectionId} and workspace_id = ${workspace.workspaceId}`;
  }, 60_000);
  test("'connect Microsoft Dynamics' shows a card that asks for the environment, and turns an address into the card's endpoint", async () => {
    if (!shared) return;
    const settings = testSettings({
      microsoftDynamicsClientId: "dynamics-client",
      microsoftDynamicsClientSecret: "dynamics-secret",
    });
    const attempt = await seedAttempt(false, [
      "capability_catalog_search",
      "capability_authorization_request",
      "custom_mcp_setup_request",
    ]);
    const server = buildOpenGeniMcpServer(
      { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          ...attempt,
          firstPartyMcpTools: [
            "capability_catalog_search",
            "capability_authorization_request",
            "custom_mcp_setup_request",
          ],
        },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "dynamics-discovery", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    try {
      const searched = mcpJson(
        await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query: "connect Microsoft Dynamics" },
        }),
      ) as {
        matches: Array<{
          capabilityId: string;
          setup: { status: string; detail: string; nextAction: unknown };
        }>;
      };
      expect(searched.matches[0]).toMatchObject({
        capabilityId: "api:microsoft-dynamics",
        setup: {
          status: "authorization_required",
          connectInputs: [{ id: "endpointUrl", label: "Environment address" }],
          nextAction: { toolName: "capability_authorization_request" },
        },
      });
      expect(searched.matches[0]!.setup.detail).toContain("capability_authorization_request");
      // The card asks the person for the environment: no question in chat first.
      const requested = mcpJson(
        await mcp.callTool({
          name: "capability_authorization_request",
          arguments: { capabilityId: "api:microsoft-dynamics", rationale: "Answer CRM questions." },
        }),
      ) as Record<string, unknown>;
      expect(requested).toMatchObject({
        capabilityId: "api:microsoft-dynamics",
        status: "authorization_requested",
        cardShown: true,
      });
      expect(requested.message).toContain("asks the person for the environment address");
      const proposed = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Microsoft Dynamics",
          endpointUrl: "https://contoso.crm4.dynamics.com/main.aspx?appid=1&pagetype=entitylist",
          rationale: "Answer CRM questions.",
        },
      });
      expect(proposed.isError, JSON.stringify(proposed)).not.toBe(true);
      const notices = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(notices).toHaveLength(2);
      expect(notices[0]!.payload).toMatchObject({
        reason: "missing_connection",
        capability: {
          id: "api:microsoft-dynamics",
          inputs: [
            {
              id: "endpointUrl",
              label: "Environment address",
              placeholder: "https://contoso.crm4.dynamics.com",
            },
          ],
        },
      });
      expect(
        (notices[0]!.payload as { capability: { inputs: Array<Record<string, unknown>> } })
          .capability.inputs[0],
      ).not.toHaveProperty("value");
      // An address the person names still posts its environment's own card.
      expect(notices[1]!.payload).toMatchObject({
        providerDomain: "contoso.crm4.dynamics.com",
        setupRequest: { endpointUrl: "https://contoso.crm4.dynamics.com/api/mcp" },
      });
      // An address that isn't a Dynamics environment posts nothing and says why.
      const refused = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Microsoft Dynamics",
          endpointUrl: "https://home.dynamics.com/",
          rationale: "Answer CRM questions.",
        },
      });
      expect(mcpJson(refused)).toMatchObject({ status: "unavailable" });
      // A Business Central address whose tenant can't be read is refused with
      // what to paste, under any name, and never posted as an ordinary server.
      for (const name of ["Microsoft Dynamics", "Business Central"]) {
        const ambiguous = mcpJson(
          await mcp.callTool({
            name: "custom_mcp_setup_request",
            arguments: {
              name,
              endpointUrl:
                "https://businesscentral.dynamics.com/opengenitest2026/Production?company=CRONUS",
              rationale: "Answer finance questions.",
            },
          }),
        ) as { status: string; message: string };
        expect(ambiguous.status).toBe("unavailable");
        expect(ambiguous.message).toContain('"opengenitest2026" isn\'t a tenant ID or domain');
        expect(ambiguous.message).toContain("<tenant>.onmicrosoft.com/<environment>");
      }
      expect(
        (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
          (event) => event.type === "tool.auth_needed",
        ),
      ).toHaveLength(2);
      // Finance and Operations posts its own card for its MCP endpoint.
      const finance = await mcp.callTool({
        name: "custom_mcp_setup_request",
        arguments: {
          name: "Microsoft Dynamics",
          endpointUrl: "https://contoso.operations.dynamics.com/?cmp=usmf",
          rationale: "Answer finance questions.",
        },
      });
      expect(mcpJson(finance)).toMatchObject({ status: "setup_requested" });
      const after = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(after).toHaveLength(3);
      expect(after[2]!.payload).toMatchObject({
        providerDomain: "contoso.operations.dynamics.com",
        setupRequest: { endpointUrl: "https://contoso.operations.dynamics.com/mcp" },
      });
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  });

  test("a card that asks for connect-time inputs takes the agent's values and is shown once from discovery", async () => {
    if (!shared) return;
    const settings = testSettings({
      microsoftDynamicsClientId: "dynamics-client",
      microsoftDynamicsClientSecret: "dynamics-secret",
    });
    const attempt = await seedAttempt(false);
    const server = buildOpenGeniMcpServer(
      { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          ...attempt,
          firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
        },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "connect-inputs", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    const cards = async () =>
      (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
        (event) => event.type === "tool.auth_needed",
      );
    const request = async (args: Record<string, unknown>, fromDiscovery = false) => {
      const result = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
          ...args,
        },
        ...(fromDiscovery ? { _meta: { [TOOL_DISCOVERY_CARD_META_KEY]: true } } : {}),
      });
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      return mcpJson(result) as Record<string, unknown>;
    };
    try {
      // Discovery shows the card once; a repeat names that card.
      const discovered = await request({}, true);
      expect(discovered).toMatchObject({ cardShown: true, status: "authorization_requested" });
      const repeated = await request({}, true);
      expect(repeated).toMatchObject({
        cardShown: true,
        alreadyShown: true,
        eventId: discovered.eventId,
      });
      expect(repeated.message).toContain("is already in this chat");
      expect(await cards()).toHaveLength(1);
      // A value the person gave is filled in, as typed.
      const filled = await request({
        inputs: { endpointUrl: "contoso.crm4.dynamics.com/main.aspx" },
      });
      expect(filled).toMatchObject({ cardShown: true });
      expect(filled.message).not.toContain("was not filled in");
      const [, withValue] = await cards();
      expect(withValue!.payload).toMatchObject({
        capability: {
          inputs: [{ id: "endpointUrl", value: "contoso.crm4.dynamics.com/main.aspx" }],
        },
      });
      // A value that fails the entry's rule is left out, and the agent is told why.
      const refused = await request({ inputs: { endpointUrl: "https://home.dynamics.com/" } });
      expect(refused).toMatchObject({ cardShown: true });
      expect(refused.message).toContain("What you passed was not filled in: That isn't a Dynamics");
      const [, , withoutValue] = await cards();
      expect(
        (withoutValue!.payload as { capability: { inputs: Array<Record<string, unknown>> } })
          .capability.inputs[0],
      ).not.toHaveProperty("value");
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  });

  test("a connection added from a card's inputs follows the entry's rule and is added once", async () => {
    if (!shared) return;
    const add = (endpointUrl: string) =>
      createCatalogItem({
        db: client.db,
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        payload: {
          kind: "mcp",
          source: "manual",
          name: "Microsoft Dynamics",
          category: "custom",
          tags: [],
          metadata: {},
          connectFor: "api:microsoft-dynamics",
          connectInputs: { endpointUrl },
        },
      });
    const created = await add("northwind.crm4.dynamics.com/main.aspx");
    try {
      expect(created.endpointUrl).toBe("https://northwind.crm4.dynamics.com/api/mcp");
      // Connect again (a retry, or another person): the same connection.
      expect((await add("https://northwind.crm4.dynamics.com/")).id).toBe(created.id);
      await expect(add("https://attacker.example/")).rejects.toMatchObject({ status: 422 });
    } finally {
      await shared.admin`DELETE FROM capability_catalog_items WHERE workspace_id=${workspace.workspaceId} AND id=${created.id}`;
    }
  });

  test("the generic Dynamics entry answers with an environment already in the workspace", async () => {
    if (!shared) return;
    const settings = testSettings({
      microsoftDynamicsClientId: "dynamics-client",
      microsoftDynamicsClientSecret: "dynamics-secret",
    });
    const serverId = `dynamics-${crypto.randomUUID()}`;
    const capabilityId = `mcp:${serverId}`;
    const endpointUrl = "https://fabrikam.crm4.dynamics.com/api/mcp";
    await upsertCapabilityCatalogItem(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: "Microsoft Dynamics",
      endpointUrl,
      authModel: "oauth2",
      metadata: { mcpServerId: serverId },
    });
    await enableCapabilityInstallation(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      capabilityId,
      kind: "mcp",
      metadata: { mcpConnectivity: { status: "ok" } },
      config: {
        connectionRef: {
          providerDomain: "fabrikam.crm4.dynamics.com",
          kind: "oauth2",
          subjectScope: "subject",
          accountSelection: "all_eligible",
          resource: endpointUrl,
        },
      },
    });
    // `bindingsKnown`: this turn's account selection is recorded (and has none for the environment).
    const open = async (available: boolean, bindingsKnown = !available) => {
      const attempt = await seedAttempt(bindingsKnown, undefined, undefined, {
        mode: "workspace_default",
        inheritedFromSessionId: null,
      });
      await persistAttemptToolCatalog(
        client.db,
        createAttemptToolEnvironment({
          scope: { ...attempt, accountId: workspace.accountId, workspaceId: workspace.workspaceId },
          generation: 1,
          definitions: available
            ? [
                {
                  identity: { serverId, toolName: "dataverse_query" },
                  modelName: `${serverId}__dataverse_query`,
                  description: "Query records",
                  inputSchema: { type: "object" },
                  source: "mcp",
                  approval: "none",
                  execute: async () => ({ content: [] }),
                },
              ]
            : [],
        }).catalog,
      );
      const server = buildOpenGeniMcpServer(
        { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "dynamics-environment", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      const call = async (name: string, args: Record<string, unknown>) => {
        const result = await mcp.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return mcpJson(result) as Record<string, unknown>;
      };
      return {
        attempt,
        call,
        close: async () => await Promise.all([mcp.close(), server.close()]),
      };
    };
    const generic = (body: Record<string, unknown>) =>
      (
        body.matches as Array<{ capabilityId: string; setup: { status: string; detail: string } }>
      ).find((match) => match.capabilityId === "api:microsoft-dynamics")!.setup;
    try {
      // Usable in this chat: ready, naming the environment, and no card or address question.
      const ready = await open(true);
      try {
        const setup = generic(
          await ready.call("capability_catalog_search", { query: "Microsoft Dynamics" }),
        );
        expect(setup.status).toBe("ready");
        expect(setup.detail).toContain(capabilityId);
        expect(setup.detail).toContain("fabrikam.crm4.dynamics.com");
        const requested = await ready.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
        });
        expect(requested).toMatchObject({
          capabilityId: "api:microsoft-dynamics",
          status: "ready",
          cardShown: false,
        });
        expect(requested.message).toContain(capabilityId);
        // Another environment named in inputs gets the card that asks for it,
        // filled in; the one here, named in inputs, is still just ready.
        const another = await ready.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
          inputs: { endpointUrl: "https://contoso.crm4.dynamics.com/main.aspx" },
        });
        expect(another).toMatchObject({
          capabilityId: "api:microsoft-dynamics",
          status: "authorization_requested",
          cardShown: true,
        });
        const asked = (
          await listSessionEvents(client.db, workspace.workspaceId, ready.attempt.sessionId)
        ).filter((event) => event.type === "tool.auth_needed");
        expect(asked.at(-1)!.payload).toMatchObject({
          capability: {
            id: "api:microsoft-dynamics",
            inputs: [{ id: "endpointUrl", value: "https://contoso.crm4.dynamics.com/main.aspx" }],
          },
        });
        const here = await ready.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
          inputs: { endpointUrl: "fabrikam.crm4.dynamics.com" },
        });
        expect(here).toMatchObject({ capabilityId, status: "ready", cardShown: false });
        // Inputs that chose that environment were used.
        expect(here.message).not.toContain("were not used");
      } finally {
        await ready.close();
      }
      // Not connected for this caller: the environment's own card, not the address question.
      const missing = await open(false);
      try {
        const setup = generic(
          await missing.call("capability_catalog_search", { query: "Microsoft Dynamics" }),
        );
        expect(setup.status).toBe("authorization_required");
        expect(setup.detail).toContain(capabilityId);
        const requested = await missing.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
        });
        expect(requested).toMatchObject({ capabilityId, cardShown: true });
        expect(requested.status).not.toBe("input_required");
        const cards = (
          await listSessionEvents(client.db, workspace.workspaceId, missing.attempt.sessionId)
        ).filter((event) => event.type === "tool.auth_needed");
        expect(cards).toHaveLength(1);
        expect(cards[0]!.payload).toMatchObject({ capability: { id: capabilityId } });
        // Naming this environment posts its own card; inputs it can't use are
        // reported, and the card that asks for an environment follows.
        const named = await missing.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
          inputs: { endpointUrl: "https://fabrikam.crm4.dynamics.com/main.aspx" },
        });
        expect(named).toMatchObject({ capabilityId, cardShown: true });
        expect(named.message).not.toContain("were not used");
        const refused = await missing.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
          inputs: { endpointUrl: "https://home.dynamics.com/" },
        });
        expect(refused).toMatchObject({ capabilityId: "api:microsoft-dynamics", cardShown: true });
        expect(refused.message).toContain("What you passed was not filled in");
        // The environment's own card asks for nothing: inputs to it are unused.
        const direct = await missing.call("capability_authorization_request", {
          capabilityId,
          rationale: "Answer CRM questions.",
          inputs: { endpointUrl: "https://fabrikam.crm4.dynamics.com" },
        });
        expect(direct.message).toContain(
          "The inputs you passed were not used: this card asks for none.",
        );
      } finally {
        await missing.close();
      }
      // Here but not usable in this execution: still named, never an address question alone.
      const unusable = await open(false, false);
      try {
        const setup = generic(
          await unusable.call("capability_catalog_search", { query: "Microsoft Dynamics" }),
        );
        expect(setup.detail).toContain(capabilityId);
        const requested = await unusable.call("capability_authorization_request", {
          capabilityId: "api:microsoft-dynamics",
          rationale: "Answer CRM questions.",
        });
        // The card asks for an environment, and the agent learns of this one.
        expect(requested).toMatchObject({
          capabilityId: "api:microsoft-dynamics",
          status: "authorization_requested",
          cardShown: true,
        });
        expect(requested.message).toContain(capabilityId);
      } finally {
        await unusable.close();
      }
    } finally {
      await shared.admin`DELETE FROM capability_installations WHERE workspace_id=${workspace.workspaceId} AND capability_id=${capabilityId}`;
      await shared.admin`DELETE FROM capability_catalog_items WHERE workspace_id=${workspace.workspaceId} AND id=${capabilityId}`;
    }
  }, 60_000);

  test("finds Outlook for a Hotmail request and posts its Connect card; respects availability gates", async () => {
    if (!shared) return;
    const microsoftSettings = (overrides: Parameters<typeof testSettings>[0] = {}) =>
      testSettings({
        environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
        integrationsEnabled: true,
        integrationsStateSecret: "capability-discovery-integrations-state-secret",
        integrationsOauthClientsJson: JSON.stringify({
          "https://login.microsoftonline.com/common/v2.0": {
            clientId: "microsoft-client",
            clientSecret: "microsoft-secret",
            tokenEndpointAuthMethod: "client_secret_post",
          },
        }),
        ...overrides,
      });
    const connect = async (settings: ReturnType<typeof testSettings>) => {
      const attempt = await seedAttempt();
      const bus = new MemoryEventBus();
      const server = buildOpenGeniMcpServer({ settings, db: client.db, bus } as ApiRouteDeps, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
        },
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "capability-discovery-test", version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      const search = async (query: string) => {
        const result = await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query },
        });
        expect(result.isError).not.toBe(true);
        return (
          mcpJson(result) as {
            matches: Array<{ capabilityId: string; setup: { status: string; detail: string } }>;
          }
        ).matches;
      };
      return {
        attempt,
        bus,
        mcp,
        search,
        close: async () => await Promise.all([mcp.close(), server.close()]),
      };
    };

    const configured = await connect(microsoftSettings());
    try {
      const matches = await configured.search("Microsoft Outlook Hotmail email");
      expect(matches[0]).toMatchObject({
        capabilityId: "api:integration:microsoft-outlook-mail",
        name: "Outlook Mail",
        providerDomain: "microsoft.com",
        authKind: "oauth2",
        setup: {
          status: "authorization_required",
          action: "connect",
          detail:
            "Not connected. The person signs in with their own Microsoft account from the Connect card; if their organization requires admin approval, the card gives them an approval link for their admin.",
          nextAction: {
            toolName: "capability_authorization_request",
            capabilityId: "api:integration:microsoft-outlook-mail",
          },
        },
      });
      expect((await configured.search("OneDrive"))[0]?.capabilityId).toBe(
        "api:integration:microsoft-onedrive",
      );
      // The Teams rollout gate is off in these settings.
      expect(
        (await configured.search("Microsoft Teams")).map((match) => match.capabilityId),
      ).not.toContain("api:integration:microsoft-teams");

      const request = await configured.mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:integration:microsoft-outlook-mail",
          rationale: "Reading the newest emails needs access to the person's Hotmail inbox.",
        },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toEqual({
        capabilityId: "api:integration:microsoft-outlook-mail",
        status: "authorization_requested",
        action: "connect",
        eventId: expect.any(String),
        cardShown: true,
        message:
          "The Outlook Mail Connect card was posted. It handles the Microsoft sign-in and any admin approval link, so do not repeat its steps; nothing is connected yet. When the person finishes connecting, you get an update and its tools are available then.",
      });
      const events = await listSessionEvents(
        client.db,
        workspace.workspaceId,
        configured.attempt.sessionId,
      );
      expect(events.find((event) => event.type === "tool.auth_needed")).toMatchObject({
        turnId: configured.attempt.turnId,
        payload: {
          serverId: "opengeni",
          toolName: "capability_authorization_request",
          providerDomain: "microsoft.com",
          reason: "missing_connection",
          capability: {
            id: "api:integration:microsoft-outlook-mail",
            name: "Outlook Mail",
            kind: "api",
            source: "built_in",
            action: "connect",
          },
        },
      });
      const [installationCount] = await shared.admin<{ count: number }[]>`
        SELECT count(*)::int AS count
        FROM capability_plugin_installations
        WHERE workspace_id = ${workspace.workspaceId}`;
      expect(installationCount?.count).toBe(0);
    } finally {
      await configured.close();
    }

    const teams = await connect(microsoftSettings({ microsoftTeamsToolsEnabled: true }));
    try {
      expect((await teams.search("Microsoft Teams"))[0]?.capabilityId).toBe(
        "api:integration:microsoft-teams",
      );
    } finally {
      await teams.close();
    }

    // Without the deployment's Microsoft OAuth client nobody could finish
    // the card, so the entries are not offered at all.
    const unconfigured = await connect(testSettings());
    try {
      expect(
        (await unconfigured.search("Hotmail")).map((match) => match.capabilityId),
      ).not.toContain("api:integration:microsoft-outlook-mail");
      const request = await unconfigured.mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:integration:microsoft-outlook-mail",
          rationale: "Read the person's mail.",
        },
      });
      expect(request.isError).toBe(true);
    } finally {
      await unconfigured.close();
    }
  }, 60_000);
  test("tells the agent when the person can't connect from the card, matching what the card shows", async () => {
    if (!shared) return;
    const settings = testSettings({
      environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      integrationsEnabled: true,
      integrationsStateSecret: "capability-discovery-integrations-state-secret",
      integrationsOauthClientsJson: JSON.stringify({
        "https://login.microsoftonline.com/common/v2.0": {
          clientId: "microsoft-client",
          clientSecret: "microsoft-secret",
          tokenEndpointAuthMethod: "client_secret_post",
        },
      }),
    });
    const conversation = ["workspace:read", "sessions:create", "sessions:read", "sessions:control"];
    const request = async (
      permissions: string[] | null,
      // What the person's sign-in could do when they sent this turn's message,
      // frozen with the turn (an embed's token narrows it).
      sent?: string[],
      // Sent with an earlier message in this chat: this turn is one the
      // platform started for them (a wake-up, a child's result, a goal
      // continuation), which records no grant of its own.
      sentEarlier = false,
      capabilityId = "api:integration:microsoft-outlook-mail",
      // Asked by tool discovery rather than the model.
      fromDiscovery = false,
    ) => {
      // The human this agent acts for: a member with exactly these
      // permissions, or (null) someone in their own workspace with no
      // membership row.
      const person = `user:${crypto.randomUUID()}`;
      if (permissions) {
        await shared!.admin`
          INSERT INTO workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
          VALUES (${workspace.accountId}, ${workspace.workspaceId}, ${person}, 'member',
            ${shared!.admin.json(permissions)}::jsonb)`;
      }
      const attempt = await seedAttempt(false, undefined, person);
      if (sent) {
        if (sentEarlier) {
          const [earlier] = await shared!.admin<{ id: string }[]>`
            INSERT INTO session_turns (
              account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
              status, position, prompt, model, reasoning_effort, sandbox_backend,
              execution_generation, initiator_kind, initiator_subject_id, initiator_context
            ) VALUES (
              ${workspace.accountId}, ${workspace.workspaceId}, ${attempt.sessionId}, gen_random_uuid(),
              ${`capability-wf-${crypto.randomUUID()}`}, 'completed', 1, 'Check my email',
              'gpt-5.6-sol', 'medium', 'none', 1, 'subject', ${person}, '{"accepted":true}'::jsonb
            ) RETURNING id`;
          await shared!.admin`
            INSERT INTO session_turn_app_action_grants
              (turn_id, account_id, workspace_id, subject_id, changes, permissions)
            VALUES (${earlier!.id}, ${workspace.accountId}, ${workspace.workspaceId}, ${person},
              'none', ${sent}::text[])`;
          // Someone else's later message in the same chat never stands in for them.
          const [other] = await shared!.admin<{ id: string }[]>`
            INSERT INTO session_turns (
              account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
              status, position, prompt, model, reasoning_effort, sandbox_backend,
              execution_generation, initiator_kind, initiator_subject_id, initiator_context
            ) VALUES (
              ${workspace.accountId}, ${workspace.workspaceId}, ${attempt.sessionId}, gen_random_uuid(),
              ${`capability-wf-${crypto.randomUUID()}`}, 'completed', 2, 'Hello',
              'gpt-5.6-sol', 'medium', 'none', 1, 'subject', 'user:someone-else',
              '{"accepted":true}'::jsonb
            ) RETURNING id`;
          await shared!.admin`
            INSERT INTO session_turn_app_action_grants
              (turn_id, account_id, workspace_id, subject_id, changes, permissions)
            VALUES (${other!.id}, ${workspace.accountId}, ${workspace.workspaceId},
              'user:someone-else', 'none',
              ${[...conversation, "connections:personal"]}::text[])`;
        } else {
          await shared!.admin`
            INSERT INTO session_turn_app_action_grants
              (turn_id, account_id, workspace_id, subject_id, changes, permissions)
            VALUES (${attempt.turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${person},
              'none', ${sent}::text[])`;
        }
      }
      const server = buildOpenGeniMcpServer(
        { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            sessionId: attempt.sessionId,
            turnId: attempt.turnId,
            attemptId: attempt.attemptId,
            executionGeneration: attempt.executionGeneration,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "capability-discovery-test", version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      try {
        const result = await mcp.callTool({
          name: "capability_authorization_request",
          arguments: {
            capabilityId,
            rationale: "Reading the newest emails needs access to the person's inbox.",
          },
          ...(fromDiscovery ? { _meta: { [TOOL_DISCOVERY_CARD_META_KEY]: true } } : {}),
        });
        expect(result.isError).not.toBe(true);
        const events = await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId);
        expect(events.some((event) => event.type === "tool.auth_needed")).toBe(true);
        return mcpJson(result);
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    };

    // Without personal setup the card says Outlook can't be connected here,
    // so the agent is told not to send the person to it.
    expect(await request(conversation)).toEqual({
      capabilityId: "api:integration:microsoft-outlook-mail",
      status: "authorization_requested",
      action: "connect",
      eventId: expect.any(String),
      cardShown: true,
      message:
        "The card was posted, but this person can't connect Outlook Mail from here: their access doesn't allow it, and the card tells them so. Don't ask them to use the card or sign in. Tell them that whoever manages this app has to allow it first. Nothing is connected.",
    });
    // A card tool discovery shows has the same semantics: the same card and
    // the same guidance for a person who can't connect from here.
    expect(await request(conversation, undefined, false, undefined, true)).toMatchObject({
      status: "authorization_requested",
      cardShown: true,
      message:
        "The card was posted, but this person can't connect Outlook Mail from here: their access doesn't allow it, and the card tells them so. Don't ask them to use the card or sign in. Tell them that whoever manages this app has to allow it first. Nothing is connected.",
    });
    // With it, the existing Connect card message is unchanged.
    const connectCard =
      "The Outlook Mail Connect card was posted. It handles the Microsoft sign-in and any admin approval link, so do not repeat its steps; nothing is connected yet. When the person finishes connecting, you get an update and its tools are available then.";
    const cannotConnect =
      "The card was posted, but this person can't connect Outlook Mail from here: their access doesn't allow it, and the card tells them so. Don't ask them to use the card or sign in. Tell them that whoever manages this app has to allow it first. Nothing is connected.";
    expect(await request([...conversation, "connections:personal"])).toMatchObject({
      status: "authorization_requested",
      message: connectCard,
    });
    // The person's chat decides from what their sign-in could do when they
    // sent the message, as the card does: an embed's token that leaves out
    // personal setup narrows a membership that has it.
    expect(await request([...conversation, "connections:personal"], conversation)).toMatchObject({
      status: "authorization_requested",
      message: cannotConnect,
    });
    // Someone in their own workspace has no membership row; their sign-in's
    // access still decides, either way.
    expect(await request(null, conversation)).toMatchObject({ message: cannotConnect });
    expect(await request(null, [...conversation, "connections:personal"])).toMatchObject({
      message: connectCard,
    });
    // A turn the platform started for them decides from their latest message
    // in this chat, the same way.
    expect(
      await request([...conversation, "connections:personal"], conversation, true),
    ).toMatchObject({ message: cannotConnect });
    expect(await request(null, conversation, true)).toMatchObject({ message: cannotConnect });
    expect(await request(null, [...conversation, "connections:personal"], true)).toMatchObject({
      message: connectCard,
    });
    // A plugin is installed for the workspace, so the agent is told who can.
    const sentry = "plugin:marketplace/anthropic/sentry";
    expect(await request(conversation, undefined, false, sentry)).toMatchObject({
      message:
        "The card was posted, but this person can't install the sentry plugin: installing plugins needs permission to manage this workspace's plugins, and the card tells them so. Don't ask them to use the card. Tell them a workspace admin has to install it. Nothing is installed.",
    });
    expect(
      await request([...conversation, "capabilities:manage"], undefined, false, sentry),
    ).toMatchObject({ message: expect.stringContaining("The sentry plugin card was posted.") });
  }, 60_000);
  test("posts the Connected Machine card without a token, and keeps it useful once machines exist", async () => {
    if (!shared) return;
    const attempt = await seedAttempt(false, [
      "capability_catalog_search",
      "capability_authorization_request",
      "sandbox_provision",
    ]);
    const bus = new MemoryEventBus();
    const agentGrant: AccessGrant = {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: ["workspace:read", "sessions:control"],
      principalKind: "agent_attempt",
      metadata: {
        sessionId: attempt.sessionId,
        turnId: attempt.turnId,
        attemptId: attempt.attemptId,
        executionGeneration: attempt.executionGeneration,
        firstPartyMcpTools: [
          "capability_catalog_search",
          "capability_authorization_request",
          "sandbox_provision",
        ],
      },
    };
    const connect = async (sandboxSelfhostedEnabled: boolean) => {
      const server = buildOpenGeniMcpServer(
        {
          settings: testSettings({ sandboxSelfhostedEnabled }),
          db: client.db,
          bus,
        } as ApiRouteDeps,
        agentGrant,
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "connected-machine-card-test", version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      return { mcp, close: () => Promise.all([mcp.close(), server.close()]) };
    };

    const disabled = await connect(false);
    try {
      const search = await disabled.mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query: "connect my mac" },
      });
      const body = mcpJson(search) as { matches: Array<{ capabilityId: string }> };
      expect(body.matches.map((match) => match.capabilityId)).not.toContain(
        "api:connected-machine",
      );
    } finally {
      await disabled.close();
    }

    const enabled = await connect(true);
    try {
      const search = await enabled.mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query: "connect my mac" },
      });
      expect(search.isError).not.toBe(true);
      const body = mcpJson(search) as {
        matches: Array<{ capabilityId: string; setup: Record<string, unknown> }>;
      };
      expect(
        body.matches.find((match) => match.capabilityId === "api:connected-machine"),
      ).toMatchObject({
        setup: {
          status: "authorization_required",
          action: "connect",
          nextAction: {
            toolName: "capability_authorization_request",
            capabilityId: "api:connected-machine",
          },
        },
      });

      const request = await enabled.mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId: "api:connected-machine",
          rationale: "Run the build on your Mac.",
        },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toMatchObject({
        capabilityId: "api:connected-machine",
        status: "authorization_requested",
      });

      const provision = await enabled.mcp.callTool({
        name: "sandbox_provision",
        arguments: { kind: "selfhosted" },
      });
      expect(provision.isError).not.toBe(true);
      expect(mcpJson(provision)).toMatchObject({ kind: "selfhosted", status: "card_posted" });

      // An enrolled machine makes the capability ready, but the card is still
      // posted so the person can pick it with "Use in this chat".
      await finalizeEnrollmentByToken(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        pubkey: `ed25519:${crypto.randomUUID()}`,
        hasDisplay: true,
        allowScreenControl: false,
        os: "macos",
        arch: "arm64",
        sandboxName: "Studio Mac",
      });
      const ready = await enabled.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: "api:connected-machine", rationale: "Use your Mac." },
      });
      expect(ready.isError).not.toBe(true);
      expect(mcpJson(ready)).toMatchObject({
        capabilityId: "api:connected-machine",
        status: "ready",
      });
      expect((mcpJson(ready) as { eventId: string | null }).eventId).toEqual(expect.any(String));
      // It names the computers the person can use, and claims nothing about
      // how this app connects another one.
      const readyMessage = (mcpJson(ready) as { message: string }).message;
      expect(readyMessage).toContain("Studio Mac (");
      expect(readyMessage).toContain(
        "If they mean that one and it isn't listed, it isn't connected",
      );
      expect(readyMessage).not.toContain("connect another");

      const provisionReady = await enabled.mcp.callTool({
        name: "sandbox_provision",
        arguments: { kind: "selfhosted" },
      });
      const provisionMessage = (mcpJson(provisionReady) as { message: string }).message;
      expect(provisionMessage).toContain("Studio Mac (");
      expect(provisionMessage).not.toContain("connect another");

      const events = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(events).toHaveLength(4);
      expect(events.map((event) => (event.payload as { toolName: string }).toolName)).toEqual([
        "capability_authorization_request",
        "sandbox_provision",
        "capability_authorization_request",
        "sandbox_provision",
      ]);
      for (const event of events) {
        expect(event.payload).toMatchObject({
          capability: { id: "api:connected-machine", kind: "api", action: "connect" },
        });
        // The card carries no enrollment secret; the browser mints it on demand.
        expect(JSON.stringify(event.payload)).not.toContain("oget_");
      }
    } finally {
      await enabled.close();
    }
  }, 60_000);

  test("an agent with the card tool but no catalog search connects the person's computer by its fixed ID", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    // Workspace connectors without workspace administration: the card tool
    // without capability_catalog_search or the fleet tools.
    const attempt = await seedAttempt(false, ["capability_authorization_request"]);
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings({ sandboxSelfhostedEnabled: true }),
        db: client.db,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: { ...attempt, firstPartyMcpTools: ["capability_authorization_request"] },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "card-without-catalog-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      const { tools } = await mcp.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["capability_authorization_request"]);
      const description = tools[0]!.description!;
      // Its description names no tool the agent lacks.
      expect(description).not.toContain("capability_catalog_search");
      expect(description).toStartWith(
        "Show a Connect card in this chat for something the person must connect for the task, by the capability ID a tool result or notice names, or one named below. ",
      );
      expect(description).toContain("api:connected-machine");

      const request = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: "api:connected-machine", rationale: "Read files on your Mac." },
      });
      expect(request.isError).not.toBe(true);
      // Another test in this workspace may have enrolled a machine already.
      expect(["authorization_requested", "ready"]).toContain(
        (mcpJson(request) as { status: string }).status,
      );

      await finalizeEnrollmentByToken(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        pubkey: `ed25519:${crypto.randomUUID()}`,
        hasDisplay: true,
        allowScreenControl: false,
        os: "macos",
        arch: "arm64",
        sandboxName: "Desk Mac",
      });
      const ready = await mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: "api:connected-machine", rationale: "Use your Mac." },
      });
      expect(ready.isError).not.toBe(true);
      expect(mcpJson(ready)).toMatchObject({ status: "ready" });
      // The ready result names sandboxes_list only for an agent that has it.
      expect(JSON.stringify(mcpJson(ready))).not.toContain("sandboxes_list");
      const events = (
        await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
      ).filter((event) => event.type === "tool.auth_needed");
      expect(events).toHaveLength(2);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("a source a turn names as having no signed-in account gets its sign-in card by that same id, with or without catalog search", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const settings = testSettings({
      environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      integrationsEnabled: true,
      integrationsStateSecret: "capability-discovery-integrations-state-secret",
      integrationsOauthClientsJson: JSON.stringify({
        "https://login.microsoftonline.com/common/v2.0": {
          clientId: "microsoft-client",
          clientSecret: "microsoft-secret",
          tokenEndpointAuthMethod: "client_secret_post",
        },
      }),
    });
    const suffix = crypto.randomUUID();
    const own = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "capability-discovery-test",
        accountExternalId: `source-account-${suffix}`,
        accountName: "Source id test",
        workspaceExternalSource: "capability-discovery-test",
        workspaceExternalId: `source-workspace-${suffix}`,
        workspaceName: "Source id test",
        subjectId: `subject-source-${suffix}`,
      })
    ).workspaceGrants[0]!;
    try {
      // The person's Outlook Mail, set up for an account they later
      // disconnected: it stays theirs and needs them to sign in again.
      const connection = await createConnection(client.db, {
        accountId: own.accountId,
        workspaceId: own.workspaceId,
        subjectId: own.subjectId,
        providerDomain: "graph.microsoft.com",
        kind: "oauth2",
        credentialEncrypted: "unused-test-credential",
        metadata: {},
        createdBySubjectId: own.subjectId,
      });
      const outlookInstall = {
        accountId: own.accountId,
        workspaceId: own.workspaceId,
        subjectId: own.subjectId,
        capabilityId: "api:openapi:microsoft-outlook-mail-test",
        pluginKey: "integration/microsoft-outlook-mail",
        serverId: "api_openapi_microsoft_outlook_mail_test",
        name: "Outlook Mail",
        description: "Read mail.",
        category: "integrations",
        tags: ["openapi", "microsoft"],
        definitionId: "microsoft-outlook-mail",
        definitionProvenance: "curated",
        providerDomain: "graph.microsoft.com",
        protocol: "openapi",
        baseUrl: "https://graph.microsoft.com/v1.0/",
        sourceUrl: null,
        authScheme: { kind: "oauth2" },
        connectionId: connection.id,
        requiredScopes: [],
        ownership: "subject",
        revision: {
          id: "openapi:333333333333333333333333",
          protocol: "openapi",
          definitionId: "microsoft-outlook-mail",
          contentSha256: "3".repeat(64),
          source: { url: "https://graph.microsoft.com/v1.0/" },
          title: "Outlook Mail",
          tools: [
            {
              id: "list_messages",
              operationKey: "listMessages",
              name: "List messages",
              description: "List messages.",
              inputSchema: { type: "object", properties: {} },
              safety: "read",
              approvalMode: "never",
              deprecated: false,
            },
          ],
          bindings: {
            list_messages: {
              method: "get",
              pathTemplate: "/me/messages",
              serverUrl: "https://graph.microsoft.com/v1.0/",
              parameters: [],
            },
          },
        },
      };
      await installApiIntegration(
        client.db,
        outlookInstall as Parameters<typeof installApiIntegration>[1],
      );
      await shared.admin`UPDATE connections SET status = 'revoked' WHERE id = ${connection.id}`;
      const [instance] = await listInstalledApiIntegrations(
        client.db,
        own.workspaceId,
        own.subjectId,
      );
      // Another account of theirs still has Outlook Mail connected: the
      // disconnected one's source still gets its own sign-in card.
      const other = await createConnection(client.db, {
        accountId: own.accountId,
        workspaceId: own.workspaceId,
        subjectId: own.subjectId,
        providerDomain: "graph.microsoft.com",
        kind: "oauth2",
        credentialEncrypted: "unused-test-credential",
        metadata: {},
        createdBySubjectId: own.subjectId,
      });
      await installApiIntegration(client.db, {
        ...outlookInstall,
        connectionId: other.id,
        instanceKey: "account-other",
      } as Parameters<typeof installApiIntegration>[1]);
      expect(
        (await listInstalledApiIntegrations(client.db, own.workspaceId, own.subjectId)).map(
          (entry) => entry.connectionStatus,
        ),
      ).toEqual(expect.arrayContaining(["revoked", "active"]));
      // The id the turn names: its tools are selected, and the turn accepted
      // no account for it.
      const routes = expandMcpAccountRoutes({
        settings: await settingsWithEnabledCapabilityMcpServers(
          client.db,
          own.workspaceId,
          settings,
          {
            subjectId: own.subjectId,
          },
        ),
        tools: [{ kind: "mcp", id: instance!.serverId, optional: true }],
        bindings: [],
      });
      expect(routes.unavailable).toEqual([
        { id: instance!.serverId, name: "Outlook Mail — connected account", reason: "no_account" },
      ]);
      const namedSourceId = routes.unavailable[0]!.id;

      for (const firstPartyMcpTools of [
        ["capability_authorization_request"],
        ["capability_catalog_search", "capability_authorization_request"],
      ] satisfies FirstPartyMcpToolName[][]) {
        const attempt = await seedAttempt(false, firstPartyMcpTools, own.subjectId, undefined, own);
        const server = buildOpenGeniMcpServer(
          { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
          {
            accountId: own.accountId,
            workspaceId: own.workspaceId,
            subjectId: "worker:first-party-mcp",
            permissions: ["workspace:read"],
            principalKind: "agent_attempt",
            metadata: { ...attempt, firstPartyMcpTools },
          },
        );
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
        const mcp = new Client({ name: "card-by-source-id-test", version: "1" });
        await server.connect(serverTransport);
        await mcp.connect(clientTransport);
        try {
          const request = await mcp.callTool({
            name: "capability_authorization_request",
            arguments: {
              capabilityId: namedSourceId,
              rationale: "Reading the newest emails needs the person's mailbox.",
            },
          });
          expect(request.isError).not.toBe(true);
          expect(mcpJson(request)).toEqual({
            capabilityId: "api:integration:microsoft-outlook-mail",
            status: "authorization_requested",
            action: "connect",
            eventId: expect.any(String),
            cardShown: true,
            message:
              "The Outlook Mail Connect card was posted. It handles the Microsoft sign-in and any admin approval link, so do not repeat its steps; nothing is connected yet. When the person finishes connecting, you get an update and its tools are available then.",
          });
          const events = await listSessionEvents(client.db, own.workspaceId, attempt.sessionId);
          expect(events.find((event) => event.type === "tool.auth_needed")).toMatchObject({
            payload: {
              capability: { id: "api:integration:microsoft-outlook-mail", action: "connect" },
            },
          });
          // An id that names nothing here is still refused.
          const unknown = await mcp.callTool({
            name: "capability_authorization_request",
            arguments: {
              capabilityId: `${namedSourceId}_elsewhere`,
              rationale: "Read the person's mail.",
            },
          });
          expect(unknown.isError).toBe(true);
        } finally {
          await Promise.all([mcp.close(), server.close()]);
        }
      }
    } finally {
      await deleteWorkspace(client.db, own.workspaceId);
    }
  }, 60_000);

  test("a registry entry for a built-in integration gives way to it; a built-in the organization turned off gets no card", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const gmailUrl = "https://gmailmcp.googleapis.com/mcp/v1";
    const registryId = `mcp:integrations-sh:gmailmcp-googleapis-com-${crypto.randomUUID().slice(0, 8)}`;
    // Registry rows are global, as the integrations.sh importer stores them.
    const batch = await createImportBatch(client.db, {
      source: "integrations.sh",
      snapshotDate: new Date("2026-11-16T00:00:00.000Z"),
      attributionNote: "test fixture",
    });
    await upsertRegistryCapabilityCatalogItem(client.db, {
      id: registryId,
      providerDomain: "gmailmcp.googleapis.com",
      name: "Gmail",
      description: "Search and read Gmail through Google's hosted MCP server.",
      mcpUrl: gmailUrl,
      transport: "streamable-http",
      authKind: "oauth2",
      credentialFacts: [],
      tier: "verified",
      provenance: "official",
      importBatchId: batch.id,
      metadata: { mcpProbe: { status: "real" } },
    });
    const builtInGmail = {
      id: "gmail",
      name: "Gmail",
      url: gmailUrl,
      connectionRef: {
        providerDomain: "gmailmcp.googleapis.com",
        subjectScope: "subject" as const,
        kind: "oauth2" as const,
      },
    };
    const open = async (settings: ReturnType<typeof testSettings>) => {
      const attempt = await seedAttempt();
      const server = buildOpenGeniMcpServer(
        { settings, db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "capability-discovery-test", version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      const search = async (query: string) =>
        (
          mcpJson(
            await mcp.callTool({ name: "capability_catalog_search", arguments: { query } }),
          ) as {
            matches: Array<{ capabilityId: string; setup: { status: string; detail: string } }>;
          }
        ).matches;
      const request = async (capabilityId: string) =>
        mcpJson(
          await mcp.callTool({
            name: "capability_authorization_request",
            arguments: { capabilityId, rationale: "Read the person's mail." },
          }),
        ) as { capabilityId: string; status: string; cardShown: boolean; message: string };
      return {
        search,
        request,
        close: async () => await Promise.all([mcp.close(), server.close()]),
      };
    };
    try {
      // The deployment serves Gmail itself: the registry's Gmail row is not
      // offered beside it, and a request for that row gets the built-in.
      const withBuiltIn = await open(
        testSettings({ googleConnectorSetupEnabled: true, mcpServers: [builtInGmail] }),
      );
      try {
        const ids = (await withBuiltIn.search("Gmail")).map((match) => match.capabilityId);
        expect(ids).toContain("mcp:gmail");
        expect(ids).not.toContain(registryId);
        expect((await withBuiltIn.request(registryId)).capabilityId).toBe("mcp:gmail");
      } finally {
        await withBuiltIn.close();
      }

      // The organization turned Gmail off: neither entry gets a card, and the
      // agent is told why.
      await shared.admin`insert into organization_integration_policies (account_id, mode, allowed_integration_keys, revision)
        values (${workspace.accountId}, 'restricted', '["custom:mcp"]'::jsonb, 1)`;
      for (const settings of [
        testSettings({ googleConnectorSetupEnabled: true, mcpServers: [builtInGmail] }),
        testSettings({ googleConnectorSetupEnabled: true }),
      ]) {
        const turnedOff = await open(settings);
        try {
          const gmail = (await turnedOff.search("Gmail")).filter((match) =>
            ["mcp:gmail", registryId].includes(match.capabilityId),
          );
          expect(gmail).toHaveLength(1);
          expect(gmail[0]!.setup).toMatchObject({ status: "unavailable" });
          expect(gmail[0]!.setup.detail).toContain("Gmail is turned off for this organization");
          const requested = await turnedOff.request(registryId);
          expect(requested).toMatchObject({ status: "unavailable", cardShown: false });
          expect(requested.message).toContain("turned off for this organization");
          // The Gmail plugin is only Gmail's reviewed endpoint: no install card either.
          const plugin = (await turnedOff.search("Gmail")).find(
            (match) => match.capabilityId === "plugin:marketplace/openai/gmail",
          );
          expect(plugin?.setup).toMatchObject({ status: "unavailable" });
          expect(plugin?.setup.detail).toContain("is turned off for this organization");
          expect(await turnedOff.request("plugin:marketplace/openai/gmail")).toMatchObject({
            status: "unavailable",
            cardShown: false,
          });
        } finally {
          await turnedOff.close();
        }
      }
    } finally {
      await shared.admin`delete from organization_integration_policies where account_id = ${workspace.accountId}`;
      await shared.admin`delete from capability_catalog_items where id = ${registryId} and source = 'registry'`;
      await shared.admin`delete from import_batches where id = ${batch.id}`;
    }
  }, 60_000);

  test("finds a near-spelled custom MCP and suggests closest names on a miss", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const capabilityId = `mcp:whisprflow-${crypto.randomUUID()}`;
    await upsertCapabilityCatalogItem(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: "Whisprflow",
      endpointUrl: "https://api.wisprflow.ai/connect/mcp",
      metadata: { mcpServerId: `whisprflow-${crypto.randomUUID()}` },
    });
    const attempt = await seedAttempt();
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          ...attempt,
          firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "capability-near-spelling-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    type SearchBody = {
      matches: Array<{ capabilityId: string; approximate: boolean }>;
      suggestions: Array<{ capabilityId: string; name: string; similarity: number }>;
      note?: string;
    };
    const search = async (query: string) => {
      const result = await mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query },
      });
      expect(result.isError).not.toBe(true);
      return mcpJson(result) as SearchBody;
    };
    try {
      for (const query of ["Wispr", "Wisprflow", "Wispr Flow"]) {
        const body = await search(query);
        expect(body.matches[0]?.capabilityId).toBe(capabilityId);
        expect(body.suggestions).toEqual([]);
        expect(body.note).toBeUndefined();
      }
      const miss = await search("Wspr Flw");
      expect(miss.matches).toEqual([]);
      expect(miss.suggestions[0]).toMatchObject({ capabilityId, name: "Whisprflow" });
      expect(miss.note).toContain("not matches");
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);
  for (const scenario of [
    {
      name: "Arbitrary metrics service",
      authModel: "api_key",
      endpoint: true,
      action: "add_credentials",
    },
    { name: "Arbitrary public search", authModel: null, endpoint: true, action: "enable" },
    { name: "Arbitrary offline service", authModel: null, endpoint: false, action: null },
  ] as const)
    test(`generic setup handoff: ${scenario.name}`, async () => {
      if (!shared) throw new Error("Real PostgreSQL fixture required");
      const capabilityId = `mcp:fixture-${crypto.randomUUID()}`;
      const serverId = `fixture-${crypto.randomUUID()}`;
      await upsertCapabilityCatalogItem(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        id: capabilityId,
        kind: "mcp",
        source: "manual",
        name: scenario.name,
        endpointUrl: scenario.endpoint ? "https://arbitrary.example.test/mcp" : null,
        authModel: scenario.authModel,
        metadata: { mcpServerId: serverId },
      });
      const attempt = await seedAttempt();
      const server = buildOpenGeniMcpServer(
        {
          settings: testSettings(),
          db: client.db,
          bus: new MemoryEventBus(),
        } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "generic-connect-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      try {
        const search = await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query: scenario.name },
        });
        expect(search.isError).not.toBe(true);
        const body = mcpJson(search) as {
          matches: Array<{
            capabilityId: string;
            setup: { nextAction: { toolName: string; capabilityId: string } | null };
          }>;
        };
        const match = body.matches.find((item) => item.capabilityId === capabilityId)!;
        expect(match).toBeDefined();
        expect(match.setup).toMatchObject({
          status: scenario.action ? "authorization_required" : "unavailable",
          action: scenario.action,
          nextAction: scenario.action
            ? { toolName: "capability_authorization_request", capabilityId }
            : null,
        });
        expect(
          (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
            (event) => event.type === "tool.auth_needed",
          ),
        ).toHaveLength(0);
        const request = await mcp.callTool({
          name: match.setup.nextAction?.toolName ?? "capability_authorization_request",
          arguments: {
            capabilityId: match.setup.nextAction?.capabilityId ?? capabilityId,
            rationale: "Access the data requested by the user.",
          },
        });
        expect(request.isError).not.toBe(true);
        expect(mcpJson(request)).toMatchObject({
          status: scenario.action ? "authorization_requested" : "unavailable",
        });
        const events = (
          await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)
        ).filter((event) => event.type === "tool.auth_needed");
        expect(events).toHaveLength(scenario.action ? 1 : 0);
        if (scenario.action)
          expect(events[0]).toMatchObject({
            turnId: attempt.turnId,
            turnAttemptId: attempt.attemptId,
            payload: {
              serverId,
              toolName: "capability_authorization_request",
              providerDomain: "arbitrary.example.test",
              capability: {
                id: capabilityId,
                name: scenario.name,
                kind: "mcp",
                source: "manual",
                action: scenario.action,
              },
            },
          });
        const [installed] = await shared.admin<
          { count: number }[]
        >`select count(*)::int as count from capability_installations where workspace_id=${workspace.workspaceId} and capability_id=${capabilityId}`;
        expect(installed?.count).toBe(0);
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    });
  test("discovery distinguishes missing accounts from connectors left out of this chat", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const capabilityId = "mcp:gmail-consent-test";
    const serverId = "gmail-consent-test";
    await upsertCapabilityCatalogItem(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: "Gmail consent test",
      endpointUrl: "https://gmailmcp.googleapis.com/mcp/v1",
      authModel: "credential_ref",
      metadata: { mcpServerId: serverId },
    });
    await enableCapabilityInstallation(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      capabilityId,
      kind: "mcp",
      metadata: { mcpConnectivity: { status: "ok" } },
      config: {
        connectionRef: {
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2",
          subjectScope: "subject",
        },
      },
    });
    for (const exposed of [
      "none",
      "other-server",
      serverId,
      "no-accepted-account",
      "fixed-list",
      "excluded",
    ]) {
      const leftOut = exposed === "fixed-list" || exposed === "excluded";
      const needsAccount = exposed === "no-accepted-account";
      const knownEmpty = needsAccount || leftOut;
      const attempt = await seedAttempt(knownEmpty, undefined, undefined, {
        mode: exposed === "fixed-list" ? "explicit" : "workspace_default",
        inheritedFromSessionId: null,
        ...(exposed === "excluded" ? { excludedMcpServerIds: [serverId] } : {}),
      });
      const ready = exposed === serverId;
      if (exposed !== "none") {
        await persistAttemptToolCatalog(
          client.db,
          createAttemptToolEnvironment({
            scope: {
              ...attempt,
              accountId: workspace.accountId,
              workspaceId: workspace.workspaceId,
            },
            generation: 1,
            definitions: [
              {
                identity: { serverId: exposed, toolName: "list_labels" },
                modelName: `${exposed}__list_labels`,
                description: "List labels",
                inputSchema: { type: "object" },
                source: "mcp",
                approval: "none",
                execute: async () => ({ content: [] }),
              },
            ],
          }).catalog,
        );
      }
      const bus = new MemoryEventBus();
      const agentGrant: AccessGrant = {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          ...attempt,
          firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
        },
      };
      const server = buildOpenGeniMcpServer(
        { settings: testSettings(), db: client.db, bus } as ApiRouteDeps,
        agentGrant,
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "gmail-consent-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      try {
        const search = await mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query: "Gmail consent test" },
        });
        expect(search.isError).not.toBe(true);
        const body = mcpJson(search) as {
          matches: Array<{
            capabilityId: string;
            setup: { status: string; action: string | null };
          }>;
        };
        expect(
          body.matches.find((entry) => entry.capabilityId === capabilityId)?.setup,
        ).toMatchObject({
          status: ready ? "ready" : needsAccount ? "authorization_required" : "unavailable",
          action: needsAccount ? "connect" : null,
          nextAction: needsAccount
            ? { toolName: "capability_authorization_request", capabilityId }
            : null,
        });
        if (leftOut) {
          expect(JSON.stringify(body)).toContain("this chat's tool selection leaves it out");
          expect(JSON.stringify(body)).not.toContain("no account was selected");
        }
        const request = await mcp.callTool({
          name: "capability_authorization_request",
          arguments: { capabilityId, rationale: "Read the requested Gmail labels." },
        });
        expect(request.isError).not.toBe(true);
        expect(mcpJson(request)).toMatchObject({
          status: ready ? "ready" : needsAccount ? "authorization_requested" : "unavailable",
        });
        const events = await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId);
        const notices = events.filter((event) => event.type === "tool.auth_needed");
        expect(notices).toHaveLength(needsAccount ? 1 : 0);
        if (needsAccount)
          expect(notices[0]).toMatchObject({
            turnId: attempt.turnId,
            turnAttemptId: attempt.attemptId,
            payload: {
              serverId,
              toolName: "capability_authorization_request",
              reason: "missing_connection",
              capability: { id: capabilityId, action: "connect" },
            },
          });
        const [grants] = await shared.admin<
          { count: number }[]
        >`select count(*)::int as count from organization_user_resource_grants where workspace_id=${workspace.workspaceId}`;
        expect(grants?.count).toBe(0);
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    }
  }, 60_000);

  test("a connected service of the same kind comes before an unconnected alternative unless the query names it", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const services = [
      { name: "Quillmail", serverId: "quillmail-order-test" },
      { name: "Zephmail", serverId: "zephmail-order-test" },
    ];
    for (const { name, serverId } of services) {
      const capabilityId = `mcp:${serverId}`;
      await upsertCapabilityCatalogItem(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        id: capabilityId,
        kind: "mcp",
        source: "manual",
        name,
        category: "mail-order-test",
        description: "Read and send email in the person's mailbox.",
        endpointUrl: `https://${serverId}.example.com/mcp`,
        authModel: "credential_ref",
        metadata: { mcpServerId: serverId },
      });
      await enableCapabilityInstallation(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        capabilityId,
        kind: "mcp",
        metadata: { mcpConnectivity: { status: "ok" } },
        config: {
          connectionRef: {
            providerDomain: `${serverId}.example.com`,
            kind: "oauth2",
            subjectScope: "subject",
          },
        },
      });
    }
    // Quillmail has no account for this turn; Zephmail's tools are loaded.
    const attempt = await seedAttempt(true, undefined, undefined, {
      mode: "workspace_default",
      inheritedFromSessionId: null,
    });
    await persistAttemptToolCatalog(
      client.db,
      createAttemptToolEnvironment({
        scope: { ...attempt, accountId: workspace.accountId, workspaceId: workspace.workspaceId },
        generation: 1,
        definitions: [
          {
            identity: { serverId: "zephmail-order-test", toolName: "send_email" },
            modelName: "zephmail-order-test__send_email",
            description: "Send an email",
            inputSchema: { type: "object" },
            source: "mcp",
            approval: "none",
            execute: async () => ({ content: [] }),
          },
        ],
      }).catalog,
    );
    const server = buildOpenGeniMcpServer(
      { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
      {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["workspace:read"],
        principalKind: "agent_attempt",
        metadata: {
          ...attempt,
          firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
        },
      },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "connected-first-order-test", version: "1" });
    await server.connect(st);
    await mcp.connect(ct);
    const search = async (query: string) => {
      const result = await mcp.callTool({
        name: "capability_catalog_search",
        arguments: { query },
      });
      expect(result.isError).not.toBe(true);
      return (
        mcpJson(result) as {
          matches: Array<{ name: string; setup: { status: string } }>;
        }
      ).matches
        .filter((match) => match.name === "Quillmail" || match.name === "Zephmail")
        .map((match) => [match.name, match.setup.status]);
    };
    try {
      // Both match equally; by name Quillmail would come first.
      expect(await search("send email from my mailbox")).toEqual([
        ["Zephmail", "ready"],
        ["Quillmail", "authorization_required"],
      ]);
      // Asking for Quillmail by name still finds it first.
      expect((await search("send email with Quillmail"))[0]).toEqual([
        "Quillmail",
        "authorization_required",
      ]);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("names an account that stopped working and posts a card that reconnects that same account", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const capabilityId = "mcp:mail-reconnect-test";
    const serverId = "mail-reconnect-test";
    const providerDomain = "mail-reconnect.example.test";
    const mcpUrl = "https://mail-reconnect.example.test/mcp";
    await upsertCapabilityCatalogItem(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: "Mail reconnect test",
      endpointUrl: mcpUrl,
      authModel: "credential_ref",
      metadata: { mcpServerId: serverId },
    });
    const connect = (email: string) =>
      createConnection(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        providerDomain,
        kind: "oauth2",
        credentialEncrypted: "unused-test-credential",
        metadata: { email, mcpUrl },
      });
    const stopWorking = async (connection: { id: string; version: number }) => {
      expect(
        await setConnectionStatus(
          client.db,
          workspace.workspaceId,
          "needs_reauth",
          "connection refresh failed with HTTP 400",
          { id: connection.id, version: connection.version },
        ),
      ).toBe(true);
    };
    const broken = async (email: string) => {
      const connection = await connect(email);
      await stopWorking(connection);
      return connection;
    };
    const first = await broken("team@mail-reconnect.example.test");
    // The workspace's shared account for it, which later stopped working.
    await enableCapabilityInstallation(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      capabilityId,
      kind: "mcp",
      metadata: { mcpConnectivity: { status: "ok" } },
      config: {
        connectionRef: {
          providerDomain,
          kind: "oauth2",
          subjectScope: "workspace",
          connectionId: first.id,
        },
      },
    });
    const today = new Date().toISOString().slice(0, 10);

    const session = async (bindings: boolean | Record<string, unknown>[] = true) => {
      // By default an explicitly empty account selection: no account is ready
      // this turn.
      const attempt = await seedAttempt(bindings, undefined, undefined, {
        mode: "workspace_default",
        inheritedFromSessionId: null,
      });
      await persistAttemptToolCatalog(
        client.db,
        createAttemptToolEnvironment({
          scope: { ...attempt, accountId: workspace.accountId, workspaceId: workspace.workspaceId },
          generation: 1,
          definitions: [
            {
              identity: { serverId: "other-server", toolName: "list_labels" },
              modelName: "other-server__list_labels",
              description: "List labels",
              inputSchema: { type: "object" },
              source: "mcp",
              approval: "none",
              execute: async () => ({ content: [] }),
            },
          ],
        }).catalog,
      );
      const bus = new MemoryEventBus();
      const server = buildOpenGeniMcpServer(
        { settings: testSettings(), db: client.db, bus } as ApiRouteDeps,
        {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "mail-reconnect-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      const cards = async () =>
        (await listSessionEvents(client.db, workspace.workspaceId, attempt.sessionId)).filter(
          (event) => event.type === "tool.auth_needed",
        );
      return { attempt, mcp, server, cards };
    };

    const one = await session();
    try {
      const search = mcpJson(
        await one.mcp.callTool({
          name: "capability_catalog_search",
          arguments: { query: "Mail reconnect test" },
        }),
      ) as { matches: Array<{ capabilityId: string; setup: Record<string, unknown> }> };
      const setup = search.matches.find((entry) => entry.capabilityId === capabilityId)?.setup;
      expect(setup).toMatchObject({
        status: "authorization_required",
        nextAction: { toolName: "capability_authorization_request", capabilityId },
        reconnect: [
          {
            connectionId: first.id,
            account: "team@mail-reconnect.example.test",
            ownership: "workspace",
            stoppedWorkingOn: today,
            reconnectHere: true,
          },
        ],
      });
      expect(setup?.detail).toBe(
        `The workspace's shared Mail reconnect test account team@mail-reconnect.example.test was connected but stopped working on ${today}: its sign-in expired or was revoked, so it needs reconnecting. Tell the person plainly that it was connected and stopped working. capability_authorization_request posts a card that reconnects that same account. Once reconnected, it works from the person's next message.`,
      );

      // The only broken account is reconnected without naming it.
      const request = await one.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId, rationale: "Read the team inbox." },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toMatchObject({
        status: "authorization_requested",
        connectionId: first.id,
      });
      const [card] = await one.cards();
      expect(card?.payload).toMatchObject({
        reason: "refresh_failed",
        connectionId: first.id,
        connectionSubjectScope: "workspace",
        capability: { id: capabilityId, action: "connect" },
      });
    } finally {
      await Promise.all([one.mcp.close(), one.server.close()]);
    }

    // With several broken accounts the agent names the one the task needs.
    const second = await broken("ops@mail-reconnect.example.test");
    const two = await session();
    try {
      const unnamed = await two.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId, rationale: "Read the ops inbox." },
      });
      expect(unnamed.isError).toBe(true);
      // The error lists the accounts to choose from, so an agent without the
      // catalog search can still name one.
      const unnamedText = JSON.stringify(unnamed.content);
      expect(unnamedText).toContain(`connectionId ${first.id}`);
      expect(unnamedText).toContain(`connectionId ${second.id}`);
      expect(unnamedText).not.toContain("capability_catalog_search");
      const unknown = await two.mcp.callTool({
        name: "capability_authorization_request",
        arguments: {
          capabilityId,
          rationale: "Read the ops inbox.",
          connectionId: crypto.randomUUID(),
        },
      });
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(unknown.content)).toContain(`connectionId ${second.id}`);
      expect(await two.cards()).toHaveLength(0);
      const named = await two.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId, rationale: "Read the ops inbox.", connectionId: second.id },
      });
      expect(named.isError).not.toBe(true);
      expect(mcpJson(named)).toMatchObject({ connectionId: second.id });
      expect((await two.cards()).map((event) => event.payload)).toMatchObject([
        { reason: "refresh_failed", connectionId: second.id },
      ]);
    } finally {
      await Promise.all([two.mcp.close(), two.server.close()]);
    }
    // A source named by its account route, as a tool receipt names it, is
    // that account: its card reconnects it, not one of the others. The turn
    // accepted the route while the account worked; it stopped working since.
    const third = await connect("billing@mail-reconnect.example.test");
    const [accepted] = await shared.admin<{ authority_generation: string }[]>`
      SELECT authority_generation FROM connections WHERE id = ${third.id}`;
    const route = mcpAccountRouteId(serverId, third.id);
    const three = await session([
      {
        serverId: route,
        canonicalServerId: serverId,
        connectionId: third.id,
        connectionAuthorityGeneration: Number(accepted!.authority_generation),
        originWorkspaceId: workspace.workspaceId,
        subjectScope: "workspace",
        ownerSubjectId: null,
        accountLabel: "billing@mail-reconnect.example.test · Shared",
        providerDomain,
        kind: "oauth2",
        connectionRef: {
          providerDomain,
          kind: "oauth2",
          subjectScope: "workspace",
          connectionId: third.id,
        },
      },
    ]);
    await stopWorking(third);
    try {
      const byRoute = await three.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId: route, rationale: "Read the billing inbox." },
      });
      expect(byRoute.isError).not.toBe(true);
      expect(mcpJson(byRoute)).toMatchObject({ capabilityId, connectionId: third.id });
      expect((await three.cards()).map((event) => event.payload)).toMatchObject([
        { reason: "refresh_failed", connectionId: third.id },
      ]);
    } finally {
      await Promise.all([three.mcp.close(), three.server.close()]);
    }
  }, 60_000);

  test("a connector not turned on here, with the person's one own login for it, says the card uses that login", async () => {
    if (!shared) throw new Error("Real PostgreSQL fixture required");
    const suffix = crypto.randomUUID().slice(0, 8);
    // A person with their own logins: a signed-in user in a shared workspace.
    const userId = `notes-owner-${suffix}`;
    const owner = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Notes owner",
    });
    const team = access.workspaceGrants.find(
      (grant) => grant.workspaceId === access.defaultWorkspaceId,
    )!;
    const capabilityId = `mcp:notes-own-login-${suffix}`;
    const providerDomain = `notes-${suffix}.example.test`;
    const mcpUrl = `https://notes-${suffix}.example.test/mcp`;
    await upsertCapabilityCatalogItem(client.db, {
      accountId: team.accountId,
      workspaceId: team.workspaceId,
      id: capabilityId,
      kind: "mcp",
      source: "manual",
      name: `Notes ${suffix}`,
      endpointUrl: mcpUrl,
      authModel: "oauth2",
      authKind: "oauth2",
      providerDomain,
      metadata: { mcpServerId: `notes-own-login-${suffix}` },
    });
    const ownLogin = (email: string) =>
      createConnection(client.db, {
        accountId: team.accountId,
        workspaceId: team.workspaceId,
        subjectId: owner,
        providerDomain,
        kind: "oauth2",
        credentialEncrypted: "unused-test-credential",
        metadata: { email, mcpUrl },
      });
    const session = async () => {
      const attempt = await seedAttempt(false, undefined, owner, undefined, team);
      const server = buildOpenGeniMcpServer(
        { settings: testSettings(), db: client.db, bus: new MemoryEventBus() } as ApiRouteDeps,
        {
          accountId: team.accountId,
          workspaceId: team.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read"],
          principalKind: "agent_attempt",
          metadata: {
            ...attempt,
            firstPartyMcpTools: ["capability_catalog_search", "capability_authorization_request"],
          },
        },
      );
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "notes-own-login-test", version: "1" });
      await server.connect(st);
      await mcp.connect(ct);
      const setup = async () =>
        (
          mcpJson(
            await mcp.callTool({
              name: "capability_catalog_search",
              arguments: { query: `Notes ${suffix}` },
            }),
          ) as { matches: Array<{ capabilityId: string; setup: Record<string, unknown> }> }
        ).matches.find((entry) => entry.capabilityId === capabilityId)?.setup;
      return {
        attempt,
        mcp,
        setup,
        close: async () => await Promise.all([mcp.close(), server.close()]),
      };
    };

    // No own login: an ordinary first connection, unchanged.
    const none = await session();
    try {
      const setup = await none.setup();
      expect(setup).toMatchObject({
        status: "authorization_required",
        action: "connect",
        detail: "The user must confirm the provider domain and complete sign-in.",
      });
      expect(setup).not.toHaveProperty("reason");
    } finally {
      await none.close();
    }

    await ownLogin(`me-${suffix}@example.test`);
    const one = await session();
    try {
      expect(await one.setup()).toMatchObject({
        status: "authorization_required",
        action: "connect",
        reason: "not_enabled",
        detail: `Notes ${suffix} isn't turned on in this workspace yet, but the person already has their own Notes ${suffix} login (me-${suffix}@example.test). Its card offers to use that login here, with no new sign-in, and turns Notes ${suffix} on here for each person's own account. If the person may not turn it on here, the card says so and a workspace admin has to turn it on.`,
        nextAction: { toolName: "capability_authorization_request", capabilityId },
      });
      const request = await one.mcp.callTool({
        name: "capability_authorization_request",
        arguments: { capabilityId, rationale: "Read the person's notes." },
      });
      expect(request.isError).not.toBe(true);
      expect(mcpJson(request)).toMatchObject({
        capabilityId,
        status: "authorization_requested",
        action: "connect",
        reason: "not_enabled",
        cardShown: true,
        message: `The card was posted. Notes ${suffix} isn't turned on in this workspace yet; the card offers to use the person's existing Notes ${suffix} login here, with no new sign-in, and turns Notes ${suffix} on here for each person's own account. Nothing is turned on yet. Don't ask them to sign in again. If the card says only an admin can turn it on, tell them a workspace admin has to turn Notes ${suffix} on. When the person who asked finishes it, you get an update and continue then, so don't ask them to tell you when they're done.`,
      });
      // The card itself is the ordinary Connect card: it finds the login itself.
      const events = await listSessionEvents(client.db, team.workspaceId, one.attempt.sessionId);
      expect(events.find((event) => event.type === "tool.auth_needed")?.payload).toMatchObject({
        reason: "missing_connection",
        capability: { id: capabilityId, action: "connect" },
      });
    } finally {
      await one.close();
    }

    // Two own logins: the card asks which account by signing in, as before.
    await ownLogin(`work-${suffix}@example.test`);
    const two = await session();
    try {
      const setup = await two.setup();
      expect(setup).toMatchObject({
        detail: "The user must confirm the provider domain and complete sign-in.",
      });
      expect(setup).not.toHaveProperty("reason");
    } finally {
      await two.close();
    }
  }, 60_000);
});

function mcpJson(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const item = result.content.find((entry) => entry.type === "text");
  if (!item || item.type !== "text") throw new Error("MCP result did not contain JSON text");
  return JSON.parse(item.text) as unknown;
}

async function seedAttempt(
  // `true` accepts an explicitly empty account selection; an array accepts
  // exactly those account bindings.
  knownEmpty: boolean | Record<string, unknown>[] = false,
  firstPartyMcpTools: FirstPartyMcpToolName[] = [
    "capability_catalog_search",
    "capability_authorization_request",
  ],
  initiatorSubjectId: string = workspace.subjectId,
  toolPolicy?: SessionToolPolicy,
  target: { accountId: string; workspaceId: string } = workspace,
): Promise<{
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
}> {
  const session = await createSession(client.db, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    initialMessage: "Use GitHub for this task",
    resources: [],
    tools: [],
    ...(toolPolicy ? { toolPolicy } : {}),
    metadata: {},
    model: "gpt-5.6-sol",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpPermissions: ["workspace:read"],
    firstPartyMcpTools,
  });
  const executionGeneration = 1;
  // Accepting account bindings reads each connection in the turn's own scope.
  const [turn] = await shared!.admin.begin(async (tx) => {
    await tx`
      SELECT set_config('opengeni.account_id', ${target.accountId}, true),
        set_config('opengeni.workspace_id', ${target.workspaceId}, true),
        set_config('opengeni.subject_id', ${initiatorSubjectId}, true)`;
    return tx<{ id: string }[]>`
    INSERT INTO session_turns (
      account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend,
      execution_generation, initiator_kind, initiator_subject_id, initiator_context, mcp_account_bindings
    ) VALUES (
      ${target.accountId}, ${target.workspaceId}, ${session.id}, gen_random_uuid(),
      ${`capability-wf-${crypto.randomUUID()}`}, 'running', 0, 'Use GitHub',
      'gpt-5.6-sol', 'medium', 'none', ${executionGeneration}, 'subject',
      ${initiatorSubjectId}, '{"accepted":true}'::jsonb,
      ${Array.isArray(knownEmpty) ? tx.json(knownEmpty as never) : knownEmpty ? tx.json([]) : null}::jsonb
    ) RETURNING id`;
  });
  const attemptId = crypto.randomUUID();
  await shared!.admin.begin(async (tx) => {
    await tx.unsafe("set local opengeni.session_inference_claim = '1'");
    await tx`
      UPDATE sessions SET active_turn_id = ${turn!.id}, status = 'running'
      WHERE id = ${session.id}`;
    await tx`
      UPDATE session_turns SET active_attempt_id = ${attemptId}
      WHERE id = ${turn!.id}`;
    await tx`
      INSERT INTO session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies
      ) VALUES (
        ${attemptId}, ${target.accountId}, ${target.workspaceId}, ${session.id}, ${turn!.id},
        ${executionGeneration}, 'running', 'capability-wf', ${`run-${attemptId}`},
        ${`activity-${attemptId}`}, 0, '{}'::jsonb
      )`;
  });
  return { sessionId: session.id, turnId: turn!.id, attemptId, executionGeneration };
}
