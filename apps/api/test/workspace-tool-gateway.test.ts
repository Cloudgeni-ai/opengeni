import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import { IntegrationInvocationError } from "@opengeni/capabilities";
import type { AccessGrant } from "@opengeni/contracts";
import type { Settings } from "@opengeni/config";
import {
  ToolGatewayApprovalOperationStartedError,
  ToolGatewayApprovalRateLimitError,
  WorkspaceArtifactNotFoundError,
} from "@opengeni/db";
import {
  mcpServerNamespace,
  prepareWorkspaceToolGatewayTools,
} from "@opengeni/runtime/workspace-tool-gateway";
import { testSettings } from "@opengeni/testing/settings";
import { createWorkspaceToolGateway, type ToolGatewayAuthorization } from "@opengeni/tool-gateway";
import { HTTPException } from "hono/http-exception";
import { mcpOAuthConsentToolIdentities } from "../src/mcp-oauth";
import {
  mcpRequestCalledToolNames,
  prepareWorkspaceToolGatewayForMcpRequest,
  workspaceToolGatewayDefinitionFilter,
  workspaceToolGatewayPreparationRefs,
} from "../src/workspace-tool-gateway/prepare";
import { allGatewayToolRefs } from "../src/workspace-tool-gateway/tool-refs";
import {
  buildWorkspaceToolGatewayMcpServer,
  approveWorkspaceToolGatewayCall,
  callWorkspaceToolGateway,
  workspaceToolGatewayDeclarations,
} from "../src/workspace-tool-gateway/call";
import {
  requireWorkspaceToolGatewayGrant,
  requireWorkspaceToolGatewayAuthorization,
  requireWorkspaceSiteToolAuthorization,
  workspaceToolGatewaySettingsForGrant,
} from "../src/workspace-tool-gateway/authorization";
import { type PreparedWorkspaceToolGateway } from "../src/workspace-tool-gateway/types";

const accountId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const subjectId = "user:workspace-tool-gateway-test";

test("a caller-shaped published Site tool capability is not authenticated authority", () => {
  expect(() =>
    requireWorkspaceToolGatewayAuthorization({ kind: "published_site_tools", grant: grant() }),
  ).toThrow("workspace access authorization is invalid");
});

describe("Site version tool authorization", () => {
  const context = {
    siteArtifactId: "44444444-4444-4444-8444-444444444444",
    siteVersionId: "55555555-5555-4555-8555-555555555555",
    identity: { serverId: "inventory", toolName: "lookup" },
  };
  type Resolver = NonNullable<Parameters<typeof requireWorkspaceSiteToolAuthorization>[3]>;
  const version = { id: context.siteVersionId, requestedTools: [context.identity] };
  const resolve = (status = "active", requestedTools = version.requestedTools): Resolver =>
    (async (_db, caller, artifact, selectedVersion) => {
      expect([caller.workspaceId, artifact, selectedVersion]).toEqual([
        workspaceId,
        context.siteArtifactId,
        context.siteVersionId,
      ]);
      return { status, version: { ...version, requestedTools } };
    }) as Resolver;

  test("authorizes the selected saved version without requiring it to be current", async () => {
    await expect(
      requireWorkspaceSiteToolAuthorization({} as never, grant(), context, resolve()),
    ).resolves.toBeUndefined();
  });

  test("still rejects archived Sites and tools absent from the selected version", async () => {
    for (const resolver of [resolve("archived"), resolve("active", [])]) {
      await expect(
        requireWorkspaceSiteToolAuthorization({} as never, grant(), context, resolver),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  test("rejects a missing version or one belonging to another Site or workspace", async () => {
    const missing: Resolver = async () => {
      throw new WorkspaceArtifactNotFoundError("Artifact version not found");
    };
    await expect(
      requireWorkspaceSiteToolAuthorization({} as never, grant(), context, missing),
    ).rejects.toMatchObject({ status: 403 });
  });
});

function grant(overrides: Partial<AccessGrant> = {}): AccessGrant {
  return {
    accountId,
    workspaceId,
    subjectId,
    permissions: ["workspace:read"],
    principalKind: "human_session",
    ...overrides,
  };
}

function preparedGateway(
  calls: Array<{ kind: string; argumentsValue: Record<string, unknown> }>,
  approval: "human" | "none" = "none",
  options: {
    authorize?: ToolGatewayAuthorization;
    onPreflight?: () => void;
    onExecute?: (context: { transportMeta?: Record<string, unknown> | null }) => void;
    executeError?: unknown;
  } = {},
): PreparedWorkspaceToolGateway {
  const { catalog, gateway } = createWorkspaceToolGateway({
    accountId,
    workspaceId,
    generation: 1,
    createdAt: new Date("2026-09-02T00:00:00.000Z"),
    definitions: [
      {
        identity: { serverId: "inventory", toolName: "lookup" },
        modelName: "inventory__lookup",
        codemodePath: ["inventory", "lookup"],
        title: "Inventory lookup",
        inputSchema: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
          additionalProperties: false,
        },
        outputSchema: {
          type: "object",
          properties: { count: { type: "integer" } },
          required: ["count"],
          additionalProperties: false,
        },
        source: "mcp",
        approval,
        ...(options.onPreflight
          ? {
              preflightCall: async () => {
                options.onPreflight?.();
              },
            }
          : {}),
        execute: async (argumentsValue, context) => {
          options.onExecute?.(context);
          calls.push({ kind: context.caller.kind, argumentsValue });
          if (options.executeError !== undefined) throw options.executeError;
          return {
            content: [{ type: "text", text: JSON.stringify({ count: 7 }) }],
            structuredContent: { count: 7 },
          };
        },
      },
    ],
    requireApproval: (entry, _caller, context) =>
      entry.approval === "human" && context.transportMeta?.approvalConfirmed !== true,
    ...(options.authorize ? { authorize: options.authorize } : {}),
  });
  return {
    toolGateway: gateway,
    toolGatewayCatalog: catalog,
    close: async () => undefined,
  };
}

async function policyCeilingGateway(
  calls: Array<{ serverId: string; toolName: string }>,
): Promise<PreparedWorkspaceToolGateway> {
  const toolsByServer = {
    opengeni: ["session_get", "session_create"],
    files: ["files_get_download_url"],
    docs: ["search_documents"],
  } as const;
  const settings = testSettings({
    allowedFirstPartyMcpTools: ["session_get"],
    mcpServers: Object.keys(toolsByServer).map((id) => ({
      id,
      url: `https://${id}.example.test/mcp`,
      cacheToolsList: true,
    })),
  });
  const localMcpServers = Object.entries(toolsByServer).map(([serverId, toolNames]) => ({
    id: serverId,
    server: {
      name: `${serverId}-gateway-policy-test`,
      cacheToolsList: true,
      async connect() {},
      async close() {},
      async listTools() {
        return toolNames.map((toolName) => ({
          name: toolName,
          inputSchema: {
            type: "object",
            properties: {},
            additionalProperties: false,
          },
        }));
      },
      async callTool(toolName) {
        calls.push({ serverId, toolName });
        return [{ type: "text" as const, text: `${serverId}:${toolName}` }];
      },
      async invalidateToolsCache() {},
    } satisfies MCPServer,
  }));
  const prepared = await prepareWorkspaceToolGatewayTools(
    settings,
    settings.mcpServers.map((server) => ({
      kind: "mcp" as const,
      id: server.id,
    })),
    {
      accountId,
      workspaceId,
      subjectId,
      localMcpServers,
      workspaceToolGateway: {
        createdAt: new Date("2026-09-03T00:00:00.000Z"),
        filterDefinition: workspaceToolGatewayDefinitionFilter(settings, [
          { serverId: "opengeni", toolName: "session_get" },
          { serverId: "opengeni", toolName: "session_create" },
          { serverId: "files", toolName: "files_get_download_url" },
          { serverId: "docs", toolName: "search_documents" },
        ]),
      },
    },
  );
  if (!prepared.toolGateway || !prepared.toolGatewayCatalog) {
    await prepared.close();
    throw new Error("test gateway preparation failed");
  }
  return {
    toolGateway: prepared.toolGateway,
    toolGatewayCatalog: prepared.toolGatewayCatalog,
    close: prepared.close,
  };
}

describe("workspace tool gateway adapters", () => {
  // Production 500 on GET /tools/catalog and /tools/declarations: one custom
  // MCP server whose host no longer resolves failed every app's tool list.
  describe("a custom MCP server that cannot be reached", () => {
    const settings = testSettings({
      allowedFirstPartyMcpTools: ["session_get"],
      mcpServers: [
        { id: "opengeni", url: "https://opengeni.example.test/mcp", cacheToolsList: true },
        // No connectionRef: a custom server added without a sign-in.
        { id: "cap-ledger", url: "https://ledger.opengeni-audit.invalid/mcp", timeoutMs: 5_000 },
      ],
    });
    const localMcpServers = [
      {
        id: "opengeni",
        server: {
          name: "opengeni-unreachable-test",
          cacheToolsList: true,
          async connect() {},
          async close() {},
          async listTools() {
            return [{ name: "session_get", inputSchema: { type: "object", properties: {} } }];
          },
          async callTool() {
            return [];
          },
          async invalidateToolsCache() {},
        } satisfies MCPServer,
      },
    ];
    const prepare = (scope: Parameters<typeof workspaceToolGatewayPreparationRefs>[1]) =>
      prepareWorkspaceToolGatewayTools(
        settings,
        workspaceToolGatewayPreparationRefs(settings, scope),
        {
          accountId,
          workspaceId,
          subjectId,
          localMcpServers,
          workspaceToolGateway: {
            createdAt: new Date("2026-11-23T00:00:00.000Z"),
            filterDefinition: workspaceToolGatewayDefinitionFilter(settings),
          },
        },
      );

    test("is left out of a listing instead of failing it", async () => {
      const prepared = await prepare({ listing: true });
      try {
        expect(prepared.toolGatewayCatalog?.entries.map((entry) => entry.identity)).toEqual([
          { serverId: "opengeni", toolName: "session_get" },
        ]);
      } finally {
        await prepared.close();
      }
    });

    test("is left out of a call to another server's tool", async () => {
      const prepared = await prepare({ callServerId: "opengeni" });
      try {
        expect(prepared.toolGatewayCatalog?.entries.map((entry) => entry.identity)).toEqual([
          { serverId: "opengeni", toolName: "session_get" },
        ]);
      } finally {
        await prepared.close();
      }
    });

    test("still fails a call to its own tool and an unscoped preparation; first-party servers stay required", async () => {
      await expect(prepare({ callServerId: "cap-ledger" })).rejects.toThrow();
      await expect(prepare({})).rejects.toThrow();
      expect(workspaceToolGatewayPreparationRefs(settings)).toEqual(allGatewayToolRefs(settings));
      expect(
        workspaceToolGatewayPreparationRefs(settings, { listing: true }).map((ref) => [
          ref.id,
          ref.optional,
        ]),
      ).toEqual([
        ["opengeni", undefined],
        ["cap-ledger", true],
      ]);
      expect(
        workspaceToolGatewayPreparationRefs(settings, { callServerId: "cap-ledger" }).map((ref) => [
          ref.id,
          ref.optional,
        ]),
      ).toEqual([
        ["opengeni", undefined],
        ["cap-ledger", undefined],
      ]);
    });

    test("an MCP request keeps only a called tool's server required", async () => {
      const mcpRequest = (body: unknown) =>
        new Request("https://api.example.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      const call = (name: string) => ({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      const deadToolName = `${mcpServerNamespace("cap-ledger").namespace}__read`;
      const prepareFor = (scope: { calledToolNames: readonly string[] }) => prepare(scope);
      // A listing, a healthy tool and a misspelled name leave the dead server out.
      for (const body of [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        [call("opengeni__session_get")],
        call("cap_ledger__read"),
      ]) {
        const prepared = await prepareWorkspaceToolGatewayForMcpRequest(
          mcpRequest(body),
          prepareFor,
        );
        try {
          expect(prepared.toolGatewayCatalog.entries.map((entry) => entry.identity)).toEqual([
            { serverId: "opengeni", toolName: "session_get" },
          ]);
        } finally {
          await prepared.close();
        }
      }
      expect(await mcpRequestCalledToolNames(mcpRequest([call(deadToolName)]))).toEqual([
        deadToolName,
      ]);
      // A call to the dead server's own tool reports its failure.
      await expect(
        prepareWorkspaceToolGatewayForMcpRequest(
          mcpRequest([call("opengeni__session_get"), call(deadToolName)]),
          prepareFor,
        ),
      ).rejects.toThrow();
      expect(
        workspaceToolGatewayPreparationRefs(settings, {
          calledToolNames: [deadToolName],
        }).map((ref) => [ref.id, ref.optional]),
      ).toEqual([
        ["opengeni", undefined],
        ["cap-ledger", undefined],
      ]);
      // A call scoped to a server that isn't configured keeps every server.
      expect(workspaceToolGatewayPreparationRefs(settings, { callServerId: "elsewhere" })).toEqual(
        allGatewayToolRefs(settings),
      );
    });
  });

  test("enforces the first-party ceiling across the production HTTP, MCP, and consent assembly", async () => {
    const calls: Array<{ serverId: string; toolName: string }> = [];
    const prepared = await policyCeilingGateway(calls);
    const access = grant({
      permissions: ["workspace:read", "documents:search", "files:read"],
    });
    const identities = [
      { serverId: "opengeni", toolName: "session_get" },
      { serverId: "files", toolName: "files_get_download_url" },
      { serverId: "docs", toolName: "search_documents" },
    ];
    expect(prepared.toolGatewayCatalog.entries.map((entry) => entry.identity)).toEqual(identities);
    expect(mcpOAuthConsentToolIdentities(prepared.toolGatewayCatalog)).toEqual(identities);

    const server = buildWorkspaceToolGatewayMcpServer(prepared, access);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "workspace-tool-gateway-policy-test",
      version: "1",
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
        "opengeni__session_get",
        "files__files_get_download_url",
        "docs__search_documents",
      ]);
      await client.callTool({ name: "opengeni__session_get", arguments: {} });
      await expect(
        client.callTool({ name: "opengeni__session_create", arguments: {} }),
      ).rejects.toThrow("Tool is not present in the active gateway catalog");

      await callWorkspaceToolGateway(prepared, access, {
        operationId: "33333333-3333-4333-8333-333333333333",
        catalogDigest: prepared.toolGatewayCatalog.digest,
        identity: { serverId: "files", toolName: "files_get_download_url" },
        arguments: {},
      });
      await expect(
        callWorkspaceToolGateway(prepared, access, {
          operationId: "44444444-4444-4444-8444-444444444444",
          catalogDigest: prepared.toolGatewayCatalog.digest,
          identity: { serverId: "opengeni", toolName: "session_create" },
          arguments: {},
        }),
      ).rejects.toMatchObject({ status: 404 });
      expect(calls).toEqual([
        { serverId: "opengeni", toolName: "session_get" },
        { serverId: "files", toolName: "files_get_download_url" },
      ]);
    } finally {
      await Promise.allSettled([client.close(), server.close(), prepared.close()]);
    }
  });

  test("rechecks live authority after provider preflight and before invocation", async () => {
    const calls: Array<{ kind: string; argumentsValue: Record<string, unknown> }> = [];
    let revoked = false;
    const prepared = preparedGateway(calls, "human", {
      onPreflight: () => {
        revoked = true;
      },
    });
    prepared.reauthorize = async () => {
      if (revoked) throw new HTTPException(403, { message: "authority revoked" });
    };
    await expect(
      callWorkspaceToolGateway(prepared, grant(), {
        operationId: "33333333-3333-4333-8333-333333333333",
        catalogDigest: prepared.toolGatewayCatalog.digest,
        identity: { serverId: "inventory", toolName: "lookup" },
        arguments: { sku: "SKU-1" },
      }),
    ).rejects.toThrow("authority revoked");
    expect(revoked).toBe(true);
    expect(calls).toHaveLength(0);
    await prepared.close();
  });

  test("publishes and executes the same callable catalog through MCP and HTTP", async () => {
    const calls: Array<{
      kind: string;
      argumentsValue: Record<string, unknown>;
    }> = [];
    const prepared = preparedGateway(calls);
    const access = grant();
    const server = buildWorkspaceToolGatewayMcpServer(prepared, access);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "workspace-tool-gateway-test",
      version: "1",
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(1);
      expect(listed.tools[0]).toMatchObject({
        name: "inventory__lookup",
        title: "Inventory lookup",
        _meta: {
          "opengeni/identity": { serverId: "inventory", toolName: "lookup" },
          "opengeni/path": ["inventory", "lookup"],
          "opengeni/approval": "none",
          "opengeni/catalogDigest": prepared.toolGatewayCatalog.digest,
        },
      });
      const mcpResponse = await client.callTool({
        name: "inventory__lookup",
        arguments: { sku: "SKU-1" },
      });
      expect(mcpResponse).toMatchObject({ structuredContent: { count: 7 } });

      const response = await callWorkspaceToolGateway(prepared, access, {
        operationId: "33333333-3333-4333-8333-333333333333",
        catalogDigest: prepared.toolGatewayCatalog.digest,
        identity: { serverId: "inventory", toolName: "lookup" },
        arguments: { sku: "SKU-2" },
      });
      expect(response.result).toMatchObject({
        structuredContent: { count: 7 },
      });
      expect(calls).toEqual([
        { kind: "mcp", argumentsValue: { sku: "SKU-1" } },
        { kind: "http", argumentsValue: { sku: "SKU-2" } },
      ]);
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  test("projects generated integration outcome uncertainty through HTTP and Site calls", async () => {
    const sourceFailure = new IntegrationInvocationError(
      "request_timeout",
      "Integration request timed out",
      "unknown",
      false,
    );
    const prepared = preparedGateway([], "none", { executeError: sourceFailure });
    const request = {
      operationId: "33333333-3333-4333-8333-333333333333",
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "MAY-HAVE-RUN" },
    };
    const expected = {
      status: 502,
      code: "upstream_unavailable",
      retryable: false,
      outcomeUnknown: true,
      details: { code: "tool_outcome_unknown", providerCode: "request_timeout" },
    };
    await expect(callWorkspaceToolGateway(prepared, grant(), request)).rejects.toMatchObject(
      expected,
    );
    await expect(
      callWorkspaceToolGateway(
        prepared,
        grant(),
        {
          ...request,
          siteArtifactId: "44444444-4444-4444-8444-444444444444",
          siteVersionId: "55555555-5555-4555-8555-555555555555",
        },
        {} as never,
        undefined,
        undefined,
        async () => undefined,
        async () => ({ siteId: "44444444-4444-4444-8444-444444444444", title: "Test Site" }),
      ),
    ).rejects.toMatchObject(expected);
  });

  test("does not advertise approval-required tools on MCP without an approval transport", async () => {
    const prepared = preparedGateway([], "human");
    const server = buildWorkspaceToolGatewayMcpServer(prepared, grant());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({
      name: "workspace-tool-gateway-test",
      version: "1",
    });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      expect((await client.listTools()).tools).toEqual([]);
      await expect(
        client.callTool({
          name: "inventory__lookup",
          arguments: { sku: "SKU-1" },
        }),
      ).rejects.toThrow("Tool is not present in the active gateway catalog");
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  test("keeps stale catalogs, unknown identities, and invalid arguments distinct", async () => {
    const prepared = preparedGateway([]);
    const access = grant();
    const base = {
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "SKU-1" },
    };
    await expect(
      callWorkspaceToolGateway(prepared, access, {
        ...base,
        catalogDigest: "a".repeat(64),
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      retryable: true,
      details: { code: "catalog_stale" },
    });
    await expect(
      callWorkspaceToolGateway(prepared, access, {
        ...base,
        identity: { serverId: "inventory", toolName: "missing" },
      }),
    ).rejects.toMatchObject({ status: 404 });
    let consumedInvalidApproval = false;
    await expect(
      callWorkspaceToolGateway(
        prepared,
        access,
        {
          ...base,
          operationId: "33333333-3333-4333-8333-333333333333",
          arguments: {},
          approvalToken: `ogta_${"a".repeat(43)}`,
        },
        {} as never,
        async () => {
          consumedInvalidApproval = true;
          return true;
        },
      ),
    ).rejects.toMatchObject({
      status: 422,
      code: "validation_failed",
      retryable: false,
      message:
        'Tool arguments do not match the tool\'s input schema: missing required property "sku"',
      details: {
        code: "invalid_tool_arguments",
        issues: [{ path: "sku", keyword: "required", message: 'missing required property "sku"' }],
        omittedIssueCount: 0,
      },
    });
    expect(consumedInvalidApproval).toBe(false);
    const mistyped = await callWorkspaceToolGateway(prepared, access, {
      ...base,
      operationId: "44444444-4444-4444-8444-444444444444",
      arguments: { sku: 12345, note: "synthetic-note-value" },
    }).then(
      () => null,
      (error: unknown) => error as { status?: number; message?: string; details?: unknown },
    );
    expect(mistyped).toMatchObject({
      status: 422,
      message:
        'Tool arguments do not match the tool\'s input schema: property "note" is not allowed; "sku" must be string',
    });
    expect(JSON.stringify(mistyped?.details)).not.toContain("synthetic-note-value");
    expect(JSON.stringify(mistyped?.details)).not.toContain("12345");
  });

  test("issues an opaque approval capability bound to the exact operation", async () => {
    const order: string[] = [];
    const prepared = preparedGateway([], "human", {
      authorize: () => {
        order.push("authorize");
      },
      onPreflight: () => {
        order.push("preflight");
      },
    });
    const access = grant();
    const issued: unknown[] = [];
    const response = await approveWorkspaceToolGatewayCall(
      prepared,
      access,
      {} as never,
      {
        operationId: "33333333-3333-4333-8333-333333333333",
        catalogDigest: prepared.toolGatewayCatalog.digest,
        identity: { serverId: "inventory", toolName: "lookup" },
        arguments: { sku: "SKU-2" },
      },
      async (_db, input) => {
        order.push("issue");
        issued.push(input);
      },
    );
    expect(response.operationId).toBe("33333333-3333-4333-8333-333333333333");
    expect(response.approvalToken).toMatch(/^ogta_[A-Za-z0-9_-]{43}$/u);
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({
      accountId,
      workspaceId,
      subjectId,
      operationId: response.operationId,
      identity: { serverId: "inventory", toolName: "lookup" },
      approvalAuthorityDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(order).toEqual(["authorize", "preflight", "issue"]);
  });

  test("preflights approval input before issuing a single-use capability", async () => {
    const prepared = preparedGateway([], "human");
    let issueCalls = 0;
    await expect(
      approveWorkspaceToolGatewayCall(
        prepared,
        grant(),
        {} as never,
        {
          operationId: "33333333-3333-4333-8333-333333333333",
          catalogDigest: prepared.toolGatewayCatalog.digest,
          identity: { serverId: "inventory", toolName: "lookup" },
          arguments: {},
        },
        async () => {
          issueCalls += 1;
        },
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(issueCalls).toBe(0);
  });

  test("preserves the approval issuance rate limit after preflight", async () => {
    const order: string[] = [];
    const prepared = preparedGateway([], "human", {
      authorize: () => {
        order.push("authorize");
      },
    });
    await expect(
      approveWorkspaceToolGatewayCall(
        prepared,
        grant(),
        {} as never,
        {
          operationId: "33333333-3333-4333-8333-333333333333",
          catalogDigest: prepared.toolGatewayCatalog.digest,
          identity: { serverId: "inventory", toolName: "lookup" },
          arguments: { sku: "RATE-LIMITED-1" },
        },
        async () => {
          order.push("issue");
          throw new ToolGatewayApprovalRateLimitError("Too many live tool approvals");
        },
      ),
    ).rejects.toMatchObject({ status: 429 });
    expect(order).toEqual(["authorize", "issue"]);
  });

  test("refuses to reapprove an operation after its single-use capability was consumed", async () => {
    const prepared = preparedGateway([], "human");
    const operationId = "33333333-3333-4333-8333-333333333333";
    await expect(
      approveWorkspaceToolGatewayCall(
        prepared,
        grant(),
        {} as never,
        {
          operationId,
          catalogDigest: prepared.toolGatewayCatalog.digest,
          identity: { serverId: "inventory", toolName: "lookup" },
          arguments: { sku: "MAY-HAVE-RUN-1" },
        },
        async () => {
          throw new ToolGatewayApprovalOperationStartedError(
            "The tool operation has already consumed its approval",
          );
        },
      ),
    ).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      retryable: false,
      outcomeUnknown: true,
      details: {
        code: "tool_gateway_operation_already_started",
        operationId,
      },
    });
  });

  test("still requires approval for a human-classified non-Site HTTP call", async () => {
    const calls: Array<{
      kind: string;
      argumentsValue: Record<string, unknown>;
    }> = [];
    const order: string[] = [];
    const prepared = preparedGateway(calls, "human", {
      authorize: () => {
        order.push("authorize");
      },
      onPreflight: () => {
        order.push("preflight");
      },
      onExecute: () => {
        order.push("execute");
      },
    });
    const access = grant();
    const request = {
      operationId: "33333333-3333-4333-8333-333333333333",
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "HUMAN-1" },
    };

    await expect(callWorkspaceToolGateway(prepared, access, request)).rejects.toMatchObject({
      status: 409,
    });

    const consumed: unknown[] = [];
    const response = await callWorkspaceToolGateway(
      prepared,
      access,
      { ...request, approvalToken: `ogta_${"a".repeat(43)}` },
      {} as never,
      async (_db, input) => {
        order.push("consume");
        consumed.push(input);
        return true;
      },
    );

    expect(response.result).toMatchObject({ structuredContent: { count: 7 } });
    expect(consumed).toHaveLength(1);
    expect(consumed[0]).toMatchObject({
      approvalAuthorityDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(calls).toEqual([{ kind: "http", argumentsValue: { sku: "HUMAN-1" } }]);
    expect(order).toEqual([
      "authorize",
      "preflight",
      "authorize",
      "preflight",
      "consume",
      "execute",
    ]);
  });

  test("does not consume or issue approval when gateway authorization fails", async () => {
    const prepared = preparedGateway([], "human", {
      authorize: () => {
        throw new HTTPException(403, { message: "tool_not_authorized" });
      },
    });
    const request = {
      operationId: "33333333-3333-4333-8333-333333333333",
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "DENIED-1" },
    };
    let consumeCalls = 0;
    await expect(
      callWorkspaceToolGateway(
        prepared,
        grant(),
        { ...request, approvalToken: `ogta_${"a".repeat(43)}` },
        {} as never,
        async () => {
          consumeCalls += 1;
          return true;
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(consumeCalls).toBe(0);

    let issueCalls = 0;
    await expect(
      approveWorkspaceToolGatewayCall(prepared, grant(), {} as never, request, async () => {
        issueCalls += 1;
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(issueCalls).toBe(0);
  });

  test("does not consume or issue approval when provider preflight fails", async () => {
    const prepared = preparedGateway([], "human", {
      onPreflight: () => {
        throw new HTTPException(403, {
          message: "provider_authorization_rejected",
        });
      },
    });
    const request = {
      operationId: "33333333-3333-4333-8333-333333333333",
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "DENIED-1" },
    };
    let consumeCalls = 0;
    await expect(
      callWorkspaceToolGateway(
        prepared,
        grant(),
        { ...request, approvalToken: `ogta_${"a".repeat(43)}` },
        {} as never,
        async () => {
          consumeCalls += 1;
          return true;
        },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(consumeCalls).toBe(0);

    let issueCalls = 0;
    await expect(
      approveWorkspaceToolGatewayCall(prepared, grant(), {} as never, request, async () => {
        issueCalls += 1;
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(issueCalls).toBe(0);
  });

  test("returns a typed retryable conflict when approval uses a stale catalog", async () => {
    const prepared = preparedGateway([], "human");
    await expect(
      approveWorkspaceToolGatewayCall(prepared, grant(), {} as never, {
        operationId: "33333333-3333-4333-8333-333333333333",
        catalogDigest: "a".repeat(64),
        identity: { serverId: "inventory", toolName: "lookup" },
        arguments: { sku: "SKU-2" },
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      retryable: true,
      details: { code: "catalog_stale" },
    });
  });

  test("applies ordinary tool approval after authorizing a Site allowlist", async () => {
    const calls: Array<{
      kind: string;
      argumentsValue: Record<string, unknown>;
    }> = [];
    const order: string[] = [];
    let executeTransportMeta: Record<string, unknown> | null | undefined;
    const prepared = preparedGateway(calls, "human", {
      onPreflight: () => {
        order.push("preflight");
      },
      onExecute: (context) => {
        order.push("execute");
        executeTransportMeta = context.transportMeta;
      },
    });
    const access = grant();
    const site = {
      siteArtifactId: "44444444-4444-4444-8444-444444444444",
      siteVersionId: "55555555-5555-4555-8555-555555555555",
    };
    const authorizationChecks: unknown[] = [];
    const authorizeSiteTool = async (_db: never, _grant: AccessGrant, context: unknown) => {
      order.push("site_authorize");
      authorizationChecks.push(context);
    };
    const request = {
      operationId: "33333333-3333-4333-8333-333333333333",
      catalogDigest: prepared.toolGatewayCatalog.digest,
      identity: { serverId: "inventory", toolName: "lookup" },
      arguments: { sku: "SITE-1" },
      ...site,
    };

    await expect(
      callWorkspaceToolGateway(
        prepared,
        access,
        request,
        {} as never,
        async () => false,
        undefined,
        authorizeSiteTool as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(authorizationChecks).toEqual([
      {
        siteArtifactId: site.siteArtifactId,
        siteVersionId: site.siteVersionId,
        identity: request.identity,
      },
    ]);
    expect(calls).toEqual([]);
    expect(order).toEqual(["site_authorize", "preflight"]);
    expect(executeTransportMeta).toBeUndefined();
  });

  test("generates SDK declarations from the catalog exposed by the route adapter", () => {
    const prepared = preparedGateway([]);
    const declarations = workspaceToolGatewayDeclarations(prepared);
    expect(declarations.catalogDigest).toBe(prepared.toolGatewayCatalog.digest);
    expect(declarations.moduleSpecifier).toBe("@opengeni/sdk");
    expect(declarations.source).toContain("interface OpenGeniGeneratedTools");
    expect(declarations.source).toContain("readonly inventory:");
    expect(declarations.source).toContain("readonly sku: string");
  });

  test("rejects attempt-scoped and service grants from the human gateway", () => {
    expect(() =>
      requireWorkspaceToolGatewayGrant(
        grant({
          principalKind: "agent_attempt",
          metadata: { sessionId: "44444444-4444-4444-8444-444444444444" },
        }),
      ),
    ).toThrow(HTTPException);
    expect(() => requireWorkspaceToolGatewayGrant(grant({ principalKind: "service" }))).toThrow(
      HTTPException,
    );
    expect(() => requireWorkspaceToolGatewayGrant(grant({ principalKind: "api_key" }))).toThrow(
      HTTPException,
    );
    expect(() =>
      requireWorkspaceToolGatewayGrant(grant({ principalKind: "configured_key" })),
    ).toThrow(HTTPException);
    expect(() => requireWorkspaceToolGatewayGrant(grant())).not.toThrow();
  });

  test("filters unauthorized and out-of-resource servers before provider construction", () => {
    const settings = {
      mcpServers: [
        { id: "opengeni" },
        { id: "files" },
        { id: "docs" },
        { id: "unrelated-integration" },
      ],
    } as Settings;
    expect(
      workspaceToolGatewaySettingsForGrant(settings, grant()).mcpServers.map((server) => server.id),
    ).toEqual(["opengeni", "unrelated-integration"]);
    expect(
      workspaceToolGatewaySettingsForGrant(
        settings,
        grant({
          permissions: ["workspace:read", "documents:search", "files:read"],
        }),
        [{ serverId: "docs", toolName: "search_documents" }],
      ).mcpServers.map((server) => server.id),
    ).toEqual(["docs"]);
    expect(
      workspaceToolGatewayDefinitionFilter({ allowedFirstPartyMcpTools: [] })({
        identity: { serverId: "inventory", toolName: "write" },
        modelName: "inventory__write",
        inputSchema: { type: "object" },
        source: "mcp",
        approval: "human",
        execute: async () => ({ content: [] }),
      }),
    ).toBe(true);
    expect(
      workspaceToolGatewayDefinitionFilter({ allowedFirstPartyMcpTools: [] })({
        identity: { serverId: "inventory", toolName: "write" },
        modelName: "inventory__write",
        inputSchema: { type: "object" },
        source: "mcp",
        approval: "human",
        requiresProviderPreflight: true,
        execute: async () => ({ content: [] }),
      }),
    ).toBe(false);
    expect(
      workspaceToolGatewayDefinitionFilter(
        { allowedFirstPartyMcpTools: [] },
        undefined,
        () => "allow",
      )({
        identity: { serverId: "inventory", toolName: "write" },
        modelName: "inventory__write",
        inputSchema: { type: "object" },
        source: "mcp",
        approval: "human",
        requiresProviderPreflight: true,
        execute: async () => ({ content: [] }),
      }),
    ).toBe(true);
    expect(
      workspaceToolGatewayDefinitionFilter({ allowedFirstPartyMcpTools: [] })({
        identity: { serverId: "inventory", toolName: "write" },
        modelName: "inventory__write",
        inputSchema: { type: "object" },
        source: "mcp",
        approval: "human",
        requiresProviderPreflight: true,
        preflightCall: async () => undefined,
        execute: async () => ({ content: [] }),
      }),
    ).toBe(true);
  });
});
